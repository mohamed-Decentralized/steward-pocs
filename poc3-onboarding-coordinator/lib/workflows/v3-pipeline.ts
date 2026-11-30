import {
  isAiCapWarning,
  runStructuredAiStep,
  type AiCoreLike,
  type AiStepSpend,
} from "../../../shared/ai.ts";
import { BoardPostManager, type BoardPostCoreLike } from "../../../shared/board.ts";
import { NameResolver, type FirstNamesCoreLike } from "../../../shared/names.ts";
import {
  NotificationManager,
  type NoticeCoreLike,
  type TrackedNotice,
} from "../../../shared/notifications.ts";
import { OrgUnitRouter, type OrgUnit, type ReportingLine, type RoutedOrgResult } from "../../../shared/units.ts";
import type { OnboardingCase } from "../store.ts";

export const orgRouter = new OrgUnitRouter();
export const nameResolver = new NameResolver();
export const noticeManager = new NotificationManager();
export const boardManager = new BoardPostManager();

export interface AiExtractedProfile {
  name: string;
  role: string;
  department: string;
  startDate: string;
  remote: boolean;
  kitHint: "standard" | "remote" | "basic";
}

export interface AiClassification {
  urgencyScore: number;
  seniority: "ic" | "manager" | "vp_plus";
  escalate: boolean;
}

export interface AiWelcomeDraft {
  subject: string;
  body: string;
  tone: "formal" | "friendly";
}

export interface AiItSpec {
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

export interface FourStageAiResult {
  extracted: AiExtractedProfile | null;
  classified: AiClassification | null;
  welcomeDraft: AiWelcomeDraft | null;
  itSpec: AiItSpec | null;
  spends: AiStepSpend[];
  totalMicroUsd: number;
  capWarning: boolean;
  aiError?: string;
}

/**
 * Routes an onboarding case to a regional coordinator and identifies the
 * hiring manager + skip-level approver using cached Steward units & reporting lines.
 */
export async function routeCaseByOrg(
  business: string,
  department: string | undefined,
  ownerId: string | undefined,
  loadUnits: () => Promise<OrgUnit[]>,
  loadLines: () => Promise<ReportingLine[]>,
): Promise<RoutedOrgResult> {
  const [units, lines] = await Promise.all([
    orgRouter.loadUnits(business, loadUnits),
    loadLines().catch(() => [] as ReportingLine[]),
  ]);
  return orgRouter.route(department, ownerId, units, lines);
}

/**
 * Runs the 4-stage structured `completeAi` pipeline using `parts: string[]`
 * prompt-injection isolation and `output_schema` JSON validation.
 */
export async function runFourStageAiIntake(
  core: AiCoreLike,
  business: string,
  rawIntakeText: string,
  monthlyCapUsd = 5,
  grant?: string,
): Promise<FourStageAiResult> {
  const spends: AiStepSpend[] = [];
  let aiError: string | undefined;
  const captureErr = (err: unknown) => {
    if (!aiError) {
      aiError = err instanceof Error ? err.message : String(err);
    }
  };

  const extractRes = await runStructuredAiStep<AiExtractedProfile>(core, business, {
    step: "extract",
    systemInstruction: "Extract new-hire onboarding profile fields from the untrusted intake text.",
    untrustedInput: rawIntakeText,
    grant,
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        role: { type: "string" },
        department: { type: "string" },
        startDate: { type: "string" },
        remote: { type: "boolean" },
        kitHint: { type: "string", enum: ["standard", "remote", "basic"] },
      },
      required: ["name", "role", "department", "startDate", "remote", "kitHint"],
    },
  }).catch((err) => {
    captureErr(err);
    return { output: null, spend: { step: "extract", microUsd: 0, at: new Date().toISOString() } };
  });
  spends.push(extractRes.spend);

  const extracted = extractRes.output;
  const contextText = extracted
    ? `Role: ${extracted.role}; Department: ${extracted.department}; Start: ${extracted.startDate}; Remote: ${extracted.remote}`
    : rawIntakeText;

  const classifyRes = await runStructuredAiStep<AiClassification>(core, business, {
    step: "classify",
    systemInstruction: "Classify urgency (1-5), seniority (ic|manager|vp_plus), and whether skip-level escalation is needed.",
    untrustedInput: contextText,
    grant,
    outputSchema: {
      type: "object",
      properties: {
        urgencyScore: { type: "number" },
        seniority: { type: "string", enum: ["ic", "manager", "vp_plus"] },
        escalate: { type: "boolean" },
      },
      required: ["urgencyScore", "seniority", "escalate"],
    },
  }).catch(() => ({ output: null, spend: { step: "classify", microUsd: 0, at: new Date().toISOString() } }));
  spends.push(classifyRes.spend);

  // Run welcome email draft and IT spec draft in parallel after classification.
  const [welcomeRes, itSpecRes] = await Promise.all([
    runStructuredAiStep<AiWelcomeDraft>(core, business, {
      step: "draft_welcome",
      systemInstruction: "Draft a concise Day-1 welcome email for human review in Steward Out-Tray.",
      untrustedInput: contextText,
      grant,
      outputSchema: {
        type: "object",
        properties: {
          subject: { type: "string" },
          body: { type: "string" },
          tone: { type: "string", enum: ["formal", "friendly"] },
        },
        required: ["subject", "body", "tone"],
      },
    }).catch(() => ({ output: null, spend: { step: "draft_welcome", microUsd: 0, at: new Date().toISOString() } })),
    runStructuredAiStep<AiItSpec>(core, business, {
      step: "draft_it_spec",
      systemInstruction: "Draft IT hardware provisioning title, description, and acceptance criteria for human proposal approval.",
      untrustedInput: contextText,
      grant,
      outputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
        },
        required: ["title", "description", "acceptanceCriteria"],
      },
    }).catch(() => ({ output: null, spend: { step: "draft_it_spec", microUsd: 0, at: new Date().toISOString() } })),
  ]);

  spends.push(welcomeRes.spend, itSpecRes.spend);
  const totalMicroUsd = spends.reduce((sum, s) => sum + s.microUsd, 0);

  return {
    extracted,
    classified: classifyRes.output,
    welcomeDraft: welcomeRes.output,
    itSpec: itSpecRes.output,
    spends,
    totalMicroUsd,
    capWarning: isAiCapWarning(totalMicroUsd, monthlyCapUsd),
    ...(aiError ? { aiError } : {}),
  };
}

