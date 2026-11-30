import { randomBytes } from "node:crypto";
import { CoreClient, SignInRefused, SigningKey, stepReport, type Envelope, type SignedIn } from "@pente-ai-inc/module-sdk";
import { CooldownGate, TtlCache } from "../../../shared/cache.ts";
import { getPackageSpec } from "../../../shared/packages.ts";
import { appendActivity, makeActivity } from "../../../shared/store.ts";
import { openOfflineEquipmentRequest, reconcileLocalEquipmentStates } from "../dev-fallback.ts";
import type { OnboardingCase, OnboardingStore } from "../store.ts";
import { getHireProfile, registerHireProfile } from "../ui.ts";
import { withdrawReadinessAsk } from "./asks.ts";
import { notifyGuestIfReady } from "./guest-portal.ts";

export const MODULE_SLUG = "onboarding-coordinator-poc";
export const EQUIPMENT_OPERATION = "equipment-provisioning-poc.open_request";
export const EQUIPMENT_AMEND_OPERATION = "equipment-provisioning-poc.amend_request";
export const EQUIPMENT_CANCEL_OPERATION = "equipment-provisioning-poc.cancel_request";
export const EQUIPMENT_EVENT = "equipment-provisioning-poc.request.changed";
export const ONBOARDING_ROLE = "onboarding_coordinator";
export const OUTSIDE_RELAY_SERVICE = "courier-hris-relay";

const boardPostCooldown = new CooldownGate();
const postedBoardMilestones = new Set<string>();

function formatOnboardingBoardText(item: OnboardingCase, detail: string): string {
  const caseLabel = item.caseKey || item.id;
  const profile = getHireProfile(item.contact, item.package);
  const pkg = getPackageSpec(item.package).label;
  return `${caseLabel} · ${profile.name} (${pkg}) — ${detail}`;
}

export interface OnboardingContext {
  core: CoreClient;
  store: OnboardingStore;
  signingKey: SigningKey;
  moduleId?: string;
  peopleCache?: TtlCache<Array<{ id: string; name: string }>>;
}

const EQUIPMENT_MILESTONES: Record<string, [string, "info" | "warning" | "success"]> = {
  requested: ["IT received the equipment request", "info"],
  revision_requested: ["HR requested an IT equipment revision", "warning"],
  approval_pending: ["IT proposed hardware tasks; awaiting owner approval in Steward", "info"],
  task_proposed: ["IT approved and preparing the hardware kit", "info"],
  blocked: ["IT marked equipment preparation as blocked", "warning"],
  ready: ["IT hardware is ready — complete Day-1 welcome & sign-off", "success"],
  cancelled: ["Equipment request cancelled cleanly", "warning"],
};

function nextCaseKey(cases: Map<string, OnboardingCase>): string {
  let maxNum = 0;
  for (const item of cases.values()) {
    const m = item.caseKey?.match(/^ONB-(\d+)$/);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `ONB-${Math.max(maxNum, cases.size) + 1}`;
}

interface AiIntakeSuggestion {
  package?: string;
  role?: string;
  department?: string;
  needed_on?: string;
  costMicroUsd?: number;
}

const AI_INTAKE_SCHEMA = {
  type: "object",
  properties: {
    package: { type: "string", enum: ["standard", "remote", "basic"] },
    role: { type: "string" },
    department: { type: "string" },
    needed_on: { type: "string" },
  },
  required: ["package"],
};

async function inferIntakeWithAi(
  ctx: OnboardingContext,
  business: string,
  authToken: string,
  textParts: string[],
): Promise<AiIntakeSuggestion | null> {
  if (textParts.length === 0) return null;
  const res = await ctx.core
    .complete(
      business,
      {
        instructions:
          "Extract recommended IT hardware kit (standard, remote, or basic), role title, department, and YYYY-MM-DD start date from untrusted onboarding notes.",
        parts: textParts,
        output_schema: AI_INTAKE_SCHEMA,
      },
      authToken,
    )
    .catch(() => null);
  if (!res?.value || typeof res.value !== "object") return null;
  const val = res.value as Record<string, unknown>;
  const pkg = typeof val.package === "string" && ["standard", "remote", "basic"].includes(val.package) ? val.package : undefined;
  const role = typeof val.role === "string" && val.role.trim() ? val.role.trim().slice(0, 60) : undefined;
  const department = typeof val.department === "string" && val.department.trim() ? val.department.trim().slice(0, 60) : undefined;
  const needed_on =
    typeof val.needed_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val.needed_on) ? val.needed_on : undefined;
  return { package: pkg, role, department, needed_on, costMicroUsd: res.usage?.cost_micro_usd };
}

function plusDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function todayPlusDays(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Publishes a signed informational status update to the module's Board channel. */
export async function postStatus(
  ctx: OnboardingContext,
  business: string,
  text: string,
  contact: string,
  dedupeKey?: string,
  postType: "update" | "done" = "update",
): Promise<void> {
  if (!ctx.moduleId || boardPostCooldown.isOpen()) return;
  const key = dedupeKey ? `${business}:${dedupeKey}` : null;
  if (key && postedBoardMilestones.has(key)) return;
  await ctx.core
    .boardPostSigned(
      business,
      {
        channel: `module.${MODULE_SLUG}`,
        post_type: postType,
        text,
        sources: [{ type: "contact", id: contact }],
      },
      ctx.signingKey,
      ctx.moduleId,
    )
    .then(() => {
      if (key) postedBoardMilestones.add(key);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("not available") || msg.includes("unavailable") || msg.includes("503")) {
        boardPostCooldown.trip();
      }
      console.warn("[POC3 BoardPost unavailable/skipped]:", msg);
    });
}

/** Reads a Board mention post safely and replies with status-only guidance. */
export async function handleBoardMention(ctx: OnboardingContext, event: Envelope): Promise<void> {
  const channel = typeof event.data?.channel === "string" ? event.data.channel : "";
  const post = typeof event.data?.post === "string" ? event.data.post : "";
  const sender = typeof event.data?.sender === "string" ? event.data.sender : "";
  if (!channel || !post || !sender) return;

  const mentioned = await ctx.core.readMention({ business: event.business, channel, post, sender });
  const matched = await ctx.store.updateBusiness(event.business, (cases) => {
    const item = [...cases.values()].find(
      (candidate) =>
        mentioned.text.includes(candidate.id) ||
        (candidate.requestKey ? mentioned.text.includes(candidate.requestKey) : false),
    );
    if (item && !item.boardMentions?.includes(post)) {
      item.boardMentions = [...(item.boardMentions ?? []), post].slice(-20);
      appendActivity(item, "A Board mention was recorded; it did not change any work");
    }
    return item;
  });

  if (!ctx.moduleId) return;
  await ctx.core
    .boardPostSigned(
      event.business,
      {
        channel: `module.${MODULE_SLUG}`,
        post_type: "answer",
        text: matched
          ? `${matched.requestKey || matched.id} is ${matched.state}. Open Onboarding Coordinator for the next approved action.`
          : "Board mention recorded. Open Onboarding Coordinator to view or hand over work.",
        sources: [],
      },
      ctx.signingKey,
      ctx.moduleId,
    )
    .catch(() => undefined);
}

