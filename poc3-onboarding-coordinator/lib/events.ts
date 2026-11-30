import type { Envelope } from "@pente-ai-inc/module-sdk";
import { appendActivity } from "../../shared/store.ts";
import type { OnboardingCase } from "./store.ts";
import { handleAskAnswered, handleAskWithdrawn } from "./workflows/asks.ts";
import {
  EQUIPMENT_CANCEL_OPERATION,
  EQUIPMENT_EVENT,
  answerStatusRequest,
  handleBoardMention,
  handleEmailCaptured,
  handleEquipmentStateChange,
  startOnboarding,
  type OnboardingContext,
} from "./workflows/onboarding.ts";

async function purgeMatchingCases(
  ctx: OnboardingContext,
  event: Envelope,
  predicate: (item: OnboardingCase) => boolean,
  cancelReason: "contact_removed" | "email_deleted" | "offer_withdrawn" | "other" = "other",
): Promise<void> {
  const keysToRevoke: string[] = [];
  const asksToWithdraw: string[] = [];
  const requestsToCancel: Array<{ id: string; request: string }> = [];

  const deleted = await ctx.store.updateBusiness(event.business, (cases) => {
    let count = 0;
    for (const [id, item] of cases) {
      if (predicate(item)) {
        if (item.guestKeyId) keysToRevoke.push(item.guestKeyId);
        if (item.askId && item.askStatus === "open") asksToWithdraw.push(item.askId);
        if (!item.isDemo && item.request && item.state !== "cancelled") {
          requestsToCancel.push({ id: item.id, request: item.request });
        }
        cases.delete(id);
        count += 1;
      }
    }
    return count;
  });
  await Promise.allSettled([
    ...keysToRevoke.map((k) => ctx.core.revokeGuestKey(event.business, k)),
    ...asksToWithdraw.map((a) => ctx.core.withdrawAsk(event.business, a)),
    ...requestsToCancel.map((r) =>
      ctx.core.callModule(event.business, {
        operation: EQUIPMENT_CANCEL_OPERATION,
        input: { request: r.request, reason: cancelReason },
        idempotency_key: `cancel:${r.id}:${event.id}`.slice(0, 100),
      }),
    ),
  ]);
  await ctx.core.deletionReceipt(event.business, event.id, { deleted }).catch(() => undefined);
}

/**
 * Builds the declarative Steward webhook dispatcher for Onboarding Coordinator.
 */
