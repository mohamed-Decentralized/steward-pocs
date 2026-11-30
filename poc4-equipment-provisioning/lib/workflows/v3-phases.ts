import { BoardPostManager, type BoardPostCoreLike } from "../../../shared/board.ts";
import {
  NotificationManager,
  type NoticeCoreLike,
  type TrackedNotice,
} from "../../../shared/notifications.ts";
import type { EquipmentRequest } from "../store.ts";

export type ProvisioningPhase = "order" | "configure" | "ship" | "handover";
export const PHASE_ORDER: ProvisioningPhase[] = ["order", "configure", "ship", "handover"];

const noticeManager = new NotificationManager();
const boardManager = new BoardPostManager();

/**
 * Computes sequential phase gating (`order -> configure -> ship -> handover`)
 * around Steward's atomic `createProposalPlan` tasks.
 */
export function computePhaseProgress(item: EquipmentRequest): {
  currentPhase: ProvisioningPhase;
  unlockedPhases: ProvisioningPhase[];
  completedPhases: ProvisioningPhase[];
  percent: number;
} {
  const completed = (item.completedPhases ?? []).filter((p): p is ProvisioningPhase =>
    PHASE_ORDER.includes(p as ProvisioningPhase),
  );
  const completedSet = new Set(completed);
  const unlocked: ProvisioningPhase[] = [];
  let current: ProvisioningPhase = "handover";

  for (const phase of PHASE_ORDER) {
    unlocked.push(phase);
    if (!completedSet.has(phase)) {
      current = phase;
      break;
    }
  }

  return {
    currentPhase: current,
    unlockedPhases: unlocked,
    completedPhases: completed,
    percent: Math.round((completedSet.size / PHASE_ORDER.length) * 100),
  };
}

/**
 * Marks a provisioning phase completed only if all preceding phases are done.
 */
export function completeProvisioningPhase(
  item: EquipmentRequest,
  phase: ProvisioningPhase,
): { ok: boolean; error?: string } {
  const progress = computePhaseProgress(item);
  if (!progress.unlockedPhases.includes(phase)) {
    return {
      ok: false,
      error: `Cannot complete '${phase}' before '${progress.currentPhase}' finishes.`,
    };
  }
  const set = new Set(item.completedPhases ?? []);
  set.add(phase);
  item.completedPhases = PHASE_ORDER.filter((p) => set.has(p));
  item.currentPhase = computePhaseProgress(item).currentPhase;
  return { ok: true };
}

/**
 * Reassigns an open Steward task to another technician, withdraws prior alerts,
 * and sends a deduplicated `action_needed` notice to the new technician.
 */
export async function reassignEquipmentTask(
  core: NoticeCoreLike & {
    updateTaskStatus(business: string, taskId: string, body: { status?: string; assignee?: string }): Promise<unknown>;
  },
  business: string,
  item: EquipmentRequest,
  newAssigneeId: string,
): Promise<{ ok: boolean }> {
  if (!item.task) return { ok: false };
  await core.updateTaskStatus(business, item.task, { assignee: newAssigneeId });
  item.assignee = newAssigneeId;
  item.notices = item.notices ?? [];
  await noticeManager.withdrawAll(core, business, item.notices as TrackedNotice[]);
  await noticeManager.sendOnce(core, business, item.notices as TrackedNotice[], {
    key: `reassign:${item.id}:${newAssigneeId}`,
    memberId: newAssigneeId,
    kind: "action_needed",
    title: `${item.key}: Equipment task reassigned to you`,
    body: `Package ${item.package} needed on ${item.neededOn}.`,
  });
  return { ok: true };
}

/**
 * Auto-escalates Phase 1 (`order`) requests open >24h to the IT Lead with a
 * deduplicated notice and Steward Board post.
 */
export async function checkAndEscalatePhase1Sla(
  core: NoticeCoreLike & BoardPostCoreLike,
  business: string,
  item: EquipmentRequest,
  itLeadId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const progress = computePhaseProgress(item);
  if (progress.currentPhase !== "order" || item.state === "ready" || item.state === "cancelled") {
    return false;
  }
  const ageMs = nowMs - new Date(item.updatedAt).getTime();
  if (ageMs < 24 * 60 * 60 * 1000) {
    return false;
  }
  item.notices = item.notices ?? [];
  const res = await noticeManager.sendOnce(core, business, item.notices as TrackedNotice[], {
    key: `sla24h:${item.id}`,
    memberId: itLeadId,
    kind: "action_needed",
    title: `${item.key}: Order phase >24h SLA breach`,
    body: `Equipment request ${item.key} is still in Order phase after 24h.`,
  });
  if (res.sent) {
    item.phase1EscalatedAt = new Date(nowMs).toISOString();
    await boardManager.postStageOnce(core, business, `${business}:${item.id}:sla24h`, {
      title: `${item.key}: Phase 1 SLA Escalation`,
      body: `Order phase exceeded 24h; escalated to IT Lead.`,
    });
  }
  return res.sent;
}

/**
 * Converts untrusted `outside.answered` reply text into a human-approved
 * Steward `createProposal` citing `outside_send` (never auto-mutating tasks).
 */
export async function proposeFromOutsideReply(
  core: {
    createProposal(
      business: string,
      body: {
        kind: "task.create";
        title: string;
        description: string;
        assignee: string;
        outside_send: string;
        outside_message?: number;
      },
    ): Promise<{ id: string }>;
  },
  business: string,
  item: EquipmentRequest,
  params: {
    assignee: string;
    outsideSendId: string;
    outsideMessageN?: number;
    replyParts: string[];
  },
): Promise<{ proposalId: string }> {
  const summary = params.replyParts.filter(Boolean).join(" · ").slice(0, 240);
  const res = await core.createProposal(business, {
    kind: "task.create",
    title: `${item.key}: Review vendor update & advance delivery`,
    description: `External relay reply (untrusted until approved): ${summary}`,
    assignee: params.assignee,
    outside_send: params.outsideSendId,
    ...(typeof params.outsideMessageN === "number" ? { outside_message: params.outsideMessageN } : {}),
  });
  item.outsideProposalId = res.id;
  return { proposalId: res.id };
}

/**
 * Circuit breaker: returns true when the business's external feed is marked `failed`.
 */
export function isFeedDispatchPaused(feedState?: string): boolean {
  return feedState === "failed";
}