/** Claims an HR onboarding handoff assignment (`contact`, `email`, or `capture`), runs optional Steward AI intake extraction, reports Calendar milestones, and calls POC 4. */
export async function startOnboarding(
  ctx: OnboardingContext,
  business: string,
  assignmentId: string,
): Promise<void> {
  const assignment = await ctx.core.assignment(business, assignmentId);
  if ((assignment.job !== "onboard_hire" && assignment.job !== "role_transfer" && assignment.job !== "offboard_exit") || assignment.state !== "open") return;
  const contact = assignment.items.find((item) => item.type === "contact");
  const email = assignment.items.find((item) => item.type === "email");
  const captureRef = assignment.source_ref?.startsWith("capture:") ? assignment.source_ref : undefined;
  if (!contact && !email && !captureRef) return;

  const caseId = `onb_${assignment.id.replace(/[^A-Za-z0-9]/g, "").slice(-20)}`;
  const existingCases = await ctx.store.casesFor(business);
  let caseItem = existingCases.get(caseId);

  if (!caseItem) {
    const grant = await ctx.core.claimAssignmentToken(business, assignment.id);
    const contactKey = contact?.id || `cnt_cap_${assignment.id.replace(/[^A-Za-z0-9]/g, "").slice(-16)}`;
    let hireName = assignment.draft?.title?.trim().slice(0, 80) || "In-Tray New Hire";
    let hireRole = "New Team Member";

    if (contact) {
      const contactObj = await ctx.core.contact(business, contact.id, grant.token).catch(() => null);
      if (contactObj?.name) {
        hireName = contactObj.name.trim();
        hireRole = contactObj.title?.trim() || hireRole;
      }
    }

    let sourceEmailSubject: string | undefined;
    const aiParts: string[] = [];
    if (email) {
      const emailObj = await ctx.core.email(business, email.id, grant.token).catch(() => null);
      if (emailObj?.subject && !emailObj.sealed) {
        sourceEmailSubject = emailObj.subject.trim().slice(0, 120);
        aiParts.push(`Email Subject: ${sourceEmailSubject}`);
      }
    }
    if (assignment.draft?.title) aiParts.push(`Draft Title: ${assignment.draft.title}`);
    if (assignment.draft?.criteria?.length) aiParts.push(`Criteria: ${assignment.draft.criteria.join("; ")}`);
    if (assignment.note) aiParts.push(`Note: ${assignment.note}`);

    const aiHint = await inferIntakeWithAi(ctx, business, grant.token, aiParts);
    const selectedPkg = aiHint?.package || "standard";
    const resolvedRole = aiHint?.role || hireRole;
    const resolvedDept = aiHint?.department || "Operations";
    const avatar = hireName.trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";

    registerHireProfile(contactKey, {
      name: hireName,
      role: resolvedRole,
      department: resolvedDept,
      hardware: getPackageSpec(selectedPkg).hardware,
      avatar,
    });

    const businessMeta = await ctx.store.getMeta(business).catch(() => ({ defaultProjectId: undefined }));
    const activeProj = businessMeta.defaultProjectId
      ? await ctx.core.project(business, businessMeta.defaultProjectId).catch(() => null)
      : null;
    const usableProj = activeProj && !activeProj.archived_at ? activeProj : null;
    const keyPrefix = usableProj?.key_prefix || "ONB";
    const allocatedKey = await ctx.store
      .allocatePrefixKey(business, keyPrefix, existingCases)
      .catch(() => nextCaseKey(existingCases));

    const created: OnboardingCase = {
      id: caseId,
      caseKey: allocatedKey,
      assignment: assignment.id,
      grant: grant.token,
      contact: contactKey,
      package: selectedPkg,
      state: "received",
      neededOn: aiHint?.needed_on || todayPlusDays(7),
      updatedAt: new Date().toISOString(),
      activity: [
        makeActivity(
          sourceEmailSubject
            ? `HR handed over onboarding from email: ${sourceEmailSubject}`
            : captureRef
              ? `HR created onboarding from In-Tray note: ${assignment.draft?.title || captureRef}`
              : "HR handed over a new-hire onboarding request",
        ),
        ...(aiHint?.package ? [makeActivity(`Steward AI recommended ${getPackageSpec(aiHint.package).label}`, "info")] : []),
      ],
      completed: false,
      sourceEmail: email?.id,
      sourceEmailSubject,
      ...(assignment.note?.trim() ? { assignmentNote: assignment.note.trim() } : {}),
      sourceRef: assignment.source_ref,
      captureTitle: assignment.draft?.title,
      captureCriteria: assignment.draft?.criteria,
      sourceItems: assignment.items.map((x) => ({ type: x.type, id: x.id })),
      aiRecommendedPackage: aiHint?.package,
      aiRoleHint: aiHint?.role,
      aiDepartmentHint: aiHint?.department,
      aiNeededOnHint: aiHint?.needed_on,
      aiCostMicroUsd: aiHint?.costMicroUsd,
      handoffOwner: assignment.assigned_by,
      jobKind: assignment.job as OnboardingCase["jobKind"],
      ...(usableProj
        ? {
            projectId: usableProj.id,
            projectTitle: usableProj.name,
            ...(usableProj.key_prefix ? { projectKey: usableProj.key_prefix } : {}),
            ...(usableProj.owner ? { reviewer: usableProj.owner } : {}),
          }
        : {}),
    };

    try {
      await ctx.core.reportAssignment(
        business,
        assignment.id,
        grant.token,
        stepReport([
          { label: "Equipment ready", on: created.neededOn },
          { label: "Manager check-in", on: plusDays(created.neededOn, 1) },
          { label: "First-week review", on: plusDays(created.neededOn, 7) },
        ]),
      );
      appendActivity(created, "Calendar milestones reported to the assignment owner");
    } catch (err) {
      console.warn("[POC3 Calendar milestone pending owner review]:", err instanceof Error ? err.message : err);
      appendActivity(created, "Calendar milestones are waiting for the business owner's module review", "warning");
    }

    await ctx.store.updateBusiness(business, (cases) => {
      if (!cases.has(caseId)) cases.set(caseId, created);
    });
    caseItem = created;
  }

  if (!caseItem.request) {
    const answer = await ctx.core.callModule(business, {
      operation: EQUIPMENT_OPERATION,
      input: {
        onboarding: caseItem.id,
        contact: caseItem.contact,
        package: caseItem.package || "standard",
        needed_on: caseItem.neededOn,
      },
      idempotency_key: `onboarding:${caseItem.id}:equipment:v1`,
    });

    const reqId = String(answer.output.request);
    const reqKey = String(answer.output.key);
    const reqState = String(answer.output.state);

    await ctx.store.updateBusiness(business, (cases) => {
      const target = cases.get(caseId);
      if (!target) return;
      target.request = reqId;
      target.requestKey = reqKey;
      target.state = reqState;
      appendActivity(target, `Equipment request ${reqKey} opened for IT`);
    });

    await ctx.core
      .audit(business, { action: "equipment_handoff_opened", record_type: "onboarding_case", record_id: caseItem.id })
      .catch(() => undefined);
    await postStatus(
      ctx,
      business,
      formatOnboardingBoardText(caseItem, `Opened IT equipment request ${reqKey} (target ${caseItem.neededOn}).`),
      caseItem.contact,
      `${caseItem.id}:req:${reqKey}`,
    );
  }
}

