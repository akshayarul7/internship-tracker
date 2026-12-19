import type {
  AttemptRecord,
  DailyPracticeConfig,
  NeetcodeState,
  PracticeSession,
  ProblemProgress,
  ReactivationConfig,
  RecallRating,
  ReviewRecord,
  SessionHistoryEntry,
  SpacedRepetitionConfig,
} from '@/types/neetcode';
import { calculateNextReviewDate } from '@/lib/neetcode/scheduling';

export const DEFAULT_SPACED_REPETITION_CONFIG: SpacedRepetitionConfig = {
  intervals: {
    4: 30,
    3: 14,
    2: 3,
    1: 1,
  },
};

export const DEFAULT_DAILY_PRACTICE_CONFIG: DailyPracticeConfig = {
  reviewPercentage: 20,
  newPercentage: 80,
  maxProblemsPerSession: 3,
  maxOverduePerSession: 3,
};

export const DEFAULT_REACTIVATION_CONFIG: ReactivationConfig = {
  inactivityThresholdDays: 14,
  diagnosticProblemCount: 8,
};

export function createDefaultProgress(problemId: string): ProblemProgress {
  return {
    problemId,
    hasAttempted: false,
    hasSolvedIndependently: false,
    hasSolvedWithHints: false,
    hasSolutionViewed: false,
    needsReview: false,
    understandsPattern: false,
    attempts: [],
    reviews: [],
  };
}

function toMs(iso?: string): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function maxIso(...dates: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  let bestMs = 0;
  for (const d of dates) {
    const ms = toMs(d);
    if (ms > bestMs) {
      bestMs = ms;
      best = d;
    }
  }
  return best;
}

/**
 * Recalculates problem flags, dates, and review scheduling when attempts or reviews change.
 */
export function recalculateProgress(
  problemId: string,
  existing: ProblemProgress,
  config: SpacedRepetitionConfig
): ProblemProgress {
  const attempts = existing.attempts || [];
  const reviews = existing.reviews || [];

  const hasAttempted = attempts.length > 0;
  const hasSolvedIndependently = attempts.some(
    (a) => a.outcome === 'solved_independently'
  );
  const hasSolvedWithHints = attempts.some(
    (a) => a.outcome === 'solved_with_hints'
  );
  const hasSolutionViewed = attempts.some(
    (a) => a.outcome === 'solution_viewed'
  );

  // Chronologically sort attempts & reviews
  const sortedAttempts = [...attempts].sort(
    (a, b) => toMs(a.timestamp) - toMs(b.timestamp)
  );
  const sortedReviews = [...reviews].sort(
    (a, b) => toMs(a.timestamp) - toMs(b.timestamp)
  );

  const firstAttemptDate =
    sortedAttempts.length > 0 ? sortedAttempts[0].timestamp : undefined;
  const lastAttemptDate =
    sortedAttempts.length > 0
      ? sortedAttempts[sortedAttempts.length - 1].timestamp
      : undefined;
  const lastReviewDate =
    sortedReviews.length > 0
      ? sortedReviews[sortedReviews.length - 1].timestamp
      : existing.lastReviewDate;

  // Latest recall rating (compare latest review vs latest attempt with recall)
  const lastAttemptWithRecall = [...sortedAttempts]
    .reverse()
    .find((a) => a.recallRating !== undefined);
  const lastReview =
    sortedReviews.length > 0 ? sortedReviews[sortedReviews.length - 1] : undefined;

  let lastRecallRating: RecallRating | undefined = undefined;
  let nextReviewDate = existing.nextReviewDate;
  let needsReview = existing.needsReview;
  let latestRecallSourceMs = 0;

  const lastReviewMs = toMs(lastReview?.timestamp);
  const lastAttemptRecallMs = toMs(lastAttemptWithRecall?.timestamp);

  if (lastReview && lastReviewMs >= lastAttemptRecallMs) {
    lastRecallRating = lastReview.recallRating;
    nextReviewDate = calculateNextReviewDate(
      lastRecallRating,
      config,
      new Date(lastReview.timestamp)
    );
    latestRecallSourceMs = toMs(lastReview.timestamp);
    if (toMs(existing.needsReviewUpdatedAt) <= latestRecallSourceMs) {
      needsReview = lastRecallRating < 3;
    }
  } else if (lastAttemptWithRecall?.recallRating) {
    lastRecallRating = lastAttemptWithRecall.recallRating;
    nextReviewDate = calculateNextReviewDate(
      lastRecallRating,
      config,
      new Date(lastAttemptWithRecall.timestamp)
    );
    const attemptSourceMs = lastAttemptWithRecall.updatedAt
      ? toMs(lastAttemptWithRecall.updatedAt)
      : 0;
    const needsRevMs = toMs(existing.needsReviewUpdatedAt);
    if (needsRevMs === 0 || (attemptSourceMs > 0 && needsRevMs <= attemptSourceMs)) {
      needsReview = lastRecallRating < 3;
    }
  } else if (!hasAttempted) {
    nextReviewDate = undefined;
    if (toMs(existing.needsReviewUpdatedAt) === 0) {
      needsReview = false;
    }
  }

  // Update completed date
  let completedDate = existing.completedDate;
  if (!hasSolvedIndependently && !hasSolvedWithHints) {
    if (toMs(existing.completedDateUpdatedAt) === 0) {
      completedDate = undefined;
    }
  } else if (!completedDate) {
    const solvedAttempt = [...sortedAttempts]
      .reverse()
      .find(
        (a) =>
          a.outcome === 'solved_independently' ||
          a.outcome === 'solved_with_hints'
      );
    if (solvedAttempt) completedDate = solvedAttempt.timestamp;
  }

  return {
    ...existing,
    problemId,
    hasAttempted,
    hasSolvedIndependently,
    hasSolvedWithHints,
    hasSolutionViewed,
    needsReview,
    lastRecallRating,
    nextReviewDate,
    completedDate,
    firstAttemptDate,
    lastAttemptDate,
    lastReviewDate,
    attempts: sortedAttempts,
    reviews: sortedReviews,
  };
}

