import { randomUUID } from "node:crypto";
import {
  AppliedOnce,
  CoreClient,
  OperationInvalid,
  OperationNotFound,
  SignInRefused,
  SigningKey,
  StewardRecords,
  type Envelope,
  type OperationCall,
  type SignedIn,
} from "@pente-ai-inc/module-sdk";
import { CooldownGate, TtlCache } from "../../../shared/cache.ts";
import { getPackageSpec } from "../../../shared/packages.ts";
import { appendActivity, makeActivity } from "../../../shared/store.ts";
import type { EquipmentRequest, EquipmentStore } from "../store.ts";
import { registerHireProfile, type LiveTaskDetail } from "../ui.ts";
import { buildCustodyPdfBytes } from "./custody-pdf.ts";
import { getHireProfile } from "../ui.ts";

export const MODULE_SLUG = "equipment-provisioning-poc";
export const ONBOARDING_SLUG = "onboarding-coordinator-poc";
export const EQUIPMENT_APPROVER = "equipment_approver";
export const EQUIPMENT_TECHNICIAN = "equipment_technician";
export const REQUEST_EVENT = `${MODULE_SLUG}.request.changed`;

const boardPostCooldown = new CooldownGate();
const postedBoardMilestones = new Set<string>();

const EQUIPMENT_BOARD_LABELS: Record<string, string> = {
  requested: "Equipment request received from Onboarding — ready to propose delivery tasks",
  revision_requested: "Revision requested by HR — updating hardware plan",
  approval_pending: "Delivery tasks proposed — awaiting owner approval in Out-Tray",
  task_proposed: "Approved — IT is preparing and delivering the hardware kit",
  blocked: "Provisioning blocked — attention needed",
  ready: "Hardware kit delivered & ready for Day 1",
  cancelled: "Equipment request cancelled",
};

function formatEquipmentBoardText(item: EquipmentRequest): string {
  const profile = getHireProfile(item.contact, item.package);
  const pkg = getPackageSpec(item.package).label;
  const label = EQUIPMENT_BOARD_LABELS[item.state] ?? `Status updated (${item.state.replace(/_/g, " ")})`;
  return `${item.key} · ${profile.name} (${pkg}) — ${label}.`;
}

export interface ProvisioningContext {
  core: CoreClient;
  store: EquipmentStore;
  applied: AppliedOnce;
  signingKey: SigningKey;
  moduleId?: string;
  peopleCache?: TtlCache<Array<{ id: string; name: string }>>;
  moduleRolesCache?: TtlCache<Array<{ person: string; roles: string[] }>>;
  tasksCache?: TtlCache<Array<{ id: string; status: string; assignee?: string; company?: string }>>;
}

const VALID_PACKAGES = new Set(["standard", "remote", "basic"]);
const STEP_LABELS = ["Prepare equipment", "Prepare access checklist", "Arrange first-day handover"];

/** Sets request state to ready once every approved task step is closed. */
export function refreshStateFromSteps(item: EquipmentRequest): void {
  const tasks = item.planSteps?.filter((step) => step.task) ?? [];
  if (tasks.length > 0 && tasks.every((step) => step.status === "closed")) {
    item.state = "ready";
    delete item.blockedReason;
  }
}

const BOARD_NOTIFY_STATES = new Set(["requested", "ready", "blocked", "revision_requested", "cancelled"]);

/** Publishes an inter-module status event and optional signed Board post. */
export async function postStatus(
  ctx: ProvisioningContext,
  business: string,
  item: EquipmentRequest,
): Promise<void> {
  await ctx.core.publishEvent(business, {
    id: randomUUID(),
    event: REQUEST_EVENT,
    data: {
      request: item.id,
      onboarding: item.onboarding,
      state: item.state,
      ...(item.task ? { task: item.task } : {}),
      at: new Date().toISOString(),
    },
  });

  if (!ctx.moduleId || boardPostCooldown.isOpen() || !BOARD_NOTIFY_STATES.has(item.state)) return;
  const dedupeKey = `${business}:${item.id}:${item.state}`;
  if (postedBoardMilestones.has(dedupeKey)) return;
  await ctx.core
    .boardPostSigned(
      business,
      {
        channel: `module.${MODULE_SLUG}`,
        post_type: item.state === "ready" ? "done" : "update",
        text: formatEquipmentBoardText(item),
        sources: [],
      },
      ctx.signingKey,
      ctx.moduleId,
    )
    .then(() => {
      postedBoardMilestones.add(dedupeKey);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("not available") || msg.includes("unavailable") || msg.includes("503")) {
        boardPostCooldown.trip();
      }
      console.warn("[POC4 BoardPost unavailable/skipped]:", msg);
    });
}