/**
 * Handles `email.captured` when an approved standing onboarding assignment receives
 * a new email, claiming its assignment grant and opening the case via startOnboarding.
 */
export async function handleEmailCaptured(ctx: OnboardingContext, event: Envelope): Promise<void> {
  const assignmentId = typeof event.data?.assignment === "string" ? event.data.assignment : null;
  if (!assignmentId) return;
  await startOnboarding(ctx, event.business, assignmentId);
}

/**
 * Refreshes live Steward Out-Tray approval statuses (`awaiting_approval`, `sent`, `discarded`)
 * for pending drafts staged via `createMessage`, skipping already-settled drafts.
 */
export async function refreshWelcomeDraftStatuses(
  ctx: OnboardingContext,
  business: string,
  cases: OnboardingCase[],
): Promise<Map<string, "awaiting_approval" | "sent" | "discarded">> {
  const drafts = cases.filter((c) => Boolean(c.welcomeDraft));
  const statuses = new Map<string, "awaiting_approval" | "sent" | "discarded">();
  if (drafts.length === 0) return statuses;

  const settledUpdates = new Map<string, "sent" | "discarded">();
  const pendingDrafts: OnboardingCase[] = [];

  for (const item of drafts) {
    if (item.welcomeDraftStatus === "sent" || item.welcomeDraftStatus === "discarded") {
      statuses.set(item.id, item.welcomeDraftStatus);
    } else {
      pendingDrafts.push(item);
    }
  }

  if (pendingDrafts.length > 0) {
    await Promise.allSettled(
      pendingDrafts.map(async (item) => {
        if (!item.welcomeDraft) return;
        const msg = await ctx.core.getMessage(business, item.welcomeDraft);
        statuses.set(item.id, msg.status);
        if (msg.status === "sent" || msg.status === "discarded") {
          settledUpdates.set(item.id, msg.status);
        }
      }),
    );
  }

  if (settledUpdates.size > 0) {
    void ctx.store
      .updateBusiness(business, (draftCases) => {
        for (const [id, finalStatus] of settledUpdates) {
          const target = draftCases.get(id);
          if (target) target.welcomeDraftStatus = finalStatus;
        }
      })
      .catch(() => undefined);
  }

  return statuses;
}

