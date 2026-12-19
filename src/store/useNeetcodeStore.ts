import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  NeetcodeState,
  ProblemProgress,
  AttemptOutcome,
  RecallRating,
  SessionType,
  SessionProblem,
  PracticeSession,
  SessionHistoryEntry,
  SpacedRepetitionConfig,
  DailyPracticeConfig,
  ReactivationConfig,
  AttemptRecord,
  ReviewRecord,
} from '@/types/neetcode';
import { calculateNextReviewDate } from '@/lib/neetcode/scheduling';
import {
  createDefaultProgress,
  DEFAULT_DAILY_PRACTICE_CONFIG,
  DEFAULT_REACTIVATION_CONFIG,
  DEFAULT_SPACED_REPETITION_CONFIG,
  extractPersistedNeetcodeState,
  hasNeetcodeStateDifference,
  mergeNeetcodeStates,
  recalculateProgress,
} from '@/lib/neetcode/sync';
import { NEETCODE_PROBLEMS } from '@/data/neetcode150';

export interface NeetcodeStoreActions {
  // Record an attempt on a problem
  recordAttempt: (
    problemId: string,
    outcome: AttemptOutcome,
    recallRating?: RecallRating,
    notes?: string,
    timeSpentMinutes?: number,
    completedDate?: string
  ) => void;

  // Record a review of a problem
  recordReview: (
    problemId: string,
    recallRating: RecallRating,
    notes?: string
  ) => void;

  // Update problem notes and details
  updateProblemNotes: (
    problemId: string,
    updates: {
      personalNotes?: string;
      keyApproach?: string;
      timeComplexity?: string;
      spaceComplexity?: string;
      understandsPattern?: boolean;
      completedDate?: string;
    }
  ) => void;

  // Toggle needsReview flag
  toggleNeedsReview: (problemId: string) => void;

  // Start a new practice session
  startSession: (type: SessionType, problems: SessionProblem[]) => void;

  // Complete a problem in the active session
  completeSessionProblem: (problemId: string, attemptId?: string) => void;

  // Move to next problem in session
  advanceSession: () => void;

  // End the current session
  endSession: () => void;

  // Cancel the current session without saving to history
  cancelSession: () => void;

  // Pause session (just records progress, session stays active)
  pauseSession: () => void;

  // Update settings
  updateSpacedRepetitionConfig: (config: Partial<SpacedRepetitionConfig>) => void;
  updateDailyPracticeConfig: (config: Partial<DailyPracticeConfig>) => void;
  updateReactivationConfig: (config: Partial<ReactivationConfig>) => void;

  // Dismiss reactivation prompt
  dismissReactivation: () => void;

  // Update last activity
  touchActivity: () => void;

  // Update current roadmap position
  updatePosition: (position: number) => void;

  // Update an existing attempt
  updateAttempt: (
    problemId: string,
    attemptId: string,
    updates: {
      outcome?: AttemptOutcome;
      recallRating?: RecallRating;
      notes?: string;
      timeSpentMinutes?: number;
      timestamp?: string;
    }
  ) => void;

  // Delete an existing attempt
  deleteAttempt: (problemId: string, attemptId: string) => void;

  // Set or update completion date for a problem
  setCompletedDate: (problemId: string, date: string | undefined) => void;

  // Delete a practice session from history
  deleteSessionHistoryEntry: (sessionId: string) => void;

  // Clear all practice session history
  clearSessionHistory: () => void;

  // Reset all progress (careful!)
  resetAllProgress: () => void;

  // Sync with Supabase database
  syncFromDatabase: () => Promise<void>;
}

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

export interface NeetcodeStoreState extends NeetcodeState, NeetcodeStoreActions {
  /** Runtime cloud sync indicator (not persisted to localStorage) */
  syncStatus: SyncStatus;
}

/**
 * Parses a YYYY-MM-DD or date string to an ISO string representing local noon,
 * preventing timezone shift issues.
 */
function parseDateStringToIso(dateStr?: string): string | undefined {
  if (!dateStr) return undefined;
  if (dateStr.includes('T')) return dateStr;
  const parts = dateStr.split('-').map(Number);
  if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
    return new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0).toISOString();
  }
  const parsed = new Date(dateStr);
  return isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