/** Sends a keyed owner notification in Steward. */
export async function notifyOwners(
  ctx: ProvisioningContext,
  business: string,
  item: EquipmentRequest,
  title: string,
  body: string,
  kind: "info" | "action_needed",
): Promise<void> {
  await ctx.core
    .notifyMember(business, {
      to: { role: "owners" },
      title,
      body,
      link: "/",
      kind,
      key: `equipment:${item.id}:${item.state}`,
    })
    .catch(() => undefined);
}

/** Reads a Board mention safely without triggering tasks or changes. */
export async function handleBoardMention(ctx: ProvisioningContext, event: Envelope): Promise<void> {
  const channel = typeof event.data?.channel === "string" ? event.data.channel : "";
  const post = typeof event.data?.post === "string" ? event.data.post : "";
  const sender = typeof event.data?.sender === "string" ? event.data.sender : "";
  if (!channel || !post || !sender) return;

  const mentioned = await ctx.core.readMention({ business: event.business, channel, post, sender });
  const matched = await ctx.store.updateBusiness(event.business, (requests) => {
    const item = [...requests.values()].find(
      (candidate) => mentioned.text.includes(candidate.key) || mentioned.text.includes(candidate.id),
    );
    if (item && !item.boardMentions?.includes(post)) {
      item.boardMentions = [...(item.boardMentions ?? []), post].slice(-20);
      appendActivity(item, "A Board mention was recorded; it did not create or change a task");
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
          ? `${matched.key} is ${matched.state}. Open Equipment Provisioning to take the next approved action.`
          : "Board mention recorded. Open Equipment Provisioning to view or propose a delivery plan.",
        sources: [],
      },
      ctx.signingKey,
      ctx.moduleId,
    )
    .catch(() => undefined);
}

/** Handles signed inter-module RPC calls to equipment-provisioning-poc.open_request. */
export async function handleOpenRequest(
  ctx: ProvisioningContext,
  call: OperationCall,
): Promise<Record<string, unknown>> {
  if (call.operation !== `${MODULE_SLUG}.open_request` || call.caller !== ONBOARDING_SLUG) {
    throw new OperationNotFound("Unknown equipment operation");
  }

  const onboarding = typeof call.input.onboarding === "string" ? call.input.onboarding : "";
  const contact = typeof call.input.contact === "string" ? call.input.contact : "";
  const packageType = typeof call.input.package === "string" ? call.input.package : "";
  const neededOn = typeof call.input.needed_on === "string" ? call.input.needed_on : "";

  if (!onboarding || !contact || !VALID_PACKAGES.has(packageType) || !/^\d{4}-\d{2}-\d{2}$/.test(neededOn)) {
    throw new OperationInvalid("A valid onboarding ID, contact ID, package and needed date are required");
  }

  const existing = await ctx.store.savedOperation(call);
  if (existing) return existing;

  return ctx.applied.apply(call, async () => {
    const created = await ctx.store.updateBusiness(call.business, (store) => {
      const ordinal = store.size + 1;
      const item: EquipmentRequest = {
        id: `eqr_${randomUUID().replace(/-/g, "")}`,
        key: `EQR-${ordinal}`,
        onboarding,
        contact,
        package: packageType,
        neededOn,
        state: "requested",
        updatedAt: new Date().toISOString(),
        activity: [makeActivity("Onboarding Coordinator opened this equipment request")],
      };
      store.set(item.id, item);
      return item;
    });

    await postStatus(ctx, call.business, created).catch(() => undefined);
    const answer = { request: created.id, key: created.key, state: created.state };
    await ctx.store.saveOperation(call, answer);
    return answer;
  });
}

const VALID_AMEND_REASONS = new Set(["wrong_kit", "delayed", "manager_requested", "other"]);
const VALID_CANCEL_REASONS = new Set(["contact_removed", "email_deleted", "offer_withdrawn", "other"]);

/** Reopens or revises an equipment request when HR or a Hiring Manager requests changes. */
export async function handleAmendRequest(
  ctx: ProvisioningContext,
  call: OperationCall,
): Promise<Record<string, unknown>> {
  const requestId = typeof call.input.request === "string" ? call.input.request : "";
  const packageType = typeof call.input.package === "string" ? call.input.package : "";
  const reason = typeof call.input.reason === "string" ? call.input.reason : "";
  const neededOn = typeof call.input.needed_on === "string" ? call.input.needed_on : "";

  if (!requestId || !VALID_PACKAGES.has(packageType) || !VALID_AMEND_REASONS.has(reason) || !/^\d{4}-\d{2}-\d{2}$/.test(neededOn)) {
    throw new OperationInvalid("Valid request, package, revision reason and needed date are required");
  }

  const existing = await ctx.store.savedOperation(call);
  if (existing) return existing;

  return ctx.applied.apply(call, async () => {
    const updated = await ctx.store.updateBusiness(call.business, (store) => {
      const target = store.get(requestId);
      if (!target) return null;
      if (target.state === "cancelled") {
        throw new OperationInvalid("Cannot amend a cancelled equipment request");
      }
      target.package = packageType;
      target.neededOn = neededOn;
      target.state = "revision_requested";
      target.revisionReason = reason;
      target.collisionPaused = Boolean(target.task || (target.planSteps?.length ?? 0) > 0);
      target.planSteps = [];
      delete target.plan;
      delete target.proposal;
      delete target.task;
      delete target.blockedReason;
      appendActivity(target, `HR requested revision (${reason.replace(/_/g, " ")}) — switched to ${packageType} kit by ${neededOn}`, "warning");
      return target;
    });

    if (!updated) {
      throw new OperationNotFound("Equipment request not found");
    }

    await notifyOwners(
      ctx,
      call.business,
      updated,
      `Revision requested for ${updated.key}`,
      `HR/Manager requested ${packageType} kit by ${neededOn} (${reason.replace(/_/g, " ")}).`,
      "action_needed",
    );
    await postStatus(ctx, call.business, updated).catch(() => undefined);
    const answer = { request: updated.id, key: updated.key, state: updated.state };
    await ctx.store.saveOperation(call, answer);
    return answer;
  });
}

/** Cancels an equipment request when an onboarding hire cancels or is erased. */
export async function handleCancelRequest(
  ctx: ProvisioningContext,
  call: OperationCall,
): Promise<Record<string, unknown>> {
  const requestId = typeof call.input.request === "string" ? call.input.request : "";
  const reason = typeof call.input.reason === "string" ? call.input.reason : "";
  if (!requestId || !VALID_CANCEL_REASONS.has(reason)) {
    throw new OperationInvalid("Valid request ID and cancellation reason are required");
  }

  const existing = await ctx.store.savedOperation(call);
  if (existing) return existing;

  return ctx.applied.apply(call, async () => {
    const updated = await ctx.store.updateBusiness(call.business, (store) => {
      const target = store.get(requestId);
      if (!target) return null;
      target.state = "cancelled";
      target.cancelledReason = reason;
      delete target.blockedReason;
      appendActivity(target, `Equipment request cancelled (${reason.replace(/_/g, " ")})`, "warning");
      return target;
    });

    if (!updated) {
      throw new OperationNotFound("Equipment request not found");
    }

    await ctx.core.withdrawNotice(call.business, `equipment:${updated.id}:blocked`).catch(() => undefined);
    await postStatus(ctx, call.business, updated).catch(() => undefined);
    const answer = { request: updated.id, key: updated.key, state: updated.state };
    await ctx.store.saveOperation(call, answer);
    return answer;
  });
}

/** Initiates an IT hardware return workflow when an employee offboards. */
export async function handleReclaimEquipment(
  ctx: ProvisioningContext,
  call: OperationCall,
): Promise<Record<string, unknown>> {
  const onboardingId = typeof call.input.onboarding === "string" ? call.input.onboarding : "";
  const contact = typeof call.input.contact === "string" ? call.input.contact : "";
  const reason = typeof call.input.reason === "string" ? call.input.reason : "offboard_exit";
  if (!onboardingId || !contact) {
    throw new OperationInvalid("Valid onboarding and contact IDs are required for reclaim_equipment");
  }

  const existing = await ctx.store.savedOperation(call);
  if (existing) return existing;

  return ctx.applied.apply(call, async () => {
    const req = await ctx.store.updateBusiness(call.business, (store) => {
      const id = `req_rec_${onboardingId}`;
      const existingReq = store.get(id);
      if (existingReq) return existingReq;
      const key = `EQR-${store.size + 1}`;
      const created: EquipmentRequest = {
        id,
        key,
        jobKind: "reclaim_equipment",
        onboarding: onboardingId,
        contact,
        package: "standard",
        neededOn: new Date().toISOString().slice(0, 10),
        state: "requested",
        revisionReason: reason,
        updatedAt: new Date().toISOString(),
        activity: [makeActivity(`Asset return initiated from HR (${reason})`, "warning")],
        planSteps: [],
      };
      store.set(id, created);
      return created;
    });

    await notifyOwners(
      ctx,
      call.business,
      req,
      `Asset return required (${req.key})`,
      `Employee exit (${reason}) requires hardware collection & custody closure.`,
      "action_needed",
    );
    await postStatus(ctx, call.business, req).catch(() => undefined);
    const answer = { request: req.id, key: req.key, state: req.state };
    await ctx.store.saveOperation(call, answer);
    return answer;
  });
}

/** Uniform router for all offered POC 4 operations. */
export async function handleProvisioningOperation(
  ctx: ProvisioningContext,
  call: OperationCall,
): Promise<Record<string, unknown>> {
  if (call.caller !== ONBOARDING_SLUG) {
    throw new OperationNotFound("Unknown caller");
  }
  if (call.operation === `${MODULE_SLUG}.open_request`) return handleOpenRequest(ctx, call);
  if (call.operation === `${MODULE_SLUG}.amend_request`) return handleAmendRequest(ctx, call);
  if (call.operation === `${MODULE_SLUG}.cancel_request`) return handleCancelRequest(ctx, call);
  if (call.operation === `${MODULE_SLUG}.reclaim_equipment`) return handleReclaimEquipment(ctx, call);
  throw new OperationNotFound("Unknown equipment operation");
}

/** Reports Courier/MDM source health to Steward (`setSourceState`) and caches locally. */
export async function updateCourierFeedHealth(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  stateInput: string,
): Promise<"connected" | "failed" | "suspended" | "disconnected"> {
  const validStates = ["connected", "failed", "suspended", "disconnected"] as const;
  if (!validStates.includes(stateInput as (typeof validStates)[number])) {
    throw new SignInRefused("Choose a valid feed state", "invalid_state");
  }
  const state = stateInput as (typeof validStates)[number];
  const since = new Date().toISOString();
  await ctx.core.setSourceState(business, { source: "courier_mdm_feed", state, since });
  await ctx.store.patchMeta(business, { feedState: state, feedUpdatedAt: since });
  void ctx.core
    .audit(business, { action: `courier_feed_${state}`, record_type: "outside_source", record_id: "courier_mdm_feed" }, session.accessToken)
    .catch(() => undefined);
  return state;
}

/** Reconciles local plan step statuses/assignees against Steward's live moduleTasks without needless disk writes. */
export async function reconcileModuleTasks(
  ctx: ProvisioningContext,
  business: string,
  accessToken: string,
): Promise<Map<string, EquipmentRequest>> {
  const existing = await ctx.store.requestsFor(business);
  const hasLinkedTasks = [...existing.values()].some((item) => item.planSteps?.some((step) => Boolean(step.task)));
  if (!hasLinkedTasks) return existing;

  const liveTasks = ctx.tasksCache
    ? await ctx.tasksCache
        .getOrLoad(`${business}:tasks`, 15_000, () =>
          ctx.core.moduleTasks(business, accessToken, { limit: 50 }).then((r) => r.tasks),
        )
        .catch(() => [])
    : await ctx.core.moduleTasks(business, accessToken, { limit: 50 }).then((r) => r.tasks).catch(() => []);

  const taskStatus = new Map(liveTasks.map((task) => [task.id, { status: task.status, assignee: task.assignee }]));
  let needsUpdate = false;
  for (const item of existing.values()) {
    for (const step of item.planSteps ?? []) {
      if (!step.task) continue;
      const live = taskStatus.get(step.task);
      if (!live) continue;
      if (step.status !== live.status || (live.assignee && step.assignee !== live.assignee)) {
        needsUpdate = true;
        break;
      }
    }
    if (needsUpdate) break;
  }
  if (!needsUpdate) return existing;

  return ctx.store.updateBusiness(business, (requests) => {
    for (const item of requests.values()) {
      for (const step of item.planSteps ?? []) {
        if (!step.task) continue;
        const live = taskStatus.get(step.task);
        if (!live) continue;
        if (step.status !== live.status) step.status = live.status;
        if (live.assignee && step.assignee !== live.assignee) step.assignee = live.assignee;
      }
      refreshStateFromSteps(item);
    }
    return requests;
  });
}

async function resolveCompanyScope(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  contactId: string,
): Promise<{ company: string; hasReadableContact: boolean }> {
  if (contactId) {
    const contact = await ctx.core.contact(business, contactId, session.accessToken).catch(() => null);
    if (contact?.company) return { company: contact.company, hasReadableContact: true };
  }

  const modTasks = await ctx.core.moduleTasks(business, session.accessToken, { limit: 5 }).catch(() => null);
  if (modTasks?.tasks?.[0]?.company) {
    return { company: modTasks.tasks[0].company, hasReadableContact: false };
  }

  const fallback = session.check.businesses.find((b) => b.business === business)?.business || business;
  return { company: fallback, hasReadableContact: false };
}

/**
 * Fetches live Steward task metadata (`getTask`) and thread notes (`getThread`) at
 * render time for `/records/[recordRef]` without storing copies on disk.
 */
export async function fetchLiveTaskDetails(
  ctx: ProvisioningContext,
  business: string,
  item: EquipmentRequest,
  accessToken: string,
): Promise<Record<string, LiveTaskDetail>> {
  const details: Record<string, LiveTaskDetail> = {};
  const taskIds = [...new Set((item.planSteps ?? []).map((s) => s.task).filter((id): id is string => Boolean(id)))];
  if (taskIds.length === 0) return details;

  await Promise.allSettled(
    taskIds.map(async (taskId) => {
      const [taskRes, threadRes] = await Promise.allSettled([
        ctx.core.task(business, taskId, accessToken),
        ctx.core.thread(business, taskId, accessToken),
      ]);
      const t = taskRes.status === "fulfilled" ? taskRes.value : null;
      const th = threadRes.status === "fulfilled" ? threadRes.value : null;
      details[taskId] = {
        taskId,
        title: t?.title,
        due: t?.due,
        description: t?.description,
        threadMessages: th?.messages ?? [],
      };
    }),
  );
  return details;
}

export interface ProposedTaskInput {
  label: string;
  description: string;
  assignee: string;
  minutes: 30 | 45 | 60;
}

/**
 * Proposes either a single `createProposal` (when 1 deliverable is chosen) or an
 * atomic `createProposalPlan` (when 2+ deliverables are chosen) for IT provisioning.
 */
export async function proposeEquipmentWork(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  _roleList: string[],
  requestId: string,
  tasksInput: ProposedTaskInput[],
): Promise<{ key: string; id: string; mode: "proposal" | "plan"; count: number }> {
  const requests = await ctx.store.requestsFor(business);
  const item = requests.get(requestId);
  if (!item || (item.state !== "requested" && item.state !== "revision_requested")) {
    throw new SignInRefused("This equipment request is no longer available for proposal.", "not_found");
  }
  if (tasksInput.length === 0 || tasksInput.some((t) => !t.assignee || !t.label.trim())) {
    throw new SignInRefused("Select at least one deliverable and an Equipment Technician", "technician_required");
  }

  const [peopleList, roleHolders] = await Promise.all([
    ctx.peopleCache
      ? ctx.peopleCache
          .getOrLoad(`${business}:people`, 60_000, () =>
            ctx.core.people(business, session.accessToken).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))),
          )
          .catch(() => [] as Array<{ id: string; name: string }>)
      : ctx.core.people(business, session.accessToken).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))).catch(() => []),
    ctx.moduleRolesCache
      ? ctx.moduleRolesCache
          .getOrLoad(`${business}:moduleRoles`, 45_000, () =>
            ctx.core.moduleRoles(business, { viewer: session.accessToken }).then((r) => r.people),
          )
          .catch(() => [] as Array<{ person: string; roles: string[] }>)
      : ctx.core.moduleRoles(business, { viewer: session.accessToken }).then((r) => r.people).catch(() => []),
  ]);

  const activePeople = new Map(peopleList.map((person) => [person.id, person]));
  if (activePeople.size === 0 && session.check.person) {
    activePeople.set(session.check.person, { id: session.check.person, name: session.check.name || "Mohamed Ibrahim" });
  }

  const technicians = new Set(
    roleHolders.filter((person) => person.roles.includes(EQUIPMENT_TECHNICIAN)).map((person) => person.person),
  );
  if (_roleList.includes(EQUIPMENT_TECHNICIAN) && session.check.person) {
    technicians.add(session.check.person);
  }
  if (tasksInput.some((t) => !activePeople.has(t.assignee) || !technicians.has(t.assignee))) {
    throw new SignInRefused("Every assignee must be an active Equipment Technician", "technician_required");
  }

  const { company, hasReadableContact } = await resolveCompanyScope(ctx, session, business, item.contact);
  const buildTask = (title: string, description: string, minutes: 30 | 45 | 60, assignee: string) => ({
    kind: "task.create" as const,
    company,
    payload: {
      title,
      assignee,
      description,
      record_ref: `equipment-${item.id}`,
      context: "@computer",
      time_minutes: minutes,
      energy: "low" as const,
    },
    sources: hasReadableContact ? [{ type: "contact" as const, id: item.contact }] : [],
    confidence: 1,
  });

  const pkgSpec = getPackageSpec(item.package);
  const selectedNames = [
    ...new Set(tasksInput.map((t) => activePeople.get(t.assignee)?.name || "Equipment Technician")),
  ];

  let refId: string;
  let mode: "proposal" | "plan";
  let stepsToSave: NonNullable<EquipmentRequest["planSteps"]>;

  if (tasksInput.length === 1) {
    const only = tasksInput[0]!;
    const prop = await ctx.core.propose(
      business,
      buildTask(`${only.label} (${item.key})`, `${only.description} (${pkgSpec.hardware})`, only.minutes, only.assignee),
      session.accessToken,
    );
    refId = prop.id;
    mode = "proposal";
    stepsToSave = [
      {
        proposal: prop.id,
        label: only.label,
        assignee: only.assignee,
        assigneeName: activePeople.get(only.assignee)?.name || "Equipment Technician",
        status: "awaiting approval",
      },
    ];
  } else {
    const plan = await ctx.core.proposePlan(
      business,
      {
        title: `Prepare ${pkgSpec.label} for ${item.key}`,
        proposals: tasksInput.map((t) =>
          buildTask(`${t.label} (${item.key})`, `${t.description} (${pkgSpec.hardware})`, t.minutes, t.assignee),
        ),
      },
      session.accessToken,
    );
    refId = plan.id;
    mode = "plan";
    stepsToSave = plan.proposals.map((proposal, index) => ({
      proposal: proposal.id,
      label: tasksInput[index]?.label || "IT equipment task",
      assignee: tasksInput[index]?.assignee,
      assigneeName: activePeople.get(tasksInput[index]?.assignee || "")?.name || "Equipment Technician",
      status: "awaiting approval",
    }));
  }

  const updated = await ctx.store.updateBusiness(business, (store) => {
    const target = store.get(requestId);
    if (!target) return null;
    if (mode === "plan") {
      target.plan = refId;
      target.proposal = stepsToSave[0]?.proposal;
    } else {
      delete target.plan;
      target.proposal = refId;
    }
    target.planSteps = stepsToSave;
    target.state = "approval_pending";
    target.assignee = selectedNames.join(", ");
    appendActivity(
      target,
      `${tasksInput.length} IT task${tasksInput.length === 1 ? "" : "s"} proposed for ${selectedNames.join(", ")}; awaiting approval in Steward`,
    );
    return target;
  });

  if (updated) {
    void ctx.core
      .audit(business, { action: "equipment_plan_proposed", record_type: "equipment_request", record_id: updated.id }, session.accessToken)
      .catch(() => undefined);
    void postStatus(ctx, business, updated).catch(() => undefined);
  }

  return { key: item.key, id: refId, mode, count: tasksInput.length };
}