/** Answers a one-off onboarding_status request assignment with sourced status text. */
export async function answerStatusRequest(
  ctx: OnboardingContext,
  business: string,
  assignmentId: string,
): Promise<void> {
  const assignment = await ctx.core.assignment(business, assignmentId);
  if (assignment.job !== "onboarding_status" || assignment.state !== "open") return;
  const contact = assignment.items.find((item) => item.type === "contact");
  if (!contact) return;

  const grant = await ctx.core.claimAssignmentToken(business, assignment.id);
  const cases = await reconcileLocalEquipmentStates(ctx.store, business);
  const caseItem = [...cases.values()].find((item) => item.contact === contact.id);
  const status = caseItem
    ? `${caseItem.requestKey || "The onboarding case"} is ${caseItem.state.replace(/_/g, " ")}. Equipment is needed by ${caseItem.neededOn}.`
    : "There is no active onboarding case for this contact.";

  await ctx.core.answerRequest(business, assignment.id, grant.token, {
    lines: [{ text: status, sources: [{ type: "contact", id: contact.id }] }],
  });
}

/**
 * Handles `equipment-provisioning-poc.request.changed` events. When IT finishes (`ready`),
 * keeps the onboarding case open so HR can finish Day-1 welcome, guest notice, and sign-off.
 */
export async function handleEquipmentStateChange(ctx: OnboardingContext, event: Envelope): Promise<void> {
  const request = typeof event.data?.request === "string" ? event.data.request : null;
  const onboarding = typeof event.data?.onboarding === "string" ? event.data.onboarding : null;
  const state = typeof event.data?.state === "string" ? event.data.state : null;
  if (!request || !onboarding || !state) return;

  const updated = await ctx.store.updateBusiness(event.business, (cases) => {
    const item = cases.get(onboarding);
    if (!item || item.request !== request) return null;
    item.state = state;
    const [label, tone] = EQUIPMENT_MILESTONES[state] ?? [`Equipment status changed to ${state}`, "info"];
    appendActivity(item, label, tone);
    return { ...item };
  });

  if (!updated) return;

  if (state === "ready") {
    await notifyGuestIfReady(ctx, event.business, { ...updated, state: "ready" });
  }

  if (state === "ready" || state === "blocked" || state === "revision_requested" || state === "cancelled") {
    const milestoneLabel = EQUIPMENT_MILESTONES[state]?.[0] ?? `Equipment status updated (${state.replace(/_/g, " ")})`;
    const reqPrefix = updated.requestKey ? `${updated.requestKey}: ` : "";
    void postStatus(
      ctx,
      event.business,
      formatOnboardingBoardText(updated, `${reqPrefix}${milestoneLabel}.`),
      updated.contact,
      `${updated.id}:state:${state}`,
    );
  }
}

/**
 * Explicitly closes out a finished onboarding case, calling `finishAssignment` for real
 * Steward handoffs and revoking any temporary Pre-Day-1 guest key.
 */
