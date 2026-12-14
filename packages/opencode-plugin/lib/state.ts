// Per-session cooldown facts. The TUI owns these in memory.

export interface SessionState {
  version: 1;
  /** Whether any compaction (manual, automatic, or this mod's) has run in this session. */
  compacted: boolean;
  /** The first known context size after the latest compaction. */
  baseline: number | null;
  /** Completed main-loop exchanges since the latest compaction (or session start). */
  completed: number;
  lastHintAt: number | null;
  lastHintKey: string | null;
  snoozeUntil: number;
  retryAfter: number;
  failures: number;
  updatedAt: number;
}

export function initialState(compacted: boolean, now: number): SessionState {
  return {
    version: 1,
    compacted,
    baseline: null,
    completed: 0,
    lastHintAt: null,
    lastHintKey: null,
    snoozeUntil: 0,
    retryAfter: 0,
    failures: 0,
    updatedAt: now,
  };
}

export function cooldownReason(
  state: SessionState,
  tokens: number,
  now: number,
): string | undefined {
  if (now < state.retryAfter) return "TypeSafe backoff";
  if (state.completed < state.snoozeUntil) return "Snoozed";
  if (
    state.compacted &&
    (state.baseline === null || tokens - state.baseline < 20000 || state.completed < 3)
  )
    return "Waiting for 20k new tokens and 3 completed exchanges after compaction";
  return undefined;
}

/** Records one completed exchange, taking the post-compaction baseline from fresh usage. */
export function completeExchange(
  state: SessionState,
  tokens: number | undefined,
  now: number,
): SessionState {
  const next = { ...state, completed: state.completed + 1, updatedAt: now };
  if (next.compacted && next.baseline === null && typeof tokens === "number") {
    next.baseline = tokens;
  }
  return next;
}

export function backoff(state: SessionState, now: number): SessionState {
  const failures = Math.min(state.failures + 1, 6);
  return {
    ...state,
    failures,
    retryAfter: now + Math.min(300000, 5000 * 2 ** failures),
    updatedAt: now,
  };
}