/** Backwards-compatible helper proposing default 3-step plan. */
export async function proposeEquipmentPlan(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  roleList: string[],
  requestId: string,
  assignees: string[],
): Promise<{ key: string; planId: string }> {
  const defaults = STEP_LABELS.map((label, index) => ({
    label,
    description: "Set up hardware package for human-approved delivery.",
    assignee: assignees[index] || "",
    minutes: ([60, 45, 30][index] || 45) as 30 | 45 | 60,
  }));
  const res = await proposeEquipmentWork(ctx, session, business, roleList, requestId, defaults);
  return { key: res.key, planId: res.id };
}

/** Hydrates display profile from Steward Contact when missing from local hire-profiles cache. */
export async function hydrateMissingProfiles(
  ctx: ProvisioningContext,
  business: string,
  accessToken: string,
  requests: Iterable<EquipmentRequest>,
  getProfile: (contactId?: string) => { name: string },
): Promise<void> {
  const unknown = [...requests].filter((r) => r.contact && !r.contact.startsWith("cnt_bob") && getProfile(r.contact).name === "New Hire");
  if (unknown.length === 0) return;

  await Promise.allSettled(
    unknown.map(async (req) => {
      const contactObj = await ctx.core.contact(business, req.contact, accessToken).catch(() => null);
      if (!contactObj?.name) return;
      const spec = getPackageSpec(req.package);
      const avatar = contactObj.name.trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";
      registerHireProfile(req.contact, {
        name: contactObj.name.trim(),
        role: contactObj.title?.trim() || "New Team Member",
        department: "Operations",
        hardware: spec.hardware,
        avatar,
      });
    }),
  );
}