export async function completeOnboardingCase(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
): Promise<string> {
  const cases = await reconcileLocalEquipmentStates(ctx.store, business);
  const item = cases.get(caseId);
  if (!item) {
    throw new SignInRefused("Onboarding case not found", "not_found");
  }
  if (item.state !== "ready") {
    throw new SignInRefused("Wait until IT hardware is ready before completing onboarding", "not_ready");
  }

  if (!item.isDemo && !item.completed) {
    const sources =
      item.sourceItems && item.sourceItems.length > 0
        ? item.sourceItems.map((s) => ({ type: s.type, id: s.id }))
        : item.contact.startsWith("cnt_") && !item.contact.startsWith("cnt_cap_")
          ? [{ type: "contact", id: item.contact }]
          : item.sourceEmail
            ? [{ type: "email", id: item.sourceEmail }]
            : [];
    const madeKey = item.caseKey && /^[A-Z][A-Z0-9]+-[0-9]+$/.test(item.caseKey) ? item.caseKey : `ONB-${item.id.replace(/\D/g, "").slice(-4) || "1"}`;
    await ctx.core.finishAssignment(
      business,
      item.assignment,
      item.grant,
      sources.length > 0
        ? {
            lines: [
              {
                text: item.welcomeDraft
                  ? "Hardware is ready and welcome email draft was prepared for onboarding."
                  : "Standard equipment and Day-1 onboarding readiness are complete.",
                sources,
              },
            ],
          }
        : undefined,
      { id: item.id, key: madeKey },
    );
  }

  if (item.guestKeyId) {
    await ctx.core.revokeGuestKey(business, item.guestKeyId).catch(() => undefined);
  }

  await ctx.store.updateBusiness(business, (storeCases) => {
    const target = storeCases.get(caseId);
    if (!target) return;
    target.completed = true;
    if (target.guestKeyId) {
      target.guestStatus = "revoked";
      delete target.guestKeyId;
    }
    appendActivity(target, "Onboarding completed and handoff closed in Steward", "success");
  });

  void ctx.core
    .audit(business, { action: "onboarding_completed", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  void postStatus(
    ctx,
    business,
    formatOnboardingBoardText(item, "Onboarding completed and handoff closed."),
    item.contact,
    `${item.id}:completed`,
    "done",
  );

  return getHireProfile(item.contact).name;
}

/** Stages a human-approved Out-Tray welcome email draft once equipment is ready. */
export async function draftWelcomeMessage(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
): Promise<string> {
  const cases = await reconcileLocalEquipmentStates(ctx.store, business);
  const item = cases.get(caseId);
  if (!item || item.state !== "ready") {
    throw new SignInRefused("The welcome draft becomes available once equipment is ready", "not_ready");
  }
  if (item.isDemo) {
    throw new SignInRefused(
      "This is a local demo case with no Steward Contact email. Assign a real Contact in Steward to stage Out-Tray emails.",
      "no_contact_channel",
    );
  }

  const profile = getHireProfile(item.contact);
  const contact = await ctx.core.contact(business, item.contact, session.accessToken).catch(() => null);
  const channel =
    contact?.channels?.find((candidate) => candidate.kind === "email" && candidate.verified) ||
    contact?.channels?.find((candidate) => candidate.kind === "email");
  if (!contact || !channel) {
    throw new SignInRefused(
      "Cannot read an email channel for this Contact. Sign on to Onboarding Coordinator in Steward and ensure the Contact has an email.",
      "no_contact_channel",
    );
  }

  const message = await ctx.core.message(
    business,
    {
      company: contact.company,
      kind: "message",
      contact_channel: channel.id,
      subject: `Welcome ${profile.name} — your first-day onboarding plan`,
      body: `Hi ${profile.name},\n\nWelcome to the team! Your hardware (${profile.hardware}) has been prepared by IT (${item.requestKey || "IT Equipment"}) for your start date on ${item.neededOn}.\n\nPlease let us know if you need anything before your first day!`,
    },
    session.accessToken,
  );

  await ctx.store.updateBusiness(business, (draftCases) => {
    const target = draftCases.get(caseId);
    if (!target) return;
    target.welcomeDraft = message.outbound;
    target.welcomeDraftStatus = "awaiting_approval";
    appendActivity(target, `Welcome email draft queued in Steward Out-Tray for ${profile.name}`);
  });

  void ctx.core
    .audit(business, { action: "welcome_draft_created", record_type: "onboarding_case", record_id: item.id }, session.accessToken)
    .catch(() => undefined);

  return profile.name;
}

/** Updates a case's human-chosen reviewer without triggering automatic tasks. */
export async function selectCaseReviewer(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  reviewer: string,
): Promise<void> {
  const peopleList = ctx.peopleCache
    ? await ctx.peopleCache
        .getOrLoad(`${business}:people`, 60_000, () =>
          ctx.core.people(business, session.accessToken).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))),
        )
        .catch(() => [])
    : await ctx.core.people(business, session.accessToken).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))).catch(() => []);
  if (peopleList.length > 0 && !peopleList.some((person) => person.id === reviewer)) {
    throw new SignInRefused("Choose a person Steward lets you see in this business", "reviewer_required");
  }

  const found = await ctx.store.updateBusiness(business, (cases) => {
    const item = cases.get(caseId);
    if (!item) return null;
    const prevReviewer = item.reviewer;
    item.reviewer = reviewer;
    appendActivity(item, "Coordinator selected an onboarding review route");
    return { hadOpenAsk: item.askStatus === "open" && prevReviewer !== reviewer };
  });

  if (!found) {
    throw new SignInRefused("This onboarding case no longer exists", "not_found");
  }
  if (found.hadOpenAsk) {
    await withdrawReadinessAsk(ctx, business, caseId);
  }

  void ctx.core
    .audit(business, { action: "onboarding_reviewer_selected", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);
}

