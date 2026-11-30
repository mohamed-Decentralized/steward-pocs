import { join } from "node:path";
import type { OperationCall, SignedIn } from "@pente-ai-inc/module-sdk";
import type { BusinessLifecycleMeta } from "../../shared/lifecycle.ts";
import { AtomicJsonStore, makeActivity } from "../../shared/store.ts";
import type { RequestView } from "./ui.ts";

export type EquipmentRequest = RequestView & { contact: string };

export interface EquipmentStoreData extends Record<string, unknown> {
  requests: Record<string, EquipmentRequest[]>;
  operations: Record<string, Record<string, unknown>>;
  meta?: Record<string, BusinessLifecycleMeta>;
}

/** Ensures older stored equipment requests have default display arrays. */
export function hydrateRequest(item: EquipmentRequest): EquipmentRequest {
  return {
    ...item,
    updatedAt: item.updatedAt || new Date().toISOString(),
    activity: item.activity?.length ? item.activity : [makeActivity("Equipment request received from onboarding")],
    planSteps: item.planSteps ?? [],
  };
}

function normalizeStore(raw: EquipmentStoreData | Record<string, EquipmentRequest[]>): EquipmentStoreData {
  if ("requests" in raw && raw.requests && typeof raw.requests === "object") {
    return {
      requests: raw.requests as Record<string, EquipmentRequest[]>,
      operations: (raw.operations as Record<string, Record<string, unknown>>) ?? {},
      meta: (raw.meta as Record<string, BusinessLifecycleMeta>) ?? {},
    };
  }
  return { requests: raw as Record<string, EquipmentRequest[]>, operations: {}, meta: {} };
}

function operationKey(call: OperationCall): string | null {
  return call.idempotency_key ? `${call.business}\u0000${call.operation}\u0000${call.idempotency_key}` : null;
}

/**
 * Serialized persistence wrapper for POC 4 equipment requests, lifecycle state,
 * and idempotent RPC responses, keyed by business.
 */
export class EquipmentStore {
  readonly #store: AtomicJsonStore<EquipmentStoreData>;

  constructor(storePath = join(process.cwd(), ".poc-data", "equipment-requests.json")) {
    this.#store = new AtomicJsonStore<EquipmentStoreData>(storePath, () => ({ requests: {}, operations: {}, meta: {} }));
  }

  /** Returns hydrated equipment requests for one business. */
  async requestsFor(business: string): Promise<Map<string, EquipmentRequest>> {
    const data = normalizeStore(await this.#store.read());
    return new Map((data.requests[business] ?? []).map((item) => [item.id, hydrateRequest(item)]));
  }

  /** Mutates one business's equipment requests under the store mutex. */
  async updateBusiness<R>(
    business: string,
    fn: (requests: Map<string, EquipmentRequest>) => Promise<R> | R,
  ): Promise<R> {
    return this.#store.update(async (raw) => {
      const data = normalizeStore(raw);
      const requests = new Map((data.requests[business] ?? []).map((item) => [item.id, hydrateRequest(item)]));
      const result = await fn(requests);
      data.requests[business] = [...requests.values()];
      raw.requests = data.requests;
      raw.operations = data.operations;
      raw.meta = data.meta;
      return result;
    });
  }

  /** Reads lifecycle metadata (`lastSeq`, `readOnly`) for a business. */
  async getMeta(business: string): Promise<BusinessLifecycleMeta> {
    const data = normalizeStore(await this.#store.read());
    return data.meta?.[business] ?? { lastSeq: 0, readOnly: false };
  }

  /** Updates lifecycle metadata (`lastSeq`, `readOnly`) for a business. */
  async patchMeta(business: string, patch: Partial<BusinessLifecycleMeta>): Promise<BusinessLifecycleMeta> {
    return this.#store.update((raw) => {
      const data = normalizeStore(raw);
      const meta = data.meta ?? {};
      const next: BusinessLifecycleMeta = { ...(meta[business] ?? { lastSeq: 0, readOnly: false }), ...patch };
      meta[business] = next;
      data.meta = meta;
      raw.requests = data.requests;
      raw.operations = data.operations;
      raw.meta = data.meta;
      return next;
    });
  }

  /** Returns whether the module is currently in a read-only retention window for `business`. */
  async isReadOnly(business: string): Promise<boolean> {
    return (await this.getMeta(business)).readOnly;
  }

  /** Looks up a previously saved idempotent RPC answer. */
  async savedOperation(call: OperationCall): Promise<Record<string, unknown> | null> {
    const key = operationKey(call);
    if (!key) return null;
    const data = normalizeStore(await this.#store.read());
    return data.operations[key] ?? null;
  }

  /** Persists an idempotent RPC answer under the store mutex. */
  async saveOperation(call: OperationCall, answer: Record<string, unknown>): Promise<void> {
    const key = operationKey(call);
    if (!key) return;
    await this.#store.update((raw) => {
      const data = normalizeStore(raw);
      data.operations[key] = answer;
      raw.requests = data.requests;
      raw.operations = data.operations;
      raw.meta = data.meta;
    });
  }

  /** Removes all equipment requests, operation keys, and meta for a purged business. */
  async deleteBusiness(business: string): Promise<void> {
    await this.#store.update((raw) => {
      const data = normalizeStore(raw);
      delete data.requests[business];
      if (data.meta) delete data.meta[business];
      for (const key of Object.keys(data.operations)) {
        if (key.startsWith(`${business}\u0000`)) delete data.operations[key];
      }
      raw.requests = data.requests;
      raw.operations = data.operations;
      raw.meta = data.meta;
    });
  }

  /** Finds a matching request record across allowed businesses for `/records/[recordRef]`. */
  async findRecord(
    recordRef: string,
    allowedBusinesses: string[],
    preferredBusiness?: string,
  ): Promise<{ business: string; item: EquipmentRequest } | null> {
    const data = normalizeStore(await this.#store.read());
    const cleanRef = recordRef.replace(/^equipment-/, "");
    const searchOrder = preferredBusiness && allowedBusinesses.includes(preferredBusiness)
      ? [preferredBusiness, ...allowedBusinesses.filter((b) => b !== preferredBusiness)]
      : allowedBusinesses;

    const matchItem = (list: EquipmentRequest[] | undefined) =>
      list?.find((c) => `equipment-${c.id}` === recordRef || c.id === recordRef || c.key === recordRef || c.id === cleanRef || c.key === cleanRef);

    for (const biz of searchOrder) {
      const found = matchItem(data.requests[biz]);
      if (found) return { business: biz, item: hydrateRequest(found) };
    }
    return null;
  }

  /** Picks the first business containing requests, falling back to the first allowed business. */
  async pickDefaultBusiness(businesses: SignedIn["check"]["businesses"]): Promise<string> {
    const data = normalizeStore(await this.#store.read().catch(() => ({ requests: {}, operations: {} })));
    const withRequests = businesses.find((b) => (data.requests[b.business] ?? []).length > 0);
    return withRequests?.business ?? businesses[0]?.business ?? "";
  }
}