let isApplyingServerSync = false;
let hasUnsyncedChanges = false;
let neetcodeSaveTimeout: ReturnType<typeof setTimeout> | null = null;
let retrySaveTimeout: ReturnType<typeof setTimeout> | null = null;
let syncInFlight: Promise<void> | null = null;

function setRuntimeSyncStatus(status: SyncStatus): void {
  isApplyingServerSync = true;
  try {
    useNeetcodeStore.setState({ syncStatus: status });
  } finally {
    isApplyingServerSync = false;
  }
}

async function pushMergedStateToServer(
  payload: NeetcodeState,
  keepalive = false
): Promise<void> {
  if (typeof window === 'undefined') return;
  if (retrySaveTimeout) {
    clearTimeout(retrySaveTimeout);
    retrySaveTimeout = null;
  }
  if (!keepalive) {
    setRuntimeSyncStatus('syncing');
  }
  try {
    const body = JSON.stringify(payload);
    // Browsers reject fetch keepalive requests above 64 KiB
    const useKeepalive = keepalive && body.length < 55000;
    const res = await fetch('/api/neetcode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: useKeepalive,
      body,
    });
    if (!res.ok) {
      hasUnsyncedChanges = true;
      setRuntimeSyncStatus('error');
      scheduleRetry();
      return;
    }
    const data = await res.json();
    if (data.configured === false) {
      hasUnsyncedChanges = false;
      setRuntimeSyncStatus('idle');
      return;
    }
    hasUnsyncedChanges = false;
    if (data.state && !keepalive) {
      const currentLocal = extractPersistedNeetcodeState(
        useNeetcodeStore.getState()
      );
      const merged = mergeNeetcodeStates(currentLocal, data.state);
      if (hasNeetcodeStateDifference(currentLocal, merged)) {
        isApplyingServerSync = true;
        try {
          useNeetcodeStore.setState(merged);
        } finally {
          isApplyingServerSync = false;
        }
      }
    }
    setRuntimeSyncStatus('synced');
  } catch (err) {
    hasUnsyncedChanges = true;
    setRuntimeSyncStatus('error');
    scheduleRetry();
    console.error('Failed to auto-save NeetCode to Supabase:', err);
  }
}

function scheduleRetry(): void {
  if (typeof window === 'undefined' || retrySaveTimeout) return;
  retrySaveTimeout = setTimeout(() => {
    retrySaveTimeout = null;
    if (hasUnsyncedChanges) {
      const payload = extractPersistedNeetcodeState(useNeetcodeStore.getState());
      void pushMergedStateToServer(payload);
    }
  }, 3000);
}

/**
 * Flushes any pending debounced NeetCode save immediately (e.g., before tab hide/unload).
 */
export function flushNeetcodeSave(): void {
  if (typeof window === 'undefined') return;
  if (neetcodeSaveTimeout) {
    clearTimeout(neetcodeSaveTimeout);
    neetcodeSaveTimeout = null;
  } else if (!hasUnsyncedChanges) {
    return;
  }
  const payload = extractPersistedNeetcodeState(useNeetcodeStore.getState());
  void pushMergedStateToServer(payload, true);
}

