import { TtlCache } from "./cache.ts";

export interface FirstNamesCoreLike {
  firstNames(
    business: string,
    project: string,
    people: string[],
    viewer?: unknown,
  ): Promise<{ names: Array<{ person: string; first_name?: string | null }> }>;
}

/**
 * Resolves and caches member first names via Steward `getFirstNames`
 * (`FirstNames` array shape per `contract.ts`) with 1h TTL and email fallback.
 */
export class NameResolver {
  readonly #cache = new TtlCache<Record<string, string>>();

  async resolveMany(
    core: FirstNamesCoreLike,
    business: string,
    projectId: string,
    peopleIds: string[],
    viewer?: unknown,
    fallbacks: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const unique = [...new Set(peopleIds.filter(Boolean))].sort();
    if (unique.length === 0 || !projectId) return {};

    const cacheKey = `${business}:${projectId}:names:${unique.join(",")}`;
    return this.#cache.getOrLoad(cacheKey, 60 * 60_000, async () => {
      const res = await core
        .firstNames(business, projectId, unique, viewer)
        .catch(() => ({ names: [] as Array<{ person: string; first_name?: string | null }> }));

      const byId = new Map(res.names.map((n) => [n.person, n.first_name]));
      const resolved: Record<string, string> = {};
      for (const id of unique) {
        const apiName = byId.get(id);
        if (apiName && apiName.trim()) {
          resolved[id] = apiName.trim();
        } else if (fallbacks[id]) {
          resolved[id] = fallbacks[id].split(/[\s@]+/)[0] || fallbacks[id];
        } else {
          resolved[id] = id;
        }
      }
      return resolved;
    });
  }

  invalidate(business: string): void {
    this.#cache.invalidatePrefix(`${business}:`);
  }
}