function getMaxActivityMs(state: Partial<NeetcodeState>): number {
  let maxMs = Math.max(
    toMs(state.stateUpdatedAt),
    toMs(state.lastActivityDate),
    toMs(state.lastReactivationDate),
    toMs(state.reactivationDismissedAt),
    toMs(state.activeSession?.startedAt),
    toMs(state.activeSession?.completedAt)
  );

  for (const s of state.sessionHistory || []) {
    maxMs = Math.max(maxMs, toMs(s.date));
  }

  for (const prog of Object.values(state.progress || {})) {
    maxMs = Math.max(
      maxMs,
      toMs(prog.firstAttemptDate),
      toMs(prog.lastAttemptDate),
      toMs(prog.lastReviewDate),
      toMs(prog.completedDate),
      toMs(prog.notesUpdatedAt),
      toMs(prog.completedDateUpdatedAt),
      toMs(prog.needsReviewUpdatedAt)
    );
    for (const a of prog.attempts || []) {
      maxMs = Math.max(maxMs, toMs(a.timestamp), toMs(a.updatedAt));
    }
    for (const r of prog.reviews || []) {
      maxMs = Math.max(maxMs, toMs(r.timestamp));
    }
  }

  return maxMs;
}

function mergeTombstones(
  a?: Record<string, string>,
  b?: Record<string, string>
): Record<string, string> | undefined {
  if (!a && !b) return undefined;
  const merged: Record<string, string> = {};
  for (const [id, ts] of Object.entries(a || {})) {
    merged[id] = ts;
  }
  for (const [id, ts] of Object.entries(b || {})) {
    merged[id] = maxIso(merged[id], ts) || ts;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function pickNewerText(
  valA: string | undefined,
  valB: string | undefined,
  aIsPreferred: boolean
): string | undefined {
  const cleanA = valA?.trim() ? valA : undefined;
  const cleanB = valB?.trim() ? valB : undefined;
  if (cleanA && cleanB) {
    return aIsPreferred ? cleanA : cleanB;
  }
  return cleanA ?? cleanB;
}

function mergeProblemProgress(
  problemId: string,
  pa: ProblemProgress | undefined,
  pb: ProblemProgress | undefined,
  deletedAttemptIds: Record<string, string> | undefined,
  config: SpacedRepetitionConfig,
  aIsNewer: boolean
): ProblemProgress | undefined {
  if (!pa && !pb) return undefined;

  const baseA = pa ?? createDefaultProgress(problemId);
  const baseB = pb ?? createDefaultProgress(problemId);

  // Merge attempts by id, respecting tombstones
  const attemptMap = new Map<string, AttemptRecord>();
  const addAttempt = (att: AttemptRecord, fromA: boolean) => {
    if (deletedAttemptIds?.[att.id]) return;
    const existing = attemptMap.get(att.id);
    if (!existing) {
      attemptMap.set(att.id, att);
      return;
    }
    const existingEditMs = toMs(existing.updatedAt);
    const incomingEditMs = toMs(att.updatedAt);
    if (existingEditMs !== incomingEditMs) {
      if (incomingEditMs > existingEditMs) {
        attemptMap.set(att.id, att);
      }
      return;
    }
    const existingMs = toMs(existing.timestamp);
    const incomingMs = toMs(att.timestamp);
    if (incomingMs > existingMs) {
      attemptMap.set(att.id, att);
    } else if (incomingMs === existingMs && (fromA ? aIsNewer : !aIsNewer)) {
      attemptMap.set(att.id, att);
    }
  };

  for (const att of baseA.attempts || []) addAttempt(att, true);
  for (const att of baseB.attempts || []) addAttempt(att, false);

  // Merge reviews by id
  const reviewMap = new Map<string, ReviewRecord>();
  for (const rev of baseA.reviews || []) reviewMap.set(rev.id, rev);
  for (const rev of baseB.reviews || []) {
    const existing = reviewMap.get(rev.id);
    if (!existing || !aIsNewer) {
      reviewMap.set(rev.id, rev);
    }
  }

  // Merge notes & pattern understanding
  const notesMsA = toMs(baseA.notesUpdatedAt);
  const notesMsB = toMs(baseB.notesUpdatedAt);
  let personalNotes: string | undefined;
  let keyApproach: string | undefined;
  let timeComplexity: string | undefined;
  let spaceComplexity: string | undefined;
  let understandsPattern: boolean;

  if (notesMsA !== notesMsB) {
    const winner = notesMsA > notesMsB ? baseA : baseB;
    personalNotes = winner.personalNotes;
    keyApproach = winner.keyApproach;
    timeComplexity = winner.timeComplexity;
    spaceComplexity = winner.spaceComplexity;
    understandsPattern = winner.understandsPattern;
  } else {
    personalNotes = pickNewerText(baseA.personalNotes, baseB.personalNotes, aIsNewer);
    keyApproach = pickNewerText(baseA.keyApproach, baseB.keyApproach, aIsNewer);
    timeComplexity = pickNewerText(baseA.timeComplexity, baseB.timeComplexity, aIsNewer);
    spaceComplexity = pickNewerText(baseA.spaceComplexity, baseB.spaceComplexity, aIsNewer);
    understandsPattern = Boolean(baseA.understandsPattern || baseB.understandsPattern);
  }

  // Merge manual completedDate
  const compMsA = toMs(baseA.completedDateUpdatedAt);
  const compMsB = toMs(baseB.completedDateUpdatedAt);
  let completedDate: string | undefined;
  if (compMsA !== compMsB) {
    completedDate = compMsA > compMsB ? baseA.completedDate : baseB.completedDate;
  } else if (baseA.completedDate && baseB.completedDate) {
    completedDate = aIsNewer ? baseA.completedDate : baseB.completedDate;
  } else {
    completedDate = baseA.completedDate ?? baseB.completedDate;
  }

  // Merge manual needsReview toggle
  const needsRevMsA = toMs(baseA.needsReviewUpdatedAt);
  const needsRevMsB = toMs(baseB.needsReviewUpdatedAt);
  let needsReview: boolean;
  if (needsRevMsA !== needsRevMsB) {
    needsReview = needsRevMsA > needsRevMsB ? baseA.needsReview : baseB.needsReview;
  } else {
    needsReview = aIsNewer ? baseA.needsReview : baseB.needsReview;
  }

  const mergedRaw: ProblemProgress = {
    problemId,
    hasAttempted: false,
    hasSolvedIndependently: false,
    hasSolvedWithHints: false,
    hasSolutionViewed: false,
    needsReview,
    understandsPattern,
    personalNotes,
    keyApproach,
    timeComplexity,
    spaceComplexity,
    completedDate,
    lastReviewDate: maxIso(baseA.lastReviewDate, baseB.lastReviewDate),
    nextReviewDate: aIsNewer
      ? baseA.nextReviewDate ?? baseB.nextReviewDate
      : baseB.nextReviewDate ?? baseA.nextReviewDate,
    attempts: Array.from(attemptMap.values()),
    reviews: Array.from(reviewMap.values()),
    notesUpdatedAt: maxIso(baseA.notesUpdatedAt, baseB.notesUpdatedAt),
    completedDateUpdatedAt: maxIso(
      baseA.completedDateUpdatedAt,
      baseB.completedDateUpdatedAt
    ),
    needsReviewUpdatedAt: maxIso(
      baseA.needsReviewUpdatedAt,
      baseB.needsReviewUpdatedAt
    ),
  };

  return recalculateProgress(problemId, mergedRaw, config);
}

function mergeActiveSession(
  a: Partial<NeetcodeState>,
  b: Partial<NeetcodeState>,
  mergedHistory: SessionHistoryEntry[],
  deletedSessionIds: Record<string, string> | undefined,
  aIsNewer: boolean
): PracticeSession | null {
  const finishedOrDeleted = new Set<string>([
    ...mergedHistory.map((h) => h.id),
    ...Object.keys(deletedSessionIds || {}),
  ]);

  const sa =
    a.activeSession && !finishedOrDeleted.has(a.activeSession.id)
      ? a.activeSession
      : null;
  const sb =
    b.activeSession && !finishedOrDeleted.has(b.activeSession.id)
      ? b.activeSession
      : null;

  if (!sa && !sb) return null;

  if (sa && sb) {
    if (sa.id === sb.id) {
      const mergedProblems = sa.problems.map((pa, idx) => {
        const pb = sb.problems[idx];
        if (!pb) return pa;
        return {
          ...pa,
          completed: Boolean(pa.completed || pb.completed),
          attemptId: pa.attemptId ?? pb.attemptId,
        };
      });
      return {
        ...sa,
        problems: mergedProblems,
        currentIndex: Math.max(sa.currentIndex, sb.currentIndex),
      };
    }
    return toMs(sa.startedAt) >= toMs(sb.startedAt) ? sa : sb;
  }

  // Only one side has an active session
  const candidate = (sa ?? sb)!;
  const otherState = sa ? b : a;
  const otherUpdatedMs = Math.max(
    toMs(otherState.stateUpdatedAt),
    toMs(otherState.lastActivityDate)
  );
  const candidateStartedMs = toMs(candidate.startedAt);

  // If the other side has newer state and its activeSession is null (meaning it ended/cancelled),
  // don't resurrect the stale activeSession
  if (
    otherUpdatedMs > candidateStartedMs &&
    (sa ? !aIsNewer : aIsNewer)
  ) {
    return null;
  }

  return candidate;
}

/**
 * Deterministically merges two NeetcodeState snapshots (e.g. localStorage and Supabase)
 * so neither side can silently overwrite newer problems, attempts, notes, or sessions.
 */
export function mergeNeetcodeStates(
  rawA?: Partial<NeetcodeState> | null,
  rawB?: Partial<NeetcodeState> | null
): NeetcodeState {
  const a: Partial<NeetcodeState> = rawA || {};
  const b: Partial<NeetcodeState> = rawB || {};

  const resetMsA = toMs(a.lastResetAt);
  const resetMsB = toMs(b.lastResetAt);
  const latestResetAt = maxIso(a.lastResetAt, b.lastResetAt);

  const maxActivityA = getMaxActivityMs(a);
  const maxActivityB = getMaxActivityMs(b);

  // Respect an explicit resetAllProgress if the other side only has pre-reset data
  const effectiveA: Partial<NeetcodeState> =
    resetMsB > 0 && maxActivityA <= resetMsB
      ? {
          ...a,
          progress: {},
          currentPosition: 1,
          activeSession: null,
          sessionHistory: [],
          lastActivityDate: undefined,
          lastReactivationDate: undefined,
          reactivationDismissedAt: undefined,
          deletedAttemptIds: undefined,
          deletedSessionIds: undefined,
        }
      : a;

  const effectiveB: Partial<NeetcodeState> =
    resetMsA > 0 && maxActivityB <= resetMsA
      ? {
          ...b,
          progress: {},
          currentPosition: 1,
          activeSession: null,
          sessionHistory: [],
          lastActivityDate: undefined,
          lastReactivationDate: undefined,
          reactivationDismissedAt: undefined,
          deletedAttemptIds: undefined,
          deletedSessionIds: undefined,
        }
      : b;

  const freshMsA =
    toMs(effectiveA.stateUpdatedAt) || toMs(effectiveA.lastActivityDate);
  const freshMsB =
    toMs(effectiveB.stateUpdatedAt) || toMs(effectiveB.lastActivityDate);
  const aIsNewer = freshMsA >= freshMsB;

  const configMsA = toMs(effectiveA.configUpdatedAt) || freshMsA;
  const configMsB = toMs(effectiveB.configUpdatedAt) || freshMsB;
  const configFromA = configMsA >= configMsB;

  const spacedRepetitionConfig: SpacedRepetitionConfig = {
    intervals: {
      ...DEFAULT_SPACED_REPETITION_CONFIG.intervals,
      ...(configFromA
        ? effectiveA.spacedRepetitionConfig?.intervals ??
          effectiveB.spacedRepetitionConfig?.intervals
        : effectiveB.spacedRepetitionConfig?.intervals ??
          effectiveA.spacedRepetitionConfig?.intervals),
    },
  };

  const dailyPracticeConfig: DailyPracticeConfig = {
    ...DEFAULT_DAILY_PRACTICE_CONFIG,
    ...(configFromA
      ? effectiveA.dailyPracticeConfig ?? effectiveB.dailyPracticeConfig
      : effectiveB.dailyPracticeConfig ?? effectiveA.dailyPracticeConfig),
  };

  const reactivationConfig: ReactivationConfig = {
    ...DEFAULT_REACTIVATION_CONFIG,
    ...(configFromA
      ? effectiveA.reactivationConfig ?? effectiveB.reactivationConfig
      : effectiveB.reactivationConfig ?? effectiveA.reactivationConfig),
  };

  const deletedAttemptIds = mergeTombstones(
    effectiveA.deletedAttemptIds,
    effectiveB.deletedAttemptIds
  );
  const deletedSessionIds = mergeTombstones(
    effectiveA.deletedSessionIds,
    effectiveB.deletedSessionIds
  );

  // Merge progress across all problem IDs
  const allProblemIds = new Set<string>([
    ...Object.keys(effectiveA.progress || {}),
    ...Object.keys(effectiveB.progress || {}),
  ]);

  const progress: Record<string, ProblemProgress> = {};
  for (const problemId of allProblemIds) {
    const mergedProg = mergeProblemProgress(
      problemId,
      effectiveA.progress?.[problemId],
      effectiveB.progress?.[problemId],
      deletedAttemptIds,
      spacedRepetitionConfig,
      aIsNewer
    );
    if (mergedProg) {
      progress[problemId] = mergedProg;
    }
  }

  // Merge sessionHistory
  const historyMap = new Map<string, SessionHistoryEntry>();
  for (const entry of effectiveA.sessionHistory || []) {
    if (!deletedSessionIds?.[entry.id]) {
      historyMap.set(entry.id, entry);
    }
  }
  for (const entry of effectiveB.sessionHistory || []) {
    if (!deletedSessionIds?.[entry.id]) {
      if (!historyMap.has(entry.id) || !aIsNewer) {
        historyMap.set(entry.id, entry);
      }
    }
  }
  const sessionHistory = Array.from(historyMap.values()).sort(
    (x, y) => toMs(x.date) - toMs(y.date)
  );

  // Merge activeSession
  const activeSession = mergeActiveSession(
    effectiveA,
    effectiveB,
    sessionHistory,
    deletedSessionIds,
    aIsNewer
  );

  // Merge currentPosition
  const posMsA = toMs(effectiveA.positionUpdatedAt);
  const posMsB = toMs(effectiveB.positionUpdatedAt);
  let currentPosition: number;
  if (posMsA !== posMsB && Math.max(posMsA, posMsB) > 0) {
    const winner = posMsA > posMsB ? effectiveA : effectiveB;
    const loserMaxMs = posMsA > posMsB ? freshMsB : freshMsA;
    if (Math.max(posMsA, posMsB) >= loserMaxMs) {
      currentPosition = winner.currentPosition ?? 1;
    } else {
      currentPosition = Math.max(
        effectiveA.currentPosition ?? 1,
        effectiveB.currentPosition ?? 1
      );
    }
  } else {
    currentPosition = Math.max(
      effectiveA.currentPosition ?? 1,
      effectiveB.currentPosition ?? 1
    );
  }

  const lastActivityDate = maxIso(
    effectiveA.lastActivityDate,
    effectiveB.lastActivityDate
  );
  const lastReactivationDate = maxIso(
    effectiveA.lastReactivationDate,
    effectiveB.lastReactivationDate
  );
  const reactivationDismissedAt = maxIso(
    effectiveA.reactivationDismissedAt,
    effectiveB.reactivationDismissedAt
  );
  const stateUpdatedAt = maxIso(
    effectiveA.stateUpdatedAt,
    effectiveB.stateUpdatedAt,
    latestResetAt
  );
  const configUpdatedAt = maxIso(
    effectiveA.configUpdatedAt,
    effectiveB.configUpdatedAt
  );
  const positionUpdatedAt = maxIso(
    effectiveA.positionUpdatedAt,
    effectiveB.positionUpdatedAt
  );

  return {
    progress,
    currentPosition,
    activeSession,
    sessionHistory,
    lastActivityDate,
    spacedRepetitionConfig,
    dailyPracticeConfig,
    reactivationConfig,
    lastReactivationDate,
    reactivationDismissedAt,
    stateUpdatedAt,
    lastResetAt: latestResetAt,
    configUpdatedAt,
    positionUpdatedAt,
    deletedAttemptIds,
    deletedSessionIds,
  };
}

/**
 * Extracts only serializable NeetcodeState fields (stripping Zustand action functions).
 */
export function extractPersistedNeetcodeState(
  state: NeetcodeState
): NeetcodeState {
  return {
    progress: state.progress,
    currentPosition: state.currentPosition,
    activeSession: state.activeSession,
    sessionHistory: state.sessionHistory,
    lastActivityDate: state.lastActivityDate,
    lastReactivationDate: state.lastReactivationDate,
    reactivationDismissedAt: state.reactivationDismissedAt,
    spacedRepetitionConfig: state.spacedRepetitionConfig,
    dailyPracticeConfig: state.dailyPracticeConfig,
    reactivationConfig: state.reactivationConfig,
    stateUpdatedAt: state.stateUpdatedAt,
    lastResetAt: state.lastResetAt,
    configUpdatedAt: state.configUpdatedAt,
    positionUpdatedAt: state.positionUpdatedAt,
    deletedAttemptIds: state.deletedAttemptIds,
    deletedSessionIds: state.deletedSessionIds,
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function hasNeetcodeStateDifference(
  a?: Partial<NeetcodeState> | null,
  b?: Partial<NeetcodeState> | null
): boolean {
  if (!a || !b) return true;
  return (
    JSON.stringify(canonicalize(extractPersistedNeetcodeState(a as NeetcodeState))) !==
    JSON.stringify(canonicalize(extractPersistedNeetcodeState(b as NeetcodeState)))
  );
}
