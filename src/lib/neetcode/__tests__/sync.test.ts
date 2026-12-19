import {
  DEFAULT_DAILY_PRACTICE_CONFIG,
  DEFAULT_REACTIVATION_CONFIG,
  DEFAULT_SPACED_REPETITION_CONFIG,
  hasNeetcodeStateDifference,
  mergeNeetcodeStates,
} from '@/lib/neetcode/sync';
import type { NeetcodeState } from '@/types/neetcode';

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ Assertion failed: ${message}`);
    process.exit(1);
  } else {
    console.log(`✅ ${message}`);
  }
}

console.log('--- Testing NeetCode Two-Way State Merge ---');

const baseConfig = {
  spacedRepetitionConfig: DEFAULT_SPACED_REPETITION_CONFIG,
  dailyPracticeConfig: DEFAULT_DAILY_PRACTICE_CONFIG,
  reactivationConfig: DEFAULT_REACTIVATION_CONFIG,
};

// 1. Stale server snapshot MUST NOT erase newer local problems/attempts
const newerLocal: NeetcodeState = {
  ...baseConfig,
  currentPosition: 26,
  activeSession: null,
  lastActivityDate: '2026-11-21T18:00:00.000Z',
  stateUpdatedAt: '2026-11-21T18:00:00.000Z',
  sessionHistory: [
    {
      id: 'sess-1',
      type: 'daily',
      date: '2026-10-13T19:00:00.000Z',
      problemsAttempted: 3,
      problemsCompleted: 3,
      averageRecall: 3,
    },
    {
      id: 'sess-2',
      type: 'daily',
      date: '2026-11-21T18:00:00.000Z',
      problemsAttempted: 3,
      problemsCompleted: 3,
      averageRecall: 4,
    },
  ],
  progress: {
    'valid-palindrome': {
      problemId: 'valid-palindrome',
      hasAttempted: true,
      hasSolvedIndependently: true,
      hasSolvedWithHints: false,
      hasSolutionViewed: false,
      needsReview: false,
      understandsPattern: true,
      lastRecallRating: 3,
      completedDate: '2026-10-13T19:00:00.000Z',
      firstAttemptDate: '2026-10-13T19:00:00.000Z',
      lastAttemptDate: '2026-10-13T19:00:00.000Z',
      attempts: [
        {
          id: 'att-oct-1',
          timestamp: '2026-10-13T19:00:00.000Z',
          outcome: 'solved_independently',
          recallRating: 3,
        },
      ],
      reviews: [],
    },
    '3sum': {
      problemId: '3sum',
      hasAttempted: true,
      hasSolvedIndependently: true,
      hasSolvedWithHints: false,
      hasSolutionViewed: false,
      needsReview: false,
      understandsPattern: true,
      keyApproach: 'Sort + Two Pointers',
      notesUpdatedAt: '2026-11-13T20:00:00.000Z',
      lastRecallRating: 3,
      completedDate: '2026-11-13T20:00:00.000Z',
      firstAttemptDate: '2026-11-13T20:00:00.000Z',
      lastAttemptDate: '2026-11-13T20:00:00.000Z',
      attempts: [
        {
          id: 'att-nov-1',
          timestamp: '2026-11-13T20:00:00.000Z',
          outcome: 'solved_independently',
          recallRating: 3,
        },
      ],
      reviews: [],
    },
  },
};

const olderServer: NeetcodeState = {
  ...baseConfig,
  currentPosition: 12,
  activeSession: null,
  lastActivityDate: '2026-10-13T19:00:00.000Z',
  sessionHistory: [
    {
      id: 'sess-1',
      type: 'daily',
      date: '2026-10-13T19:00:00.000Z',
      problemsAttempted: 3,
      problemsCompleted: 3,
      averageRecall: 3,
    },
  ],
  progress: {
    'valid-palindrome': newerLocal.progress['valid-palindrome'],
    'two-sum-ii-input-array-is-sorted': {
      problemId: 'two-sum-ii-input-array-is-sorted',
      hasAttempted: true,
      hasSolvedIndependently: true,
      hasSolvedWithHints: false,
      hasSolutionViewed: false,
      needsReview: false,
      understandsPattern: true,
      lastRecallRating: 3,
      completedDate: '2026-10-13T19:00:00.000Z',
      firstAttemptDate: '2026-10-13T19:00:00.000Z',
      lastAttemptDate: '2026-10-13T19:00:00.000Z',
      attempts: [
        {
          id: 'att-oct-2',
          timestamp: '2026-10-13T19:00:00.000Z',
          outcome: 'solved_independently',
          recallRating: 3,
        },
      ],
      reviews: [],
    },
  },
};

// Test both merge directions: merge(local, server) AND merge(server, local)
const mergedLocalFirst = mergeNeetcodeStates(newerLocal, olderServer);
const mergedServerFirst = mergeNeetcodeStates(olderServer, newerLocal);

assert(mergedLocalFirst.currentPosition === 26, 'Keeps higher currentPosition (26) when local is newer');
assert(mergedServerFirst.currentPosition === 26, 'Keeps higher currentPosition (26) even when older client posts to server');
assert(Boolean(mergedLocalFirst.progress['3sum']), 'Preserves newer local problem 3sum');
assert(Boolean(mergedServerFirst.progress['3sum']), 'Older client posting to server does NOT overwrite 3sum');
assert(
  Boolean(mergedLocalFirst.progress['two-sum-ii-input-array-is-sorted']),
  'Preserves two-sum-ii from server as well'
);
assert(mergedLocalFirst.sessionHistory.length === 2, 'Merges session history cleanly without duplicates');

// 2. Intentional attempt deletion (tombstone) prevents resurrection from stale snapshot
const withDeletedAttempt: NeetcodeState = {
  ...newerLocal,
  deletedAttemptIds: { 'att-oct-2': '2026-12-03T19:00:00.000Z' },
  stateUpdatedAt: '2026-12-03T19:00:00.000Z',
};
const mergedAfterDelete = mergeNeetcodeStates(withDeletedAttempt, olderServer);
assert(
  mergedAfterDelete.progress['two-sum-ii-input-array-is-sorted'].attempts.length === 0 &&
    !mergedAfterDelete.progress['two-sum-ii-input-array-is-sorted'].hasAttempted,
  'Deleted attempt stays deleted and does not resurrect from stale server snapshot'
);

// 3. Intentional session deletion (tombstone) stays deleted
const withDeletedSession: NeetcodeState = {
  ...newerLocal,
  sessionHistory: newerLocal.sessionHistory.filter((s) => s.id !== 'sess-1'),
  deletedSessionIds: { 'sess-1': '2026-12-03T19:00:00.000Z' },
  stateUpdatedAt: '2026-12-03T19:00:00.000Z',
};
const mergedAfterSessionDelete = mergeNeetcodeStates(olderServer, withDeletedSession);
assert(
  mergedAfterSessionDelete.sessionHistory.length === 1 &&
    mergedAfterSessionDelete.sessionHistory[0].id === 'sess-2',
  'Deleted session stays deleted across merge'
);

// 4. Key order differences (Postgres jsonb) do not count as state differences
const reorderedCopy: NeetcodeState = {
  ...newerLocal,
  dailyPracticeConfig: {
    newPercentage: 80,
    reviewPercentage: 20,
    maxOverduePerSession: 3,
    maxProblemsPerSession: 3,
  },
};
assert(
  !hasNeetcodeStateDifference(newerLocal, reorderedCopy),
  'Object key reordering (jsonb) does not report false state differences'
);

// 5. Explicit resetAllProgress discards pre-reset stale state
const resetState: NeetcodeState = {
  ...baseConfig,
  progress: {},
  currentPosition: 1,
  activeSession: null,
  sessionHistory: [],
  lastResetAt: '2026-12-03T20:00:00.000Z',
  stateUpdatedAt: '2026-12-03T20:00:00.000Z',
};
const mergedAfterReset = mergeNeetcodeStates(resetState, olderServer);
assert(
  Object.keys(mergedAfterReset.progress).length === 0,
  'Explicit reset discards older pre-reset state'
);

// 6. Edited attempt with updatedAt < local-noon timestamp MUST beat unedited server attempt
const uneditedAttemptServer: NeetcodeState = {
  ...baseConfig,
  currentPosition: 10,
  activeSession: null,
  sessionHistory: [],
  stateUpdatedAt: '2026-12-19T19:30:00.000Z',
  progress: {
    'valid-palindrome': {
      problemId: 'valid-palindrome',
      hasAttempted: true,
      hasSolvedIndependently: true,
      hasSolvedWithHints: false,
      hasSolutionViewed: false,
      needsReview: false,
      understandsPattern: false,
      lastRecallRating: 4,
      completedDate: '2026-12-19T20:00:00.000Z',
      firstAttemptDate: '2026-12-19T20:00:00.000Z',
      lastAttemptDate: '2026-12-19T20:00:00.000Z',
      attempts: [
        {
          id: 'att-noon',
          timestamp: '2026-12-19T20:00:00.000Z',
          outcome: 'solved_independently',
          recallRating: 4,
          notes: 'old notes',
        },
      ],
      reviews: [],
    },
  },
};

const editedAttemptLocal: NeetcodeState = {
  ...uneditedAttemptServer,
  stateUpdatedAt: '2026-12-19T19:37:52.000Z',
  progress: {
    'valid-palindrome': {
      ...uneditedAttemptServer.progress['valid-palindrome'],
      attempts: [
        {
          id: 'att-noon',
          timestamp: '2026-12-19T20:00:00.000Z',
          outcome: 'solved_independently',
          recallRating: 4,
          notes: 'updated notes from 11:37 AM PST',
          updatedAt: '2026-12-19T19:37:52.000Z',
        },
      ],
    },
  },
};

const mergedEdited = mergeNeetcodeStates(editedAttemptLocal, uneditedAttemptServer);
const mergedEditedReverse = mergeNeetcodeStates(uneditedAttemptServer, editedAttemptLocal);
assert(
  mergedEdited.progress['valid-palindrome'].attempts[0].notes === 'updated notes from 11:37 AM PST',
  'Edited attempt notes win even when updatedAt is earlier than local-noon timestamp (local first)'
);
assert(
  mergedEditedReverse.progress['valid-palindrome'].attempts[0].notes === 'updated notes from 11:37 AM PST',
  'Edited attempt notes win even when updatedAt is earlier than local-noon timestamp (server first)'
);

console.log('\n🎉 ALL SYNC & MERGE VERIFICATION CHECKS PASSED!\n');
