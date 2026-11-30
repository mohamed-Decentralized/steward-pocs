import { CooldownGate } from "./cache.ts";

export interface BoardPostCoreLike {
  createBoardPost(
    business: string,
    body: { title?: string; body: string; channel?: string },
  ): Promise<{ id?: string }>;
}

/**
 * Manages templated Steward Board milestone posts with per-entity stage
 * deduplication and a CooldownGate when the Sandbox Board returns 503.
 */
export class BoardPostManager {
  readonly #gate = new CooldownGate();
  readonly #sentStages = new Set<string>();

  async postStageOnce(
    core: BoardPostCoreLike,
    business: string,
    dedupeKey: string,
    body: { title?: string; body: string; channel?: string },
  ): Promise<boolean> {
    if (this.#gate.isOpen() || this.#sentStages.has(dedupeKey)) {
      return false;
    }
    try {
      await core.createBoardPost(business, body);
      this.#sentStages.add(dedupeKey);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("503") || msg.includes("unavailable")) {
        this.#gate.trip();
      }
      return false;
    }
  }

  formatMilestone(params: {
    caseKey: string;
    hireName: string;
    stageLabel: string;
    detail: string;
    region?: string;
  }): { title: string; body: string } {
    const regionTag = params.region && params.region !== "DEFAULT" ? `[${params.region}] ` : "";
    return {
      title: `${regionTag}${params.caseKey}: ${params.stageLabel}`,
      body: `${params.hireName} — ${params.detail}`,
    };
  }
}
