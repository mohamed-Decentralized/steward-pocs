import type { Envelope } from "@pente-ai-inc/module-sdk";
import { appendActivity } from "../../shared/store.ts";
import {
  handleBoardMention,
  notifyOwners,
  postStatus,
  refreshStateFromSteps,
  type ProvisioningContext,
} from "./workflows/provisioning.ts";

/**
 * Builds the declarative Steward webhook dispatcher for Equipment Provisioning.
 */
export function buildEventDispatcher(ctx: ProvisioningContext): (event: Envelope) => Promise<void> {
  const handlers: Record<string, (event: Envelope) => Promise<void>> = {
    "board.mention": (event) => handleBoardMention(ctx, event),
    "instruction.given": async (event) => {
      const assignmentId = typeof event.data?.assignment === "string" ? event.data.assignment : "";
      const job = typeof event.data?.job === "string" ? event.data.job : "";
      if (!assignmentId || (job !== "audit_custody" && job !== "incident_replace")) return;
      const assignment = await ctx.core.assignment(event.business, assignmentId).catch(() => null);
      const contact =
        (assignment as { items?: Array<{ id?: string }>; contact?: string } | null)?.items?.[0]?.id ||
        (assignment as { contact?: string } | null)?.contact ||
        "cnt_unknown";
      const created = await ctx.store.updateBusiness(event.business, (store) => {
        const id = `req_${job}_${assignmentId}`;
        const existing = store.get(id);
        if (existing) return existing;
        const req = {
          id,
          key: `EQR-${store.size + 1}`,
          jobKind: job as "audit_custody" | "incident_replace",
          onboarding: assignmentId,
          contact,
          package: job === "incident_replace" ? "remote" : "basic",
          neededOn: new Date().toISOString().slice(0, 10),
          state: "requested",
          updatedAt: new Date().toISOString(),
          activity: [
            {
              at: new Date().toISOString(),
              label: job === "audit_custody" ? "Custody audit assignment received" : "Urgent hardware replacement assignment received",
              tone: "warning" as const,
            },
          ],
          planSteps: [],
        };
        store.set(id, req);
        return req;
      });
      if (job === "incident_replace") {
        await notifyOwners(
          ctx,
          event.business,
          created,
          `Urgent replacement (${created.key})`,
          `Broken/lost hardware replacement requested via Steward assignment.`,
          "action_needed",
        );
      }
      await postStatus(ctx, event.business, created).catch(() => undefined);
    },
    "notice.done": async (event) => {
      const key = typeof event.data?.key === "string" ? event.data.key : "";
      if (!key) return;
      await ctx.store.updateBusiness(event.business, (requests) => {
        const item = [...requests.values()].find((candidate) => key.startsWith(`equipment:${candidate.id}:`));
        if (item) {
          appendActivity(item, "A Steward owner marked the equipment notice done", "success");
        }
      });
    },
    "proposal.decided": async (event) => {
      const proposalId = typeof event.data?.proposal === "string" ? event.data.proposal : null;
      if (!proposalId) return;
      const proposal = await ctx.core.proposal(event.business, proposalId);
      const updated = await ctx.store.updateBusiness(event.business, (store) => {
        const item = [...store.values()].find((request) => request.proposal === proposalId);
        if (!item) return null;
        if (proposal.status === "accepted" && proposal.result?.type === "task") {
          item.task = proposal.result.id;
          item.state = "task_proposed";
          for (const step of item.planSteps ?? []) {
            if (step.proposal === proposalId || !step.task) {
              step.task = proposal.result.id;
              step.status = "open";
            }
          }
          appendActivity(item, "Human approval created the Steward task");
        } else {
          delete item.proposal;
          item.planSteps = [];
          item.state = "requested";
          appendActivity(item, "Task proposal was declined; request is ready for a new proposal", "warning");
        }
        return item;
      });
      if (updated) await postStatus(ctx, event.business, updated);
    },
    "proposal_plan.decided": async (event) => {
      const planId = typeof event.data?.plan === "string" ? event.data.plan : null;
      if (!planId) return;
      const plan = await ctx.core.proposalPlan(event.business, planId);
      const updated = await ctx.store.updateBusiness(event.business, (store) => {
        const item = [...store.values()].find((request) => request.plan === planId);
        if (!item) return null;
        const steps = item.planSteps ?? [];
        for (const proposal of plan.proposals) {
          const step = steps.find((candidate) => candidate.proposal === proposal.id);
          if (!step) continue;
          if (proposal.status === "accepted" && proposal.result?.type === "task") {
            step.task = proposal.result.id;
            step.status = "open";
          } else if (proposal.status === "rejected") {
            step.status = "not approved";
          }
        }
        const accepted = steps.filter((step) => step.task);
        const rejected = steps.filter((step) => step.status === "not approved");
        if (accepted.length > 0) {
          item.task = accepted[0]?.task;
          item.state = "task_proposed";
          item.partialApproval = rejected.length > 0;
          if (rejected.length > 0) {
            appendActivity(
              item,
              `Partial plan approval: ${accepted.length} accepted, ${rejected.length} rejected — propose replacement step`,
              "warning",
            );
          }
          appendActivity(item, `${accepted.length} approved IT task${accepted.length === 1 ? "" : "s"} added to the delivery board`);
        } else {
          delete item.plan;
          item.state = "requested";
          appendActivity(item, "The delivery plan was not approved; this request is ready for a revised plan", "warning");
        }
        return item;
      });
      if (updated) await postStatus(ctx, event.business, updated);
    },
    "task.changed": async (event) => {
      const task = typeof event.data?.task === "string" ? event.data.task : null;
      const change = typeof event.data?.change === "string" ? event.data.change : null;
      if (!task || !change) return;

      const updated = await ctx.store.updateBusiness(event.business, (store) => {
        const item = [...store.values()].find(
          (request) => request.task === task || request.planSteps?.some((step) => step.task === task),
        );
        if (!item) return null;
        const step = item.planSteps?.find((candidate) => candidate.task === task);
        if (step) step.status = change === "completed" ? "closed" : change;
        if (change === "closed" || change === "completed") appendActivity(item, "An IT delivery task was completed", "success");
        else if (change === "active") appendActivity(item, "IT started a delivery task");
        else if (change === "waiting") appendActivity(item, "An IT delivery task is waiting", "warning");
        refreshStateFromSteps(item);
        return item;
      });

      if (!updated) return;
      if (updated.state === "ready") {
        await notifyOwners(ctx, event.business, updated, "Equipment is ready", `${updated.key} has completed its IT delivery plan.`, "info");
      }
      await postStatus(ctx, event.business, updated);
    },
    "business.created": async (event) => {
      await ctx.store.patchMeta(event.business, { readOnly: false });
    },
    "module.enabled": async (event) => {
      await ctx.store.patchMeta(event.business, { readOnly: false, readOnlyEndsAt: undefined });
    },
    "module.read_only": async (event) => {
      const endsAt = typeof event.data?.ends_at === "string" ? event.data.ends_at : undefined;
      await ctx.store.patchMeta(event.business, { readOnly: true, readOnlyEndsAt: endsAt });
    },
    "role.changed": async () => {
      // Roles are read live on each request.
    },
    "project.changed": async (event) => {
      const projectId = typeof event.data?.project === "string" ? event.data.project : null;
      if (!projectId) return;
      await ctx.core.project(event.business, projectId).catch(() => null);
    },
    "partner.ended": async () => {
      // Partner session cleanup handled on next auth check / module cache invalidation.
    },
    "records.erased": async (event) => {
      const erasedIds = new Set(
        Array.isArray(event.data?.records)
          ? event.data.records.map((r) => (typeof r === "object" && r !== null && typeof (r as { id?: unknown }).id === "string" ? (r as { id: string }).id : ""))
          : [],
      );
      const deleted = await ctx.store.updateBusiness(event.business, (store) => {
        let count = 0;
        for (const [id, item] of store) {
          if (erasedIds.has(item.contact) || (item.filedRecordId && erasedIds.has(item.filedRecordId))) {
            delete item.filedRecordId;
            delete item.filedSha256;
            delete item.filedAt;
            delete item.filedByName;
            delete item.assetTag;
            delete item.handoverNote;
            store.delete(id);
            count += 1;
          }
        }
        return count;
      });
      await ctx.core.deletionReceipt(event.business, event.id, { deleted }).catch(() => undefined);
    },
    "business.purged": async (event) => {
      await ctx.store.deleteBusiness(event.business);
      await ctx.core.deletionReceipt(event.business, event.id, { deleted: 1 }).catch(() => undefined);
    },
    "module.disabled": async (event) => {
      await ctx.store.patchMeta(event.business, { readOnly: false });
      if (event.data?.mode !== "delete") return;
      await ctx.store.deleteBusiness(event.business);
      await ctx.core.deletionReceipt(event.business, event.id, { deleted: 1 }).catch(() => undefined);
    },
  };

  return async (event: Envelope) => {
    const handler = handlers[event.type];
    if (handler) await handler(event);
    if (typeof event.seq === "number") {
      const meta = await ctx.store.getMeta(event.business);
      if (event.seq > meta.lastSeq) {
        await ctx.store.patchMeta(event.business, { lastSeq: event.seq });
      }
    }
  };
}
