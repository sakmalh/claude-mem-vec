/**
 * Per-session budget for mid-turn hints.
 *
 * A prompt hook fires once per prompt, so it needs no memory. A tool hook fires on
 * every tool call — dozens per turn — and the same three skills would be re-injected
 * until the user stopped reading them. The whole value of a mid-turn hint is that it
 * arrives once, at the moment it becomes relevant.
 *
 * Two independent limits, because they fail differently. Deduplication stops the same
 * skill being repeated; the budget stops a long session accumulating a drip of
 * different ones. Held in the worker rather than on disk: it is per-session state with
 * no meaning after the session ends, and a lost budget on worker restart costs at most
 * a few extra hints.
 */

/** Sessions tracked at once. Oldest is evicted — a stale session cannot leak memory. */
const MAX_TRACKED_SESSIONS = 64;

interface SessionState {
  readonly hinted: Set<string>;
  count: number;
}

export class SessionHintBudget {
  readonly #sessions = new Map<string, SessionState>();
  readonly #maxPerSession: number;

  constructor(maxPerSession: number) {
    this.#maxPerSession = maxPerSession;
  }

  #state(sessionId: string): SessionState {
    const existing = this.#sessions.get(sessionId);
    if (existing) {
      // Refresh insertion order so the busiest session is the last one evicted.
      this.#sessions.delete(sessionId);
      this.#sessions.set(sessionId, existing);
      return existing;
    }
    if (this.#sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest !== undefined) this.#sessions.delete(oldest);
    }
    const fresh: SessionState = { hinted: new Set(), count: 0 };
    this.#sessions.set(sessionId, fresh);
    return fresh;
  }

  /** Whether this session has any mid-turn hints left to spend. */
  hasBudget(sessionId: string): boolean {
    return this.#state(sessionId).count < this.#maxPerSession;
  }

  /** Names not already hinted in this session, in the order given. */
  unseen(sessionId: string, names: readonly string[]): string[] {
    const { hinted } = this.#state(sessionId);
    return names.filter((n) => !hinted.has(n));
  }

  /** Records that these names were injected, spending one unit of budget. */
  spend(sessionId: string, names: readonly string[]): void {
    const state = this.#state(sessionId);
    for (const n of names) state.hinted.add(n);
    state.count += 1;
  }

  /** Test seam: forget everything. */
  clear(): void {
    this.#sessions.clear();
  }
}