export const useNeetcodeStore = create<NeetcodeStoreState>()(
  persist(
    (set, get) => ({
      // State defaults
      progress: {},
      currentPosition: 1,
      activeSession: null,
      sessionHistory: [],
      lastActivityDate: undefined,
      lastReactivationDate: undefined,
      reactivationDismissedAt: undefined,
      spacedRepetitionConfig: DEFAULT_SPACED_REPETITION_CONFIG,
      dailyPracticeConfig: DEFAULT_DAILY_PRACTICE_CONFIG,
      reactivationConfig: DEFAULT_REACTIVATION_CONFIG,
      stateUpdatedAt: undefined,
      lastResetAt: undefined,
      configUpdatedAt: undefined,
      positionUpdatedAt: undefined,
      deletedAttemptIds: undefined,
      deletedSessionIds: undefined,
      syncStatus: 'idle',

      recordAttempt: (problemId, outcome, recallRating, notes, timeSpentMinutes, completedDate) => {
        const wallNowIso = new Date().toISOString();
        let attemptDate = new Date(wallNowIso);
        if (completedDate) {
          const parsedIso = parseDateStringToIso(completedDate);
          if (parsedIso) attemptDate = new Date(parsedIso);
        }
        const attemptIso = attemptDate.toISOString();
        const attemptId = crypto.randomUUID();
        const attemptRecord: AttemptRecord = {
          id: attemptId,
          timestamp: attemptIso,
          outcome,
          recallRating,
          notes,
          timeSpentMinutes,
          updatedAt: wallNowIso,
        };

        set((state) => {
          const existing =
            state.progress[problemId] ?? createDefaultProgress(problemId);

          // Update outcome flags
          const hasAttempted = true;
          const isSolved = outcome === 'solved_independently' || outcome === 'solved_with_hints';
          const hasSolvedIndependently =
            existing.hasSolvedIndependently || outcome === 'solved_independently';
          const hasSolvedWithHints =
            existing.hasSolvedWithHints || outcome === 'solved_with_hints';
          const hasSolutionViewed =
            existing.hasSolutionViewed || outcome === 'solution_viewed';

          // Update scheduling and review indicators
          let nextReviewDate = existing.nextReviewDate;
          let lastRecallRating = existing.lastRecallRating;
          let needsReview = existing.needsReview;

          if (recallRating !== undefined) {
            lastRecallRating = recallRating;
            nextReviewDate = calculateNextReviewDate(
              recallRating,
              state.spacedRepetitionConfig,
              attemptDate
            );
            needsReview = recallRating < 3;
          } else if (outcome === 'attempted' || outcome === 'solution_viewed') {
            needsReview = true;
          }

          const updatedRaw: ProblemProgress = {
            ...existing,
            hasAttempted,
            hasSolvedIndependently,
            hasSolvedWithHints,
            hasSolutionViewed,
            needsReview,
            needsReviewUpdatedAt:
              recallRating === undefined && (outcome === 'attempted' || outcome === 'solution_viewed')
                ? wallNowIso
                : existing.needsReviewUpdatedAt,
            lastRecallRating,
            nextReviewDate,
            completedDate: isSolved
              ? (completedDate ? attemptIso : (existing.completedDate || attemptIso))
              : existing.completedDate,
            completedDateUpdatedAt:
              isSolved && completedDate ? wallNowIso : existing.completedDateUpdatedAt,
            firstAttemptDate: existing.firstAttemptDate || attemptIso,
            lastAttemptDate: attemptIso,
            attempts: [...(existing.attempts || []), attemptRecord],
          };

          const updatedProgress = recalculateProgress(
            problemId,
            updatedRaw,
            state.spacedRepetitionConfig
          );

          // Advance currentPosition if solved and problem's order >= currentPosition
          let newPosition = state.currentPosition;
          if (outcome === 'solved_independently' || outcome === 'solved_with_hints') {
            const problem = NEETCODE_PROBLEMS.find((p) => p.id === problemId);
            if (problem && problem.order >= state.currentPosition) {
              newPosition = problem.order + 1;
            }
          }

          // If an active session contains this problem, update its status
          let updatedActiveSession = state.activeSession;
          if (state.activeSession) {
            const pIdx = state.activeSession.problems.findIndex(
              (p) => p.problemId === problemId
            );
            if (pIdx !== -1) {
              const updatedProblems = [...state.activeSession.problems];
              updatedProblems[pIdx] = {
                ...updatedProblems[pIdx],
                completed: true,
                attemptId,
              };
              updatedActiveSession = {
                ...state.activeSession,
                problems: updatedProblems,
              };
            }
          }

          return {
            progress: {
              ...state.progress,
              [problemId]: updatedProgress,
            },
            currentPosition: newPosition,
            activeSession: updatedActiveSession,
            lastActivityDate: wallNowIso,
            stateUpdatedAt: wallNowIso,
          };
        });
      },

      recordReview: (problemId, recallRating, notes) => {
        const nowIso = new Date().toISOString();
        const reviewRecord: ReviewRecord = {
          id: crypto.randomUUID(),
          timestamp: nowIso,
          recallRating,
          notes,
        };

        set((state) => {
          const existing =
            state.progress[problemId] ?? createDefaultProgress(problemId);
          const nextReviewDate = calculateNextReviewDate(
            recallRating,
            state.spacedRepetitionConfig
          );

          const updatedProgress: ProblemProgress = {
            ...existing,
            lastReviewDate: nowIso,
            lastRecallRating: recallRating,
            nextReviewDate,
            needsReview: recallRating < 3,
            reviews: [...(existing.reviews || []), reviewRecord],
          };

          return {
            progress: {
              ...state.progress,
              [problemId]: updatedProgress,
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      updateProblemNotes: (problemId, updates) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const existing =
            state.progress[problemId] ?? createDefaultProgress(problemId);

          const hasNotesChange =
            updates.personalNotes !== undefined ||
            updates.keyApproach !== undefined ||
            updates.timeComplexity !== undefined ||
            updates.spaceComplexity !== undefined ||
            updates.understandsPattern !== undefined;

          const updatedProgress: ProblemProgress = {
            ...existing,
            personalNotes:
              updates.personalNotes !== undefined
                ? updates.personalNotes
                : existing.personalNotes,
            keyApproach:
              updates.keyApproach !== undefined
                ? updates.keyApproach
                : existing.keyApproach,
            timeComplexity:
              updates.timeComplexity !== undefined
                ? updates.timeComplexity
                : existing.timeComplexity,
            spaceComplexity:
              updates.spaceComplexity !== undefined
                ? updates.spaceComplexity
                : existing.spaceComplexity,
            understandsPattern:
              updates.understandsPattern !== undefined
                ? updates.understandsPattern
                : existing.understandsPattern,
            completedDate:
              updates.completedDate !== undefined
                ? parseDateStringToIso(updates.completedDate)
                : existing.completedDate,
            notesUpdatedAt: hasNotesChange ? nowIso : existing.notesUpdatedAt,
            completedDateUpdatedAt:
              updates.completedDate !== undefined
                ? nowIso
                : existing.completedDateUpdatedAt,
          };

          return {
            progress: {
              ...state.progress,
              [problemId]: updatedProgress,
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      toggleNeedsReview: (problemId) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const existing =
            state.progress[problemId] ?? createDefaultProgress(problemId);
          return {
            progress: {
              ...state.progress,
              [problemId]: {
                ...existing,
                needsReview: !existing.needsReview,
                needsReviewUpdatedAt: nowIso,
              },
            },
            stateUpdatedAt: nowIso,
          };
        });
      },

      startSession: (type, problems) => {
        const nowIso = new Date().toISOString();
        const session: PracticeSession = {
          id: crypto.randomUUID(),
          type,
          startedAt: nowIso,
          problems: problems.map((p) => ({
            ...p,
            completed: p.completed ?? false,
          })),
          currentIndex: 0,
        };

        set({
          activeSession: session,
          lastActivityDate: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      completeSessionProblem: (problemId, attemptId) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          if (!state.activeSession) return state;

          const updatedProblems = state.activeSession.problems.map((p) => {
            if (p.problemId === problemId) {
              return {
                ...p,
                completed: true,
                attemptId: attemptId ?? p.attemptId,
              };
            }
            return p;
          });

          return {
            activeSession: {
              ...state.activeSession,
              problems: updatedProblems,
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      advanceSession: () => {
        const nowIso = new Date().toISOString();
        set((state) => {
          if (!state.activeSession) return state;
          return {
            activeSession: {
              ...state.activeSession,
              currentIndex: Math.min(
                state.activeSession.currentIndex + 1,
                state.activeSession.problems.length
              ),
            },
            stateUpdatedAt: nowIso,
          };
        });
      },

      endSession: () => {
        const nowIso = new Date().toISOString();
        set((state) => {
          if (!state.activeSession) return state;

          const { activeSession, progress } = state;
          const completedProblems = activeSession.problems.filter((p) => p.completed);
          const attemptedProblems = activeSession.problems.filter(
            (p) => p.completed || Boolean(p.attemptId)
          );

          let totalRecall = 0;
          let recallCount = 0;

          for (const sp of activeSession.problems) {
            const prog = progress[sp.problemId];
            if (prog) {
              if (sp.attemptId) {
                const attempt = prog.attempts?.find((a) => a.id === sp.attemptId);
                if (attempt?.recallRating) {
                  totalRecall += attempt.recallRating;
                  recallCount++;
                  continue;
                }
              }
              if (sp.completed && prog.lastRecallRating) {
                totalRecall += prog.lastRecallRating;
                recallCount++;
              }
            }
          }

          const averageRecall =
            recallCount > 0 ? Number((totalRecall / recallCount).toFixed(2)) : undefined;

          const historyEntry: SessionHistoryEntry = {
            id: activeSession.id,
            type: activeSession.type,
            date: nowIso,
            problemsAttempted: Math.max(attemptedProblems.length, completedProblems.length),
            problemsCompleted: completedProblems.length,
            averageRecall,
          };

          const isReactivation = activeSession.type === 'reactivation';
          const hasActivity = attemptedProblems.length > 0 || completedProblems.length > 0;

          return {
            activeSession: null,
            sessionHistory: hasActivity ? [...state.sessionHistory, historyEntry] : state.sessionHistory,
            lastReactivationDate: isReactivation ? nowIso : state.lastReactivationDate,
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      cancelSession: () => {
        const nowIso = new Date().toISOString();
        set({
          activeSession: null,
          lastActivityDate: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      pauseSession: () => {
        const nowIso = new Date().toISOString();
        set({
          lastActivityDate: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      updateSpacedRepetitionConfig: (config) => {
        const nowIso = new Date().toISOString();
        set((state) => ({
          spacedRepetitionConfig: {
            ...state.spacedRepetitionConfig,
            ...config,
            intervals: {
              ...state.spacedRepetitionConfig.intervals,
              ...(config.intervals || {}),
            },
          },
          configUpdatedAt: nowIso,
          stateUpdatedAt: nowIso,
        }));
      },

      updateDailyPracticeConfig: (config) => {
        const nowIso = new Date().toISOString();
        set((state) => ({
          dailyPracticeConfig: {
            ...state.dailyPracticeConfig,
            ...config,
          },
          configUpdatedAt: nowIso,
          stateUpdatedAt: nowIso,
        }));
      },

      updateReactivationConfig: (config) => {
        const nowIso = new Date().toISOString();
        set((state) => ({
          reactivationConfig: {
            ...state.reactivationConfig,
            ...config,
          },
          configUpdatedAt: nowIso,
          stateUpdatedAt: nowIso,
        }));
      },

      dismissReactivation: () => {
        const nowIso = new Date().toISOString();
        set({
          reactivationDismissedAt: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      touchActivity: () => {
        const nowIso = new Date().toISOString();
        set({
          lastActivityDate: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      updatePosition: (position) => {
        const nowIso = new Date().toISOString();
        set({
          currentPosition: Math.max(1, position),
          positionUpdatedAt: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      getProgress: (problemId: string) => {
        const current = get().progress[problemId];
        if (current) return current;
        const initial = createDefaultProgress(problemId);
        set((state) => ({
          progress: {
            ...state.progress,
            [problemId]: initial,
          },
        }));
        return initial;
      },

      updateAttempt: (problemId, attemptId, updates) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const existing = state.progress[problemId];
          if (!existing) return state;

          const attempts = (existing.attempts || []).map((att) => {
            if (att.id !== attemptId) return att;
            let timestamp = att.timestamp;
            if (updates.timestamp) {
              const parsedIso = parseDateStringToIso(updates.timestamp);
              if (parsedIso) timestamp = parsedIso;
            }
            return {
              ...att,
              outcome: updates.outcome ?? att.outcome,
              recallRating:
                'recallRating' in updates
                  ? updates.recallRating
                  : att.recallRating,
              notes: 'notes' in updates ? updates.notes : att.notes,
              timeSpentMinutes:
                'timeSpentMinutes' in updates
                  ? updates.timeSpentMinutes
                  : att.timeSpentMinutes,
              timestamp,
              updatedAt: nowIso,
            };
          });

          const updatedProg = recalculateProgress(
            problemId,
            { ...existing, attempts },
            state.spacedRepetitionConfig
          );

          return {
            progress: {
              ...state.progress,
              [problemId]: updatedProg,
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      deleteAttempt: (problemId, attemptId) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const existing = state.progress[problemId];
          if (!existing) return state;

          const attempts = (existing.attempts || []).filter(
            (att) => att.id !== attemptId
          );

          const updatedProg = recalculateProgress(
            problemId,
            { ...existing, attempts },
            state.spacedRepetitionConfig
          );

          return {
            progress: {
              ...state.progress,
              [problemId]: updatedProg,
            },
            deletedAttemptIds: {
              ...(state.deletedAttemptIds || {}),
              [attemptId]: nowIso,
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      setCompletedDate: (problemId, date) => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const existing =
            state.progress[problemId] ?? createDefaultProgress(problemId);
          const formattedDate = parseDateStringToIso(date);
          return {
            progress: {
              ...state.progress,
              [problemId]: {
                ...existing,
                completedDate: formattedDate,
                completedDateUpdatedAt: nowIso,
              },
            },
            lastActivityDate: nowIso,
            stateUpdatedAt: nowIso,
          };
        });
      },

      deleteSessionHistoryEntry: (sessionId) => {
        const nowIso = new Date().toISOString();
        set((state) => ({
          sessionHistory: state.sessionHistory.filter((s) => s.id !== sessionId),
          deletedSessionIds: {
            ...(state.deletedSessionIds || {}),
            [sessionId]: nowIso,
          },
          stateUpdatedAt: nowIso,
        }));
      },

      clearSessionHistory: () => {
        const nowIso = new Date().toISOString();
        set((state) => {
          const tombstones = { ...(state.deletedSessionIds || {}) };
          for (const s of state.sessionHistory) {
            tombstones[s.id] = nowIso;
          }
          return {
            sessionHistory: [],
            deletedSessionIds: tombstones,
            stateUpdatedAt: nowIso,
          };
        });
      },

      resetAllProgress: () => {
        const nowIso = new Date().toISOString();
        set({
          progress: {},
          currentPosition: 1,
          activeSession: null,
          sessionHistory: [],
          lastActivityDate: undefined,
          lastReactivationDate: undefined,
          reactivationDismissedAt: undefined,
          deletedAttemptIds: undefined,
          deletedSessionIds: undefined,
          lastResetAt: nowIso,
          stateUpdatedAt: nowIso,
        });
      },

      syncFromDatabase: async () => {
        if (typeof window === 'undefined') return;
        if (syncInFlight) return syncInFlight;

        syncInFlight = (async () => {
          setRuntimeSyncStatus('syncing');
          try {
            const res = await fetch('/api/neetcode', { cache: 'no-store' });
            if (!res.ok) throw new Error('API error');
            const data = await res.json();
            if (data.configured === false) {
              setRuntimeSyncStatus('idle');
              return;
            }

            const serverState = data.state as Partial<NeetcodeState> | null;
            const currentLocal = extractPersistedNeetcodeState(get());
            const merged = mergeNeetcodeStates(currentLocal, serverState);

            if (hasNeetcodeStateDifference(currentLocal, merged)) {
              isApplyingServerSync = true;
              try {
                set(merged);
              } finally {
                isApplyingServerSync = false;
              }
            }

            const serverNeedsUpdate =
              !serverState || hasNeetcodeStateDifference(serverState, merged);
            if (serverNeedsUpdate || hasUnsyncedChanges) {
              const hasAnyData =
                Object.keys(merged.progress || {}).length > 0 ||
                (merged.sessionHistory || []).length > 0 ||
                Boolean(merged.activeSession) ||
                Boolean(merged.lastResetAt);
              if (hasAnyData || serverState) {
                await pushMergedStateToServer(merged);
              } else {
                setRuntimeSyncStatus('synced');
              }
            } else {
              setRuntimeSyncStatus('synced');
            }
          } catch (err) {
            setRuntimeSyncStatus('error');
            console.error('Error syncing NeetCode state with Supabase:', err);
          } finally {
            syncInFlight = null;
          }
        })();

        return syncInFlight;
      },
    }),
    {
      name: 'neetcode-tracker-storage',
      version: 2,
      partialize: (state) => extractPersistedNeetcodeState(state) as NeetcodeStoreState,
      migrate: (persistedState: unknown) => {
        const state = persistedState as Partial<NeetcodeStoreState> | undefined;
        if (state?.dailyPracticeConfig && state.dailyPracticeConfig.maxProblemsPerSession === 5) {
          state.dailyPracticeConfig.maxProblemsPerSession = 3;
        }
        return state as NeetcodeStoreState;
      },
    }
  )
);

if (typeof window !== 'undefined') {
  useNeetcodeStore.subscribe((state, prevState) => {
    if (isApplyingServerSync) return;
    if (!hasNeetcodeStateDifference(state, prevState)) return;
    hasUnsyncedChanges = true;
    setRuntimeSyncStatus('syncing');
    if (neetcodeSaveTimeout) clearTimeout(neetcodeSaveTimeout);
    neetcodeSaveTimeout = setTimeout(() => {
      neetcodeSaveTimeout = null;
      const payload = extractPersistedNeetcodeState(useNeetcodeStore.getState());
      void pushMergedStateToServer(payload);
    }, 150);
  });
}
