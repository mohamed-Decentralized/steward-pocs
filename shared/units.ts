import { TtlCache } from "./cache.ts";

export interface OrgUnit {
  id: string;
  name: string;
  parent?: string;
}

export interface ReportingLine {
  person: string;
  manager: string;
}

export type RegionCode = "APAC" | "EMEA" | "AMERICAS" | "DEFAULT";

export interface RoutedOrgResult {
  unitId?: string;
  unitName?: string;
  region: RegionCode;
  hiringManagerId?: string;
  skipLevelManagerId?: string;
  fallbackUsed: boolean;
}

const REGION_KEYWORDS: Array<{ region: RegionCode; patterns: string[] }> = [
  { region: "APAC", patterns: ["apac", "singapore", "tokyo", "sydney", "india", "bangalore", "asia"] },
  { region: "EMEA", patterns: ["emea", "london", "berlin", "paris", "dubai", "europe", "uk"] },
  { region: "AMERICAS", patterns: ["americas", "us", "ny", "sf", "toronto", "canada", "latam"] },
];

/**
 * Infers a region code from a department or unit name.
 */
export function inferRegionFromText(text?: string): RegionCode {
  const lower = (text || "").toLowerCase();
  if (!lower) return "DEFAULT";
  for (const entry of REGION_KEYWORDS) {
    if (entry.patterns.some((p) => lower.includes(p))) {
      return entry.region;
    }
  }
  return "DEFAULT";
}

/**
 * Walks Steward reporting lines up to `maxDepth` hops from `personId` to find
 * direct and skip-level managers without looping on cycles.
 */
export function walkManagerChain(
  personId: string | undefined,
  lines: ReportingLine[],
  maxDepth = 3,
): string[] {
  if (!personId) return [];
  const chain: string[] = [];
  const visited = new Set<string>([personId]);
  let current = personId;

  for (let i = 0; i < maxDepth; i += 1) {
    const edge = lines.find((l) => l.person === current);
    if (!edge || !edge.manager || visited.has(edge.manager)) break;
    visited.add(edge.manager);
    chain.push(edge.manager);
    current = edge.manager;
  }
  return chain;
}

/**
 * Caches Steward org units and routes onboarding cases by department + reporting lines.
 */
export class OrgUnitRouter {
  readonly #unitsCache = new TtlCache<OrgUnit[]>();

  async loadUnits(business: string, loader: () => Promise<OrgUnit[]>): Promise<OrgUnit[]> {
    return this.#unitsCache.getOrLoad(`${business}:units`, 5 * 60_000, loader).catch(() => []);
  }

  invalidate(business: string): void {
    this.#unitsCache.invalidate(`${business}:units`);
  }

  route(
    department: string | undefined,
    ownerId: string | undefined,
    units: OrgUnit[],
    lines: ReportingLine[],
  ): RoutedOrgResult {
    const normalizedDept = (department || "").trim().toLowerCase();
    const matchedUnit = normalizedDept
      ? units.find(
          (u) =>
            u.name.toLowerCase() === normalizedDept ||
            u.name.toLowerCase().includes(normalizedDept) ||
            normalizedDept.includes(u.name.toLowerCase()),
        )
      : undefined;

    const region = inferRegionFromText(matchedUnit?.name || department);
    const chain = walkManagerChain(ownerId, lines, 3);

    return {
      unitId: matchedUnit?.id,
      unitName: matchedUnit?.name,
      region,
      hiringManagerId: chain[0],
      skipLevelManagerId: chain[1] ?? chain[0],
      fallbackUsed: !matchedUnit,
    };
  }
}