/** Marks an equipment request blocked or clears an active blocker and withdraws notices. */
export async function toggleRequestBlock(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  requestId: string,
  action: string,
  reasonInput: string,
): Promise<"blocked" | "cleared"> {
  const existing = (await ctx.store.requestsFor(business)).get(requestId);
  if (!existing || existing.state === "ready") {
    throw new SignInRefused("This equipment request cannot be changed.", "not_found");
  }

  const clearing = action === "clear";
  if (clearing) {
    await ctx.core.withdrawNotice(business, `equipment:${requestId}:blocked`).catch(() => undefined);
  }

  const updated = await ctx.store.updateBusiness(business, (store) => {
    const item = store.get(requestId);
    if (!item || item.state === "ready") return null;
    if (clearing) {
      item.state = item.task ? "task_proposed" : "requested";
      delete item.blockedReason;
      appendActivity(item, "IT cleared the blocker and resumed work", "info");
    } else {
      item.state = "blocked";
      item.blockedReason = reasonInput.trim().slice(0, 160) || "IT needs additional information before proceeding.";
      appendActivity(item, `IT marked this blocked: ${item.blockedReason}`, "warning");
    }
    return item;
  });

  if (!updated) {
    throw new SignInRefused("This equipment request cannot be changed.", "not_found");
  }

  void ctx.core
    .audit(
      business,
      { action: updated.state === "blocked" ? "equipment_blocked" : "equipment_block_cleared", record_type: "equipment_request", record_id: updated.id },
      session.accessToken,
    )
    .catch(() => undefined);
  void postStatus(ctx, business, updated).catch(() => undefined);

  if (updated.state === "blocked") {
    await notifyOwners(ctx, business, updated, "Equipment request needs attention", `${updated.key} is blocked and needs a decision.`, "action_needed");
  }
  return clearing ? "cleared" : "blocked";
}

