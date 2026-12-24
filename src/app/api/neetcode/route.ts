import { NextResponse } from 'next/server';
import { getSupabase } from '@/lib/supabase';
import { mergeNeetcodeStates } from '@/lib/neetcode/sync';
import type { NeetcodeState } from '@/types/neetcode';

export const dynamic = 'force-dynamic';

export async function GET() {
  const supabase = getSupabase();
  if (!supabase) {
    return NextResponse.json({ configured: false, state: null });
  }

  try {
    const { data, error } = await supabase
      .from('neetcode_state')
      .select('data')
      .eq('id', 'main')
      .maybeSingle();

    if (error) {
      console.error('Supabase fetch NeetCode state error:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ configured: true, state: data ? data.data : null });
  } catch (error) {
    console.error('Error fetching NeetCode state from Supabase:', error);
    return NextResponse.json(
      { error: 'Failed to fetch NeetCode state' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const supabase = getSupabase();
  if (!supabase) {
    return NextResponse.json({ configured: false });
  }

  try {
    const updates = (await request.json()) as Partial<NeetcodeState>;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Fetch existing state (and version if migration 001 is applied)
      let hasVersionColumn = true;
      let existingData: Partial<NeetcodeState> = {};
      let expectedVersion: number | null = null;

      const versionedRead = await supabase
        .from('neetcode_state')
        .select('data, version')
        .eq('id', 'main')
        .maybeSingle();

      if (versionedRead.error && versionedRead.error.code === '42703') {
        hasVersionColumn = false;
        const legacyRead = await supabase
          .from('neetcode_state')
          .select('data')
          .eq('id', 'main')
          .maybeSingle();
        if (legacyRead.error) {
          console.error('Supabase pre-save fetch NeetCode state error:', legacyRead.error);
          return NextResponse.json({ error: legacyRead.error.message }, { status: 500 });
        }
        existingData = (legacyRead.data?.data || {}) as Partial<NeetcodeState>;
      } else if (versionedRead.error) {
        console.error('Supabase pre-save fetch NeetCode state error:', versionedRead.error);
        return NextResponse.json({ error: versionedRead.error.message }, { status: 500 });
      } else {
        existingData = (versionedRead.data?.data || {}) as Partial<NeetcodeState>;
        expectedVersion =
          typeof versionedRead.data?.version === 'number'
            ? versionedRead.data.version
            : null;
      }

      const mergedData = mergeNeetcodeStates(updates, existingData);

      if (hasVersionColumn) {
        const { data: rpcResult, error: rpcError } = await supabase.rpc(
          'upsert_neetcode_state_checked',
          {
            p_id: 'main',
            p_data: mergedData,
            p_expected_version: expectedVersion,
          }
        );

        if (!rpcError && Array.isArray(rpcResult) && rpcResult[0]) {
          if (rpcResult[0].applied) {
            return NextResponse.json({
              success: true,
              state: mergedData,
              version: rpcResult[0].new_version,
            });
          }
          // Concurrent update detected — retry merge against fresh row
          if (attempt < maxAttempts) continue;
          return NextResponse.json(
            { error: 'Concurrent update conflict — please retry' },
            { status: 409 }
          );
        }

        // If RPC function does not exist yet (PGRST202 / 42883), fall back safely
        if (rpcError && rpcError.code !== 'PGRST202' && rpcError.code !== '42883') {
          console.error('Supabase RPC save NeetCode state error:', rpcError);
          return NextResponse.json({ error: rpcError.message }, { status: 500 });
        }
      }

      const { error } = await supabase.from('neetcode_state').upsert({
        id: 'main',
        data: mergedData,
        updated_at: new Date().toISOString(),
      });

      if (error) {
        console.error('Supabase save NeetCode state error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      return NextResponse.json({ success: true, state: mergedData });
    }

    return NextResponse.json({ error: 'Failed to save NeetCode state' }, { status: 409 });
  } catch (error) {
    console.error('Error saving NeetCode state to Supabase:', error);
    return NextResponse.json(
      { error: 'Failed to save NeetCode state' },
      { status: 500 }
    );
  }
}
