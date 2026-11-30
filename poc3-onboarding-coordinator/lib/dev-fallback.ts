import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendActivity } from "../../shared/store.ts";
import type { OnboardingCase, OnboardingStore } from "./store.ts";

/**
 * Development-only adapter that bridges local POC 3 & POC 4 stores when running
 * offline without `steward listen` forwarding live RPCs/events. Disabled when
 * `ENABLE_LOCAL_FALLBACK=false` or during isolated automated tests.
 */
export function localFallbackEnabled(): boolean {
  return (
    process.env.ENABLE_LOCAL_FALLBACK !== "false" &&
    process.env.NODE_ENV !== "test" &&
    !process.env.NODE_TEST_CONTEXT
  );
}

function defaultEquipmentStorePath(): string {
  return join(process.cwd(), "..", "poc4-equipment-provisioning", ".poc-data", "equipment-requests.json");
}

const STATE_MESSAGES: Record<string, { label: string; tone: "info" | "warning" | "success" }> = {
  ready: { label: "Equipment delivery completed and verified by IT", tone: "success" },
  task_proposed: { label: "IT delivery tasks in progress", tone: "info" },
  blocked: { label: "IT marked equipment work as blocked", tone: "warning" },
};

/** Reconciles onboarding case states with local POC 4 store in offline dev mode. */
export async function reconcileLocalEquipmentStates(
  store: OnboardingStore,
  business: string,
  eqPath = defaultEquipmentStorePath(),
): Promise<Map<string, OnboardingCase>> {
  const cases = await store.casesFor(business);
  if (!localFallbackEnabled()) return cases;

  try {
    const raw = await readFile(eqPath, "utf8").catch(() => null);
    if (!raw) return cases;
    const eqData = JSON.parse(raw) as { requests?: Record<string, Array<{ id: string; state: string }>> };
    const eqMap = new Map((eqData.requests?.[business] ?? []).map((r) => [r.id, r]));

    let updated = false;
    for (const item of cases.values()) {
      if (!item.request) continue;
      const eq = eqMap.get(item.request);
      if (!eq?.state || eq.state === item.state) continue;
      item.state = eq.state;
      updated = true;
      const msg = STATE_MESSAGES[eq.state];
      if (msg) appendActivity(item, msg.label, msg.tone);
    }

    if (updated) {
      await store.saveCases(business, cases);
    }
  } catch {
    // Ignore local dev file errors when POC 4 hasn't been initialized yet.
  }
  return cases;
}

/** Creates an offline fallback equipment entry in POC 4's local store if RPC failed. */
export async function openOfflineEquipmentRequest(
  business: string,
  caseItem: OnboardingCase,
  hireName: string,
  eqPath = defaultEquipmentStorePath(),
): Promise<{ request: string; key: string; state: string } | null> {
  if (!localFallbackEnabled()) return null;
  const raw = await readFile(eqPath, "utf8").catch(() => null);
  if (!raw) return null;

  const eqData = JSON.parse(raw) as { requests?: Record<string, Array<Record<string, unknown>>>; operations?: Record<string, unknown> };
  eqData.requests = eqData.requests || {};
  eqData.requests[business] = eqData.requests[business] || [];

  const reqId = `eqr_${randomBytes(16).toString("hex")}`;
  const reqKey = `EQR-${eqData.requests[business].length + 1}`;
  eqData.requests[business].unshift({
    id: reqId,
    key: reqKey,
    onboarding: caseItem.id,
    contact: caseItem.contact,
    package: caseItem.package,
    neededOn: caseItem.neededOn,
    state: "requested",
    updatedAt: new Date().toISOString(),
    activity: [{ at: new Date().toISOString(), label: `Equipment request received for ${hireName}`, tone: "info" }],
    planSteps: [],
  });
  await writeFile(eqPath, JSON.stringify(eqData, null, 2), "utf8");
  return { request: reqId, key: reqKey, state: "requested" };
}