/** Updates an assigned technician's linked Steward task status (`active` | `waiting` | `closed`). */
export async function advanceTaskStatus(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  requestId: string,
  taskId: string,
  status: string,
): Promise<void> {
  if (!["active", "waiting", "closed"].includes(status)) {
    throw new SignInRefused("Choose a valid task status", "invalid_status");
  }

  const item = (await ctx.store.requestsFor(business)).get(requestId);
  const step = item?.planSteps?.find((candidate) => candidate.task === taskId);
  if (!item || !step) {
    throw new SignInRefused("That linked task is not part of this equipment request", "not_found");
  }
  if (step.assignee !== session.check.person) {
    throw new SignInRefused("Only the assigned technician can update this task", "not_assignee");
  }

  await ctx.core.updateTaskStatus(business, taskId, status as "active" | "waiting" | "closed", session.accessToken);
  ctx.tasksCache?.invalidatePrefix(`${business}:`);

  const result = await ctx.store.updateBusiness(business, (store) => {
    const target = store.get(requestId);
    const targetStep = target?.planSteps?.find((candidate) => candidate.task === taskId);
    if (!target || !targetStep) return null;
    const before = target.state;
    targetStep.status = status;
    const tone = status === "waiting" ? "warning" : status === "closed" ? "success" : "info";
    appendActivity(target, `IT marked “${targetStep.label}” as ${status}`, tone);
    refreshStateFromSteps(target);
    return { item: target, becameReady: before !== "ready" && target.state === "ready" };
  });

  if (!result) return;
  if (result.becameReady) {
    void notifyOwners(ctx, business, result.item, "Equipment is ready", `${result.item.key} has completed its IT delivery plan.`, "info");
    await postStatus(ctx, business, result.item);
  } else {
    void postStatus(ctx, business, result.item).catch(() => undefined);
  }
}