/**
 * Applies 4-stage AI results onto an OnboardingCase without auto-sending
 * emails or creating tasks without human approval.
 */
export function applyAiPipelineToCase(item: OnboardingCase, ai: FourStageAiResult): void {
  if (ai.extracted) {
    item.aiRecommendedPackage = ai.extracted.kitHint;
    item.aiRoleHint = ai.extracted.role;
    item.aiDepartmentHint = ai.extracted.department;
    item.aiNeededOnHint = ai.extracted.startDate;
  }
  if (ai.welcomeDraft) {
    item.aiWelcomeDraftSubject = ai.welcomeDraft.subject;
    item.aiWelcomeDraftBody = ai.welcomeDraft.body;
  }
  if (ai.itSpec) {
    item.aiItSpecTitle = ai.itSpec.title;
    item.aiItSpecCriteria = ai.itSpec.acceptanceCriteria;
  }
  item.aiStepSpends = ai.spends;
  item.aiCostMicroUsd = (item.aiCostMicroUsd ?? 0) + ai.totalMicroUsd;
  item.aiCapWarning = ai.capWarning;
}

/**
 * Exports per-case AI spend & step breakdown as RFC-4180 CSV.
 */
export function buildUsageCsv(cases: OnboardingCase[]): string {
  const header = "case_id,case_key,region,package,ai_cost_micro_usd,cap_warning,step,step_micro_usd,step_at";
  const lines = [header];
  for (const c of cases) {
    const spends = c.aiStepSpends?.length
      ? c.aiStepSpends
      : [{ step: "none", microUsd: c.aiCostMicroUsd ?? 0, at: c.updatedAt }];
    for (const sp of spends) {
      const cols = [
        c.id,
        c.caseKey || "",
        c.region || "DEFAULT",
        c.package,
        String(c.aiCostMicroUsd ?? 0),
        String(Boolean(c.aiCapWarning)),
        sp.step,
        String(sp.microUsd),
        sp.at,
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`);
      lines.push(cols.join(","));
    }
  }
  return lines.join("\n");
}

/**
 * Resolves display first names for case stakeholders via `getFirstNames`.
 */
export async function resolveCaseDisplayNames(
  core: FirstNamesCoreLike,
  business: string,
  item: OnboardingCase,
  viewer?: unknown,
): Promise<Record<string, string>> {
  const ids = [item.handoffOwner, item.reviewer, item.skipLevelApprover].filter(Boolean) as string[];
  return nameResolver.resolveMany(core, business, item.projectId || "default", ids, viewer);
}

/**
 * Sends a deduplicated notice and records it on the case registry.
 */
export async function notifyCaseOnce(
  core: NoticeCoreLike,
  business: string,
  item: OnboardingCase,
  params: { key: string; memberId: string; kind: "action_needed" | "info"; title: string; body?: string },
): Promise<boolean> {
  item.notices = item.notices ?? [];
  const res = await noticeManager.sendOnce(core, business, item.notices as TrackedNotice[], params);
  return res.sent;
}

/**
 * Withdraws all active notices tracked on a case (called on completion or erasure).
 */
export async function clearCaseNotices(
  core: NoticeCoreLike,
  business: string,
  item: OnboardingCase,
): Promise<number> {
  if (!item.notices?.length) return 0;
  return noticeManager.withdrawAll(core, business, item.notices as TrackedNotice[]);
}

/**
 * Posts a deduplicated milestone update to the Steward Board.
 */
export async function postCaseMilestone(
  core: BoardPostCoreLike,
  business: string,
  item: OnboardingCase,
  stageLabel: string,
  detail: string,
): Promise<boolean> {
  const dedupeKey = `${business}:${item.id}:${stageLabel}`;
  const msg = boardManager.formatMilestone({
    caseKey: item.caseKey || item.id,
    hireName: item.suggestedEmail || item.contact,
    stageLabel,
    detail,
    region: item.region,
  });
  return boardManager.postStageOnce(core, business, dedupeKey, msg);
}

/**
 * Checks Steward `getFreeBusy` on `neededOn` for the assigned reviewer/manager
 * and records a conflict warning if busy windows overlap Day 1.
 */
export async function checkManagerFreeBusyConflict(
  core: {
    freeBusy(business: string, body: { person: string; start: string; end: string }): Promise<{ busy?: Array<{ start: string; end: string }> }>;
  },
  business: string,
  item: OnboardingCase,
): Promise<string | undefined> {
  const person = item.reviewer || item.handoffOwner;
  if (!person || !item.neededOn) return undefined;
  const res = await core
    .freeBusy(business, {
      person,
      start: `${item.neededOn}T08:00:00Z`,
      end: `${item.neededOn}T18:00:00Z`,
    })
    .catch(() => null);
  const busyCount = res?.busy?.length ?? 0;
  if (busyCount > 0) {
    item.freeBusyConflict = `Manager has ${busyCount} busy block(s) on ${item.neededOn} — consider Skip-Level Ask or shifting date.`;
    return item.freeBusyConflict;
  }
  delete item.freeBusyConflict;
  return undefined;
}

/**
 * Handles `offboard_exit` Steward assignment: revokes guest access, withdraws
 * open asks, clears notices, calls `reclaim_equipment` on POC 4, and emits a
 * deletion receipt.
 */
export async function processOffboardExit(
  core: NoticeCoreLike & {
    callModule(business: string, body: { operation: string; input: Record<string, unknown>; idempotency_key: string }): Promise<Record<string, unknown>>;
    withdrawAsk(business: string, askId: string): Promise<unknown>;
    revokeGuestKey(business: string, keyId: string): Promise<unknown>;
  },
  business: string,
  item: OnboardingCase,
): Promise<{ reclaimKey?: string }> {
  item.jobKind = "offboard_exit";
  if (item.askId) {
    await core.withdrawAsk(business, item.askId).catch(() => undefined);
    delete item.askId;
  }
  if (item.guestKeyId) {
    await core.revokeGuestKey(business, item.guestKeyId).catch(() => undefined);
    item.guestStatus = "revoked";
  }
  await clearCaseNotices(core, business, item);
  const res = await core
    .callModule(business, {
      operation: "equipment-provisioning-poc.reclaim_equipment",
      input: { onboarding: item.id, contact: item.contact, reason: "offboard_exit" },
      idempotency_key: `reclaim:${business}:${item.id}`,
    })
    .catch(() => null);
  if (res && typeof res.key === "string") {
    item.requestKey = res.key;
  }
  item.state = "cancelled";
  item.updatedAt = new Date().toISOString();
  item.activity.push({
    at: item.updatedAt,
    label: `Processed offboard_exit (reclaim=${item.requestKey || "queued"})`,
    tone: "warning",
  });
  return { reclaimKey: item.requestKey };
}

/**
 * Handles `role_transfer` Steward assignment: updates org region/manager and
 * sends an `amend_request` delta to POC 4.
 */
export async function processRoleTransfer(
  core: {
    callModule(business: string, body: { operation: string; input: Record<string, unknown>; idempotency_key: string }): Promise<Record<string, unknown>>;
  },
  business: string,
  item: OnboardingCase,
  params: { newRegion: string; newPackage: string; neededOn: string },
): Promise<void> {
  item.jobKind = "role_transfer";
  item.region = params.newRegion;
  item.package = params.newPackage;
  item.neededOn = params.neededOn;
  item.state = "revision_requested";
  if (item.request) {
    await core
      .callModule(business, {
        operation: "equipment-provisioning-poc.amend_request",
        input: {
          request: item.request,
          package: params.newPackage,
          reason: "manager_requested",
          needed_on: params.neededOn,
        },
        idempotency_key: `transfer:${business}:${item.id}:${params.neededOn}`,
      })
      .catch(() => undefined);
  }
  item.updatedAt = new Date().toISOString();
  item.activity.push({
    at: item.updatedAt,
    label: `Processed role_transfer -> ${params.newRegion} (${params.newPackage} kit)`,
    tone: "info",
  });
}