/** Creates a coordinator-initiated new-hire case and opens an IT equipment request. */
export async function createNewHireHandoff(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  input: { name: string; role: string; department: string; packageType: string; neededOn: string },
): Promise<string> {
  const name = input.name.trim();
  if (!name) throw new SignInRefused("Candidate name is required", "invalid_name");

  const pkg = ["standard", "remote", "basic"].includes(input.packageType) ? input.packageType : "standard";
  const contactId = `cnt_${randomBytes(12).toString("hex")}`;
  const caseId = `onb_${randomBytes(10).toString("hex")}`;
  const avatar = name.split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";
  const hardware = getPackageSpec(pkg).hardware;

  registerHireProfile(contactId, {
    name,
    role: input.role.trim() || "Software Engineer",
    department: input.department.trim() || "Engineering",
    hardware,
    avatar,
  });

  const caseItem: OnboardingCase = {
    id: caseId,
    assignment: `asg_${randomBytes(12).toString("hex")}`,
    grant: `sgt_${randomBytes(24).toString("base64url")}`,
    contact: contactId,
    package: pkg,
    state: "received",
    neededOn: input.neededOn || new Date().toISOString().slice(0, 10),
    updatedAt: new Date().toISOString(),
    activity: [makeActivity(`Demo onboarding case created for ${name}`)],
    completed: false,
    isDemo: true,
    handoffOwner: session.check.person,
    reviewer: session.check.person,
    reviewerName: session.check.name || "Coordinator",
  };

  await ctx.store.updateBusiness(business, (cases) => {
    caseItem.caseKey = nextCaseKey(cases);
    cases.set(caseId, caseItem);
  });

  try {
    const answer = await ctx.core.callModule(business, {
      operation: EQUIPMENT_OPERATION,
      input: {
        onboarding: caseItem.id,
        contact: caseItem.contact,
        package: pkg,
        needed_on: caseItem.neededOn,
      },
      idempotency_key: `onboarding:${caseItem.id}:equipment:v1`,
    });

    const reqId = String(answer.output.request);
    const reqKey = String(answer.output.key);
    const reqState = String(answer.output.state);
      await ctx.store.updateBusiness(business, (cases) => {
        const target = cases.get(caseId);
        if (!target) return;
        target.request = reqId;
        target.requestKey = reqKey;
        target.state = reqState;
        appendActivity(target, `Equipment request ${reqKey} opened for IT`);
      });
      void postStatus(
        ctx,
        business,
        formatOnboardingBoardText(caseItem, `Opened IT equipment request ${reqKey} (target ${caseItem.neededOn}).`),
        caseItem.contact,
        `${caseItem.id}:req:${reqKey}`,
      );
  } catch {
    const fallback = await openOfflineEquipmentRequest(business, caseItem, name);
    if (fallback) {
      await ctx.store.updateBusiness(business, (cases) => {
        const target = cases.get(caseId);
        if (!target) return;
        target.request = fallback.request;
        target.requestKey = fallback.key;
        target.state = fallback.state;
        appendActivity(target, `Equipment request ${fallback.key} opened for IT`);
      });
    }
  }

  return name;
}

