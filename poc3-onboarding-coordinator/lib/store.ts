import { join } from "node:path";
import type { SignedIn } from "@pente-ai-inc/module-sdk";
import type { BusinessLifecycleMeta } from "../../shared/lifecycle.ts";
import { AtomicJsonStore, makeActivity } from "../../shared/store.ts";
import type { CaseView } from "./ui.ts";

export type OnboardingCase = CaseView & {
  assignment: string;
  grant: string;
  completed: boolean;
  isDemo?: boolean;
  sourceEmail?: string;
  handoffOwner?: string;
  reviewer?: string;
};

const META_KEY = "__meta__";
type RawOnboardingStore = Record<string, unknown>;

/** Ensures older stored onboarding cases have default display fields. */
export function hydrateCase(item: OnboardingCase): OnboardingCase {
  return {
    ...item,
    package: item.package || "standard",
    updatedAt: item.updatedAt || new Date().toISOString(),
    activity: item.activity?.length ? item.activity : [makeActivity("Onboarding case received")],
  };
}

function listCases(stored: RawOnboardingStore, business: string): OnboardingCase[] {
  const raw = stored[business];
  return Array.isArray(raw) ? (raw as OnboardingCase[]) : [];
}

function metaMap(stored: RawOnboardingStore): Record<string, BusinessLifecycleMeta> {
  const raw = stored[META_KEY];
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, BusinessLifecycleMeta>)
    : {};
}

/**
 * Serialized persistence wrapper for POC 3 onboarding cases and lifecycle
 * metadata keyed by business.
 */
export class OnboardingStore {
  readonly #store: AtomicJsonStore<RawOnboardingStore>;

  constructor(storePath = join(process.cwd(), ".poc-data", "onboarding-cases.json")) {
    this.#store = new AtomicJsonStore<RawOnboardingStore>(storePath, () => ({}));
  }

  /** Returns hydrated onboarding cases for one business. */
  async casesFor(business: string): Promise<Map<string, OnboardingCase>> {
    const stored = await this.#store.read();
    return new Map(listCases(stored, business).map((item) => [item.id, hydrateCase(item)]));
  }

  /** Atomically replaces all onboarding cases for one business. */
  async saveCases(business: string, cases: Map<string, OnboardingCase>): Promise<void> {
    await this.#store.update((stored) => {
      stored[business] = [...cases.values()];
    });
  }

  /** Mutates one business's onboarding cases under the store mutex. */
  async updateBusiness<R>(
    business: string,
    fn: (cases: Map<string, OnboardingCase>) => Promise<R> | R,
  ): Promise<R> {
    return this.#store.update(async (stored) => {
      const cases = new Map(listCases(stored, business).map((item) => [item.id, hydrateCase(item)]));
      const result = await fn(cases);
      stored[business] = [...cases.values()];
      return result;
    });
  }

  /** Reads lifecycle metadata (`lastSeq`, `readOnly`) for a business. */
  async getMeta(business: string): Promise<BusinessLifecycleMeta> {
    const stored = await this.#store.read();
    return metaMap(stored)[business] ?? { lastSeq: 0, readOnly: false };
  }

  /** Updates lifecycle metadata (`lastSeq`, `readOnly`, `defaultPackage`) for a business. */
  async patchMeta(business: string, patch: Partial<BusinessLifecycleMeta>): Promise<BusinessLifecycleMeta> {
    return this.#store.update((stored) => {
      const map = metaMap(stored);
      const next: BusinessLifecycleMeta = { ...(map[business] ?? { lastSeq: 0, readOnly: false }), ...patch };
      map[business] = next;
      stored[META_KEY] = map;
      return next;
    });
  }

  /** Allocates a monotonic, never-reused key (`<PREFIX>-<N>`) per project key_prefix. */
  async allocatePrefixKey(business: string, prefix: string, existingCases: Map<string, OnboardingCase>): Promise<string> {
    const cleanPrefix = /^[A-Z][A-Z0-9]{1,9}$/.test(prefix) ? prefix : "ONB";
    return this.#store.update((stored) => {
      const countersRoot = (stored.__prefixCounters as Record<string, Record<string, number>> | undefined) ?? {};
      const bizCounters = countersRoot[business] ?? {};
      let maxExisting = cleanPrefix === "ONB" ? existingCases.size : 0;
      const re = new RegExp(`^${cleanPrefix}-(\\d+)$`);
      for (const item of existingCases.values()) {
        const m = item.caseKey?.match(re);
        if (m) maxExisting = Math.max(maxExisting, Number(m[1]));
      }
      const nextNum = Math.max(bizCounters[cleanPrefix] ?? 0, maxExisting) + 1;
      bizCounters[cleanPrefix] = nextNum;
      countersRoot[business] = bizCounters;
      stored.__prefixCounters = countersRoot;
      return `${cleanPrefix}-${nextNum}`;
    });
  }

  /** Returns whether the module is currently in a read-only retention window for `business`. */
  async isReadOnly(business: string): Promise<boolean> {
    return (await this.getMeta(business)).readOnly;
  }

  /** Deletes all stored cases and lifecycle state for a purged/removed business. */
  async deleteBusiness(business: string): Promise<number> {
    return this.#store.update((stored) => {
      const deleted = listCases(stored, business).length;
      delete stored[business];
      const map = metaMap(stored);
      delete map[business];
      stored[META_KEY] = map;
      return deleted;
    });
  }

  /** Picks the first business containing cases, falling back to the first allowed business. */
  async pickDefaultBusiness(businesses: SignedIn["check"]["businesses"]): Promise<string> {
    const stored = await this.#store.read().catch(() => ({} as RawOnboardingStore));
    const withCases = businesses.find((b) => listCases(stored, b.business).length > 0);
    return withCases?.business ?? businesses[0]?.business ?? "";
  }
}
