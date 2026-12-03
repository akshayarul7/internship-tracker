'use client';

import { useEffect } from 'react';
import { useStore } from '@/store/useStore';
import { flushNeetcodeSave, useNeetcodeStore } from '@/store/useNeetcodeStore';

export default function DatabaseSyncProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    let lastSyncAt = 0;

    // Initial & focus-triggered sync from Supabase
    const syncAll = async () => {
      const now = Date.now();
      if (now - lastSyncAt < 2000) return;
      lastSyncAt = now;
      try {
        await Promise.all([
          useStore.getState().syncFromDatabase(),
          useNeetcodeStore.getState().syncFromDatabase(),
        ]);
      } catch (err) {
        console.error('Failed to sync with Supabase:', err);
      }
    };

    syncAll();

    // Re-sync when returning to tab, and flush pending saves when hiding/leaving tab
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncAll();
      } else if (document.visibilityState === 'hidden') {
        flushNeetcodeSave();
      }
    };

    const handlePageHide = () => {
      flushNeetcodeSave();
    };

    window.addEventListener('focus', syncAll);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', syncAll);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  return <>{children}</>;
}