/** Runs on-demand Steward AI extraction on a case's notes/email/capture (`completeAi`). */
export async function analyzeCaseWithAi(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
): Promise<string> {
  const item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item) throw new SignInRefused("Onboarding case not found", "not_found");
  const profile = getHireProfile(item.contact, item.package);
  const parts = [
    `Candidate: ${profile.name}`,
    `Current Role: ${profile.role}`,
    `Current Department: ${profile.department}`,
    `Target Date: ${item.neededOn}`,
    ...(item.sourceEmailSubject ? [`Email Subject: ${item.sourceEmailSubject}`] : []),
    ...(item.captureTitle ? [`Capture Title: ${item.captureTitle}`] : []),
    ...(item.captureCriteria?.length ? [`Criteria: ${item.captureCriteria.join("; ")}`] : []),
    ...(item.askNote ? [`Manager Note: ${item.askNote}`] : []),
  ];
  const suggestion = await inferIntakeWithAi(ctx, business, item.isDemo ? session.accessToken : item.grant || session.accessToken, parts);
  const resolvedPkg = suggestion?.package || item.package;

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.aiRecommendedPackage = resolvedPkg;
    if (suggestion?.role) target.aiRoleHint = suggestion.role;
    if (suggestion?.department) target.aiDepartmentHint = suggestion.department;
    if (suggestion?.needed_on) target.aiNeededOnHint = suggestion.needed_on;
    if (suggestion?.costMicroUsd !== undefined) target.aiCostMicroUsd = suggestion.costMicroUsd;
    appendActivity(target, `Steward AI analyzed intake and recommended ${getPackageSpec(resolvedPkg).label}`, "info");
  });

  void ctx.core
    .audit(business, { action: "onboarding_ai_analyzed", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  return getPackageSpec(resolvedPkg).label;
}

/** Sends a manager/HR kit or date revision to POC 4 via `amend_request` RPC. */
export async function sendRevisionToIt(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  input: { packageType: string; reason: string; neededOn: string },
): Promise<string> {
  const item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item?.request) {
    throw new SignInRefused("No IT equipment request is linked to this onboarding case yet", "not_found");
  }
  const pkg = ["standard", "remote", "basic"].includes(input.packageType) ? input.packageType : item.package;
  const reason = ["wrong_kit", "delayed", "manager_requested", "other"].includes(input.reason) ? input.reason : "manager_requested";
  const neededOn = /^\d{4}-\d{2}-\d{2}$/.test(input.neededOn) ? input.neededOn : item.neededOn;

  await ctx.core.callModule(business, {
    operation: EQUIPMENT_AMEND_OPERATION,
    input: { request: item.request, package: pkg, reason, needed_on: neededOn },
    idempotency_key: `amend:${item.id}:${Date.now()}`,
  });

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.package = pkg;
    target.neededOn = neededOn;
    target.state = "revision_requested";
    target.revisionReason = reason;
    appendActivity(target, `Sent hardware revision to IT (${getPackageSpec(pkg).label}, ${reason.replace(/_/g, " ")})`, "warning");
  });

  void ctx.core
    .audit(business, { action: "equipment_revision_sent", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  return item.requestKey || item.request;
}

/** Dispatches a sanitized onboarding contact notification via Steward's `sendOutside` relay. */
export async function dispatchCourierRelay(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
): Promise<{ send: string; status: string }> {
  const item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item) throw new SignInRefused("Onboarding case not found", "not_found");
  if (item.isDemo || !item.contact.startsWith("cnt_") || item.contact.startsWith("cnt_cap_")) {
    throw new SignInRefused("External relay dispatch requires a real handed-over Steward Contact.", "contact_required");
  }

  const contactObj = await ctx.core.contact(business, item.contact, item.grant).catch(() => null);
  if (!contactObj?.company) {
    throw new SignInRefused("Cannot read the handed-over contact under this assignment grant.", "grant_required");
  }

  const pkgSpec = getPackageSpec(item.package);
  const res = await ctx.core.sendOutside(
    business,
    OUTSIDE_RELAY_SERVICE,
    {
      company: contactObj.company,
      items: [{ kind: "contact", id: item.contact, fields: ["name", "title"] }],
      instructions: `Register onboarding logistics notice for ${pkgSpec.label} targeting ${item.neededOn}.`,
      reference: item.id,
    },
    item.grant,
  );

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.outsideSendId = res.send;
    target.outsideStatus = res.status;
    target.outsideSummary =
      res.reply?.parts?.filter(Boolean).join(" · ").slice(0, 240) || `Dispatched via ${OUTSIDE_RELAY_SERVICE} (${res.status})`;
    appendActivity(target, `External relay ${OUTSIDE_RELAY_SERVICE} ${res.status} (${res.send})`, "info");
  });

  void ctx.core
    .audit(business, { action: "outside_relay_dispatched", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  return { send: res.send, status: res.status };
}
