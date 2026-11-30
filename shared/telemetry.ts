import { TtlCache } from "./cache.ts";
import { optionalEnv } from "./config.ts";

export interface UsageSummary {
  configuredSources: number;
  events7d: number;
  sourceNames: string[];
  localCounts: Record<string, number>;
}

export interface UsageTrackerLike {
  start(): void;
  track(event: string, tags?: { person?: string }): void;
}

export interface UsageCoreLike {
  usageSources(business: string): Promise<{ sources: Array<{ name: string; events_7d?: number }> }>;
  usage(business: string, opts: { from?: string; to?: string; window_days?: number }): Promise<{ days: Array<{ count: number }> }>;
}

/**
 * Lightweight wrapper around Steward's privacy-preserving UsageTracker +
 * cached `listUsage` / `listUsageSources` summary reader.
 */
export class PocTelemetry {
  readonly #tracker: UsageTrackerLike | null;
  readonly #cache = new TtlCache<UsageSummary>();
  readonly #localCounts = new Map<string, number>();

  constructor(createTracker?: (opts: { steward: string; key: string; salt: string }) => UsageTrackerLike) {
    const key = optionalEnv("STEWARD_USAGE_KEY");
    const salt = optionalEnv("STEWARD_USAGE_SALT");
    const steward = optionalEnv("STEWARD_CORE_URL") || "https://sandbox.runsteward.ai";
    if (key && salt && createTracker) {
      this.#tracker = createTracker({ steward, key, salt });
      this.#tracker.start();
    } else {
      this.#tracker = null;
    }
  }

  /** Tracks an anonymized usage event; hashes `personId` locally inside UsageTracker before sending. */
  track(event: string, personId?: string): void {
    this.#localCounts.set(event, (this.#localCounts.get(event) ?? 0) + 1);
    this.#tracker?.track(event, personId ? { person: personId } : {});
  }

  /** Returns cached 7-day Steward telemetry summary merged with local session counters. */
  async summary(core: UsageCoreLike, business: string): Promise<UsageSummary> {
    const base = await this.#cache
      .getOrLoad(`${business}:usage`, 60_000, async () => {
        const to = new Date().toISOString().slice(0, 10);
        const fromDate = new Date();
        fromDate.setUTCDate(fromDate.getUTCDate() - 7);
        const from = fromDate.toISOString().slice(0, 10);

        const [sourcesRes, usageRes] = await Promise.all([
          core.usageSources(business).catch(() => ({ sources: [] as Array<{ name: string; events_7d?: number }> })),
          core.usage(business, { from, to, window_days: 7 }).catch(() => ({ days: [] as Array<{ count: number }> })),
        ]);
        const events7d =
          sourcesRes.sources.reduce((sum, s) => sum + (s.events_7d || 0), 0) ||
          usageRes.days.reduce((sum, d) => sum + (d.count || 0), 0);
        return {
          configuredSources: sourcesRes.sources.length,
          events7d,
          sourceNames: sourcesRes.sources.map((s) => s.name),
          localCounts: {},
        };
      })
      .catch(
        (): UsageSummary => ({
          configuredSources: 0,
          events7d: 0,
          sourceNames: [],
          localCounts: {},
        }),
      );

    return {
      ...base,
      localCounts: Object.fromEntries(this.#localCounts.entries()),
    };
  }
}