export function buildEventDispatcher(ctx: OnboardingContext): (event: Envelope) => Promise<void> {
  const handlers: Record<string, (event: Envelope) => Promise<void>> = {
    "board.mention": (event) => handleBoardMention(ctx, event),
    "email.captured": (event) => handleEmailCaptured(ctx, event),
    "instruction.given": async (event) => {
      const assignment = typeof event.data?.assignment === "string" ? event.data.assignment : null;
      const job = typeof event.data?.job === "string" ? event.data.job : null;
      if (!assignment) return;
      if (job === "onboard_hire" || job === "role_transfer" || job === "offboard_exit") {
        await startOnboarding(ctx, event.business, assignment);
        if (job === "role_transfer" || job === "offboard_exit") {
          await ctx.store.updateBusiness(event.business, (cases) => {
            const matched = [...cases.values()].find((c) => c.assignment === assignment);
            if (matched) matched.jobKind = job;
          });
        }
      } else if (job === "onboarding_status") {
        await answerStatusRequest(ctx, event.business, assignment);
      }
    },
    [EQUIPMENT_EVENT]: (event) => handleEquipmentStateChange(ctx, event),
    "assignment.ended": async (event) => {
      const assignment = typeof event.data?.assignment === "string" ? event.data.assignment : null;
      if (!assignment) {
        await ctx.core.deletionReceipt(event.business, event.id, { deleted: 0 }).catch(() => undefined);
        return;
      }
      await purgeMatchingCases(ctx, event, (item) => item.assignment === assignment);
    },
    "records.erased": async (event) => {
      const recordIds = new Set(
        Array.isArray(event.data?.records)
          ? event.data.records.map((r) => (typeof r === "object" && r !== null && typeof (r as { id?: unknown }).id === "string" ? (r as { id: string }).id : ""))
          : [],
      );
      await purgeMatchingCases(ctx, event, (item) => recordIds.has(item.contact));
    },
    "contact.changed": async (event) => {
      const contact = typeof event.data?.contact === "string" ? event.data.contact : null;
      const change = typeof event.data?.change === "string" ? event.data.change : null;
      if (contact && (change === "archived" || change === "merged")) {
        await purgeMatchingCases(ctx, event, (item) => item.contact === contact, "contact_removed");
      }
    },
    "email.deleted": async (event) => {
      const email = typeof event.data?.email === "string" ? event.data.email : null;
      if (email) {
        await purgeMatchingCases(ctx, event, (item) => item.sourceEmail === email, "email_deleted");
      }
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
      // Directory roles are evaluated live via currentRoles() on each request.
    },
    "guest.accepted": async (event) => {
      const key = typeof event.data?.key === "string" ? event.data.key : null;
      if (!key) return;
      await ctx.store.updateBusiness(event.business, (cases) => {
        const item = [...cases.values()].find((c) => c.guestKeyId === key);
        if (!item) return;
        item.guestStatus = "accepted";
        item.guestAcceptedAt = event.at;
        appendActivity(item, "Pre-Day-1 new hire accepted their guest portal invitation", "success");
      });
    },
    "guest.ended": async (event) => {
      const key = typeof event.data?.key === "string" ? event.data.key : null;
      if (!key) return;
      await ctx.store.updateBusiness(event.business, (cases) => {
        const item = [...cases.values()].find((c) => c.guestKeyId === key);
        if (!item) return;
        item.guestStatus = "ended";
        delete item.guestKeyId;
        appendActivity(item, "Pre-Day-1 guest portal session ended", "info");
      });
    },
    "project.changed": async (event) => {
      const projectId = typeof event.data?.project === "string" ? event.data.project : null;
      if (!projectId) return;
      const updatedProject = await ctx.core.project(event.business, projectId).catch(() => null);
      if (!updatedProject) return;
      await ctx.store.updateBusiness(event.business, (cases) => {
        for (const item of cases.values()) {
          if (item.projectId === projectId) {
            item.projectTitle = updatedProject.name;
            item.projectKey = updatedProject.key_prefix || updatedProject.id;
            appendActivity(item, `Linked project ${updatedProject.key_prefix || updatedProject.name} updated in Steward`);
          }
        }
      });
    },
    "client_share.changed": async () => {
      // Refreshes external share cache in module event listener.
    },
    "outside.answered": async (event) => {
      const sendId = typeof event.data?.send === "string" ? event.data.send : null;
      const status = typeof event.data?.status === "string" ? event.data.status : "answered";
      if (!sendId) return;
      await ctx.store.updateBusiness(event.business, (cases) => {
        const item = [...cases.values()].find((c) => c.outsideSendId === sendId);
        if (!item) return;
        item.outsideStatus = status;
        appendActivity(item, `External relay ${sendId} completed (${status})`, status === "answered" ? "success" : "warning");
      });
    },
    "ask.answered": (event) => handleAskAnswered(ctx, event),
    "ask.withdrawn": (event) => handleAskWithdrawn(ctx, event),
    "mailbox.disconnected": async (event) => {
      await ctx.store.updateBusiness(event.business, (cases) => {
        for (const item of cases.values()) {
          if (item.sourceEmail && !item.completed) {
            appendActivity(item, "Onboarding intake mailbox disconnected in Steward", "warning");
          }
        }
      });
      await ctx.core
        .audit(event.business, {
          action: "mailbox_disconnected",
          record_type: "mailbox",
          record_id: event.id,
        })
        .catch(() => undefined);
    },
    "business.purged": async (event) => {
      const deleted = await ctx.store.deleteBusiness(event.business);
      await ctx.core.deletionReceipt(event.business, event.id, { deleted }).catch(() => undefined);
    },
    "module.disabled": async (event) => {
      await ctx.store.patchMeta(event.business, { readOnly: false });
      if (event.data?.mode !== "delete") return;
      const deleted = await ctx.store.deleteBusiness(event.business);
      await ctx.core.deletionReceipt(event.business, event.id, { deleted }).catch(() => undefined);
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
