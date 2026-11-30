export interface BusinessLifecycleMeta {
  lastSeq: number;
  readOnly: boolean;
  readOnlyEndsAt?: string;
  defaultPackage?: string;
  defaultProjectId?: string;
  feedState?: "connected" | "failed" | "suspended" | "disconnected";
  feedUpdatedAt?: string;
}

export interface CatchUpEnvelope {
  id: string;
  type: string;
  seq: number;
  business: string;
  at: string;
  data: Record<string, unknown>;
}

export interface CatchUpPage {
  events: CatchUpEnvelope[];
  next_after: number;
  more: boolean;
}

/**
 * Replays missed Steward events starting after `lastSeq`, deduplicating against
 * already-seen event IDs in memory/storage before updating the persisted cursor.
 */
export async function catchUpBusinessEvents(
  fetchPage: (after: number) => Promise<CatchUpPage>,
  getLastSeq: () => Promise<number>,
  setLastSeq: (seq: number) => Promise<void>,
  seenIds: Set<string>,
  dispatch: (event: CatchUpEnvelope) => Promise<void>,
): Promise<number> {
  let after = await getLastSeq();
  let processed = 0;

  for (let pageCount = 0; pageCount < 5; pageCount += 1) {
    const page = await fetchPage(after).catch(() => null);
    if (!page || page.events.length === 0) {
      if (page && page.next_after > after) {
        await setLastSeq(page.next_after);
      }
      break;
    }

    for (const env of page.events) {
      if (!seenIds.has(env.id)) {
        seenIds.add(env.id);
        await dispatch(env);
        processed += 1;
      }
      if (env.seq > after) {
        after = env.seq;
      }
    }

    if (page.next_after > after) {
      after = page.next_after;
    }
    await setLastSeq(after);
    if (!page.more) break;
  }

  return processed;
}

/**
 * Coordinates cold-start synchronous event catch-up and non-blocking periodic
 * background catch-ups so interactive page renders never stall on `listEvents`.
 */
export class CatchUpCoordinator {
  readonly #lastCheckedAt = new Map<string, number>();
  readonly #inflight = new Map<string, Promise<number>>();
  readonly #intervalMs: number;

  constructor(intervalMs = 30_000) {
    this.#intervalMs = intervalMs;
  }

  /** Awaits catch-up only on first load for `business`; refreshes stale ones in background. */
  async ensureFresh(business: string, run: () => Promise<number>): Promise<void> {
    const last = this.#lastCheckedAt.get(business);
    if (last === undefined) {
      await this.#trigger(business, run);
      return;
    }
    if (Date.now() - last > this.#intervalMs && !this.#inflight.has(business)) {
      void this.#trigger(business, run);
    }
  }

  #trigger(business: string, run: () => Promise<number>): Promise<number> {
    const existing = this.#inflight.get(business);
    if (existing) return existing;
    const task = run()
      .catch(() => 0)
      .finally(() => {
        this.#lastCheckedAt.set(business, Date.now());
        this.#inflight.delete(business);
      });
    this.#inflight.set(business, task);
    return task;
  }
}