export interface HandoverSignOffInput {
  assetTag?: string;
  handoverNote?: string;
}

/**
 * Explicitly signs and files a tamper-evident PDF handover receipt (`equipment_handover`)
 * into Steward Records once hardware preparation is `ready`. Idempotent per request.
 */
export async function signAndFileHandoverRecord(
  ctx: ProvisioningContext,
  session: SignedIn,
  business: string,
  requestId: string,
  input: HandoverSignOffInput = {},
): Promise<{ id: string; sha256: string; filedAt: string; signerName: string }> {
  const item = (await ctx.store.requestsFor(business)).get(requestId);
  if (!item) {
    throw new SignInRefused("Equipment request not found.", "not_found");
  }
  if (item.state !== "ready") {
    throw new SignInRefused("Complete all IT tasks before signing the handover receipt.", "not_ready");
  }
  if (item.filedRecordId) {
    return {
      id: item.filedRecordId,
      sha256: item.filedSha256 || "",
      filedAt: item.filedAt || item.updatedAt,
      signerName: item.filedByName || session.check.name || "IT Team",
    };
  }

  const signerName = session.check.name || "IT Team";
  const assetTag = input.assetTag?.trim().slice(0, 80) || "";
  const handoverNote = input.handoverNote?.trim().slice(0, 200) || "";
  const profile = getHireProfile(item.contact, item.package);
  const pkgSpec = getPackageSpec(item.package);
  const signedAt = new Date().toISOString();

  const lines = [
    `Request: ${item.key} (${item.id})`,
    `Recipient: ${profile.name}`,
    `Onboarding Case: ${item.onboarding}`,
    `Package: ${pkgSpec.label} - ${pkgSpec.hardware}`,
    `Target Start Date: ${item.neededOn}`,
    ...(assetTag ? [`Asset Tag / Serial: ${assetTag}`] : []),
    ...(handoverNote ? [`Handover Note: ${handoverNote}`] : []),
    ...(item.planSteps ?? []).map((s, i) => `Deliverable ${i + 1}: ${s.label} [${s.status}] (${s.assigneeName || s.assignee || "IT"})`),
    `Signed By: ${signerName} (${session.check.person})`,
    `Signed At: ${signedAt}`,
  ];

  const pdfBytes = buildCustodyPdfBytes(`Hardware Handover Receipt - ${item.key}`, lines);
  const records = new StewardRecords(ctx.core);
  const filed = await records.file(business, pdfBytes, {
    kind: "equipment_handover",
    title: `Hardware Handover Receipt ${item.key}`,
    signed_by: [{ name: signerName, role: "it_handover", user: session.check.person }],
    signed_at: signedAt,
    version: "1",
    lines,
    scope: item.id,
    about: item.key,
    external_id: `equipment-handover:${item.id}:v1`,
  });

  await ctx.store.updateBusiness(business, (store) => {
    const target = store.get(item.id);
    if (!target) return;
    target.filedRecordId = filed.id;
    target.filedSha256 = filed.sha256;
    target.filedAt = filed.filed_at;
    target.filedByName = signerName;
    if (assetTag) target.assetTag = assetTag;
    if (handoverNote) target.handoverNote = handoverNote;
    appendActivity(target, `Handover receipt signed by ${signerName} and filed in Steward Records (${filed.id})`, "success");
  });

  void ctx.core
    .audit(business, { action: "equipment_handover_filed", record_type: "equipment_request", record_id: item.id }, session.accessToken)
    .catch(() => undefined);

  return {
    id: filed.id,
    sha256: filed.sha256,
    filedAt: filed.filed_at,
    signerName,
  };
}
