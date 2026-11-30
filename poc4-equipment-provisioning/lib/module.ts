import {
  AppliedOnce,
  ClientCredentials,
  CoreClient,
  EventReceiver,
  SignInRefused,
  SigningKey,
  StaticToken,
  StewardSessions,
  StewardSignIn,
  rolesIn,
  stewardHandlers,
  type SignedIn,
} from "@pente-ai-inc/module-sdk";
import { UsageTracker } from "@pente-ai-inc/module-sdk/usage";
import { StewardAuth, isPartnerMember, normalizeBusinesses } from "../../shared/auth.ts";
import { TtlCache } from "../../shared/cache.ts";
import { summarizeTodayAvailability } from "../../shared/calendar.ts";
import { optionalEnv, requireEnv } from "../../shared/config.ts";
import { htmlResponse, redirectHome, toRefusedResponse, withAuthorizedForm } from "../../shared/http.ts";
import { makeActivity } from "../../shared/store.ts";
import { getPackageSpec } from "../../shared/packages.ts";
import { CatchUpCoordinator, catchUpBusinessEvents } from "../../shared/lifecycle.ts";
import { PocTelemetry } from "../../shared/telemetry.ts";
import { runStructuredAiStep } from "../../shared/ai.ts";
import { buildEventDispatcher } from "./events.ts";
import { EquipmentStore } from "./store.ts";
import { dashboard, getHireProfile, proposalResult, refused, taskRecord, type PersonView } from "./ui.ts";
import {
  checkAndEscalatePhase1Sla,
  completeProvisioningPhase,
  proposeFromOutsideReply,
  reassignEquipmentTask,
  type ProvisioningPhase,
} from "./workflows/v3-phases.ts";
import {
  EQUIPMENT_APPROVER,
  EQUIPMENT_TECHNICIAN,
  advanceTaskStatus,
  fetchLiveTaskDetails,
  handleProvisioningOperation,
  hydrateMissingProfiles,
  proposeEquipmentWork,
  reconcileModuleTasks,
  signAndFileHandoverRecord,
  toggleRequestBlock,
  updateCourierFeedHealth,
  type ProposedTaskInput,
} from "./workflows/provisioning.ts";

export interface ModuleDeps {
  core?: CoreClient;
  signingKey?: SigningKey;
  signIn?: StewardSignIn;
  store?: EquipmentStore;
  applied?: AppliedOnce;
  moduleId?: string;
}

const VALID_FILTERS = new Set(["all", "attention", "waiting", "in_progress", "blocked", "ready", "completed"]);

/**
 * Composition root for POC 4 (Equipment Provisioning). Wires Steward auth,
 * webhook event handlers, inter-module RPC offers, and Next.js route handlers.
 */
export function createModule(deps: ModuleDeps = {}) {
  const coreUrl = optionalEnv("STEWARD_CORE_URL") || "https://sandbox.runsteward.ai";
  const issuer = optionalEnv("STEWARD_ISSUER") || "https://id.sandbox.runsteward.ai/realms/copilot";
  const redirectUri = optionalEnv("STEWARD_REDIRECT_URI", "http://localhost:8795/auth/callback");

  const core =
    deps.core ??
    new CoreClient(
      requireEnv("STEWARD_CORE_URL"),
      optionalEnv("STEWARD_SERVICE_TOKEN")
        ? new StaticToken(requireEnv("STEWARD_SERVICE_TOKEN"))
        : new ClientCredentials(requireEnv("STEWARD_ISSUER"), requireEnv("STEWARD_CLIENT_ID"), requireEnv("STEWARD_CLIENT_SECRET")),
    );

  const signingKey = deps.signingKey ?? SigningKey.fromBase64(requireEnv("STEWARD_SIGNING_KEY"));
  const moduleId = deps.moduleId ?? optionalEnv("STEWARD_MODULE_ID");
  const store = deps.store ?? new EquipmentStore();
  const applied = deps.applied ?? new AppliedOnce();

  const signIn =
    deps.signIn ??
    new StewardSignIn({
      issuer,
      clientId: optionalEnv("STEWARD_WEB_CLIENT_ID") || requireEnv("STEWARD_CLIENT_ID"),
      redirectUri,
      core: coreUrl,
    });
  const sessions = new StewardSessions(signIn);
  const receiver = new EventReceiver(signingKey);
  receiver.endsSessions(sessions);

  const auth = new StewardAuth<SignedIn>({
    signIn,
    sessions,
    personRoles: (business, person, viewer) => core.personRoles(business, person, viewer),
    rolesIn,
    createRefusal: (msg, code) => new SignInRefused(msg, code),
    redirectUri,
    defaultRedirectOrigin: "http://localhost:8795",
  });

  const peopleCache = new TtlCache<PersonView[]>();
  const moduleRolesCache = new TtlCache<Array<{ person: string; roles: string[] }>>();
  const rolesCache = new TtlCache<string[]>();
  const freeBusyCache = new TtlCache<string | undefined>();
  const tasksCache = new TtlCache<Array<{ id: string; status: string; assignee?: string; company?: string }>>();
  const catchUp = new CatchUpCoordinator(30_000);
  const telemetry = new PocTelemetry((opts) => new UsageTracker(opts));

  const ctx = {
    core,
    store,
    applied,
    signingKey,
    moduleId: moduleId || undefined,
    peopleCache,
    moduleRolesCache,
    tasksCache,
  };
  const dispatchEvent = buildEventDispatcher(ctx);
  const seenEventIds = new Set<string>();
  const steward = stewardHandlers(receiver, {
    onEvent: async (event) => {
      await dispatchEvent(event);
      const prefix = `${event.business}:`;
      if (event.type === "task.changed" || event.type === "proposal.decided" || event.type === "proposal_plan.decided") {
        tasksCache.invalidatePrefix(prefix);
      } else if (
        event.type === "module_roles.changed" ||
        event.type === "role.changed" ||
        event.type === "module.enabled" ||
        event.type === "module.disabled"
      ) {
        auth.invalidateBusinessRoles(event.business);
        moduleRolesCache.invalidatePrefix(prefix);
        rolesCache.invalidatePrefix(prefix);
        peopleCache.invalidatePrefix(prefix);
      } else if (event.type === "partner.ended") {
        auth.invalidateBusinessRoles(event.business);
        moduleRolesCache.invalidatePrefix(prefix);
        const grantId = typeof event.data?.grant_id === "string" ? event.data.grant_id : null;
        const personId = typeof event.data?.person === "string" ? event.data.person : undefined;
        if (grantId) await sessions.endPartner(event.business, grantId, personId).catch(() => 0);
      } else if (event.type === "business.purged") {
        auth.invalidateBusinessRoles(event.business);
        moduleRolesCache.invalidatePrefix(prefix);
        rolesCache.invalidatePrefix(prefix);
        peopleCache.invalidatePrefix(prefix);
        tasksCache.invalidatePrefix(prefix);
        freeBusyCache.invalidatePrefix(prefix);
      }
    },
    onOperation: (call) => handleProvisioningOperation(ctx, call),
  });

  const pickDefault = (businesses: Parameters<EquipmentStore["pickDefaultBusiness"]>[0]) =>
    store.pickDefaultBusiness(businesses);
  const isReadOnly = (business: string) => store.isReadOnly(business);
  const refusedHtml = (err: unknown) =>
    toRefusedResponse(err, refused, "You cannot use Equipment Provisioning in this business.", "POC4");

  async function signin(request?: Request): Promise<Response> {
    return auth.startSignIn(request);
  }

  async function callback(request: Request): Promise<Response> {
    try {
      return await auth.completeCallback(request, pickDefault, ["/records/", "/"]);
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function site(request: Request): Promise<Response> {
    const startMs = Date.now();
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const member = session.check.businesses.find((item) => item.business === business);
      const roleList = await auth.currentRoles(business, session);
      const approver = roleList.includes(EQUIPMENT_APPROVER);
      const technician = roleList.includes(EQUIPMENT_TECHNICIAN);

      await catchUp.ensureFresh(business, () =>
        catchUpBusinessEvents(
          (after) => core.events(business, after, 50),
          async () => (await store.getMeta(business)).lastSeq,
          async (seq) => { await store.patchMeta(business, { lastSeq: seq }); },
          seenEventIds,
          (env) => dispatchEvent(env as Parameters<typeof dispatchEvent>[0]),
        ),
      );

      const today = new Date().toISOString().slice(0, 10);
      const partner = isPartnerMember(member);
      const signOnActive = Boolean(member?.sign_on?.active);
      const [peopleResult, roleHolders, requests, dirRoles, busySummary, meta, usageSummary] = await Promise.all([
        !partner
          ? peopleCache
              .getOrLoad(`${business}:people`, 60_000, () =>
                core.people(business, session.accessToken).then((l) => l.people.map((p) => ({ id: p.id, name: p.name }))),
              )
              .catch(() => [] as PersonView[])
          : Promise.resolve([] as PersonView[]),
        moduleRolesCache
          .getOrLoad(`${business}:moduleRoles`, 45_000, () =>
            core.moduleRoles(business, { viewer: session.accessToken }).then((r) => r.people),
          )
          .catch(() => [] as Array<{ person: string; roles: string[] }>),
        reconcileModuleTasks(ctx, business, session.accessToken),
        !partner
          ? rolesCache
              .getOrLoad(`${business}:roles`, 60_000, () =>
                core.roles(business, session.accessToken).then((r) => r.roles.map((role) => role.name)),
              )
              .catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        !partner && signOnActive
          ? freeBusyCache
              .getOrLoad(`${business}:fb:${session.check.person}:${today}`, 30_000, () =>
                summarizeTodayAvailability((from, to) => core.freeBusy(business, from, to, session.accessToken)),
              )
              .catch(() => undefined)
          : Promise.resolve(undefined),
        store.getMeta(business),
        telemetry.summary(core, business),
      ]);

      const people: PersonView[] = [...peopleResult];
      const technicianIds = new Set(
        roleHolders.filter((p) => p.roles.includes(EQUIPMENT_TECHNICIAN)).map((p) => p.person),
      );
      if (technician && session.check.person) technicianIds.add(session.check.person);

      let technicians = people.filter((p) => technicianIds.has(p.id));
      if (technicians.length === 0 && technician && session.check.person) {
        technicians = [{ id: session.check.person, name: session.check.name || "Mohamed Ibrahim" }];
      }

      const url = new URL(request.url);
      const requestedFilter = url.searchParams.get("filter") || "all";
      const filter = VALID_FILTERS.has(requestedFilter) ? requestedFilter : "all";

      const visibleRequests = (
        approver && !partner
          ? [...requests.values()]
          : technician
            ? [...requests.values()].filter((item) => item.planSteps?.some((step) => step.assignee === session.check.person))
            : []
      ).sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));

      if (!partner) {
        await hydrateMissingProfiles(ctx, business, session.accessToken, visibleRequests, getHireProfile).catch(() => undefined);
      }

      const viewerPerson = people.find((p) => p.id === session.check.person);
      const viewerName =
        viewerPerson?.name ||
        session.check.name ||
        (approver && technician ? "IT Approver & Technician" : approver ? "Equipment Approver" : technician ? "Equipment Technician" : "IT Specialist");

      return htmlResponse(
        dashboard(
          business,
          member?.name || business,
          normalizeBusinesses(session.check.businesses),
          visibleRequests,
          technicians,
          approver && !partner,
          technician,
          session.check.person,
          filter,
          url.searchParams.get("notice") || undefined,
          viewerName,
          dirRoles,
          busySummary,
          meta.readOnly,
          { isPartner: partner, feedState: meta.feedState, usage: usageSummary },
        ),
        200,
        `total;dur=${Date.now() - startMs}`,
      );
    } catch (error) {
      return refusedHtml(error);
    }
  }

  function propose(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to propose IT work.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "An Equipment Approver must propose the IT task", isReadOnly },
      async ({ form, session, business, roles }) => {
        const requestId = String(form.get("request") || "");
        const item = (await store.requestsFor(business)).get(requestId);
        const pkgSpec = getPackageSpec(item?.package);
        const primaryAssignee = String(form.get("primary_assignee") || "");
        const selectedKeys = new Set(form.getAll("deliverable").map((v) => String(v)));

        const selectedTasks: ProposedTaskInput[] = pkgSpec.deliverables
          .filter((d) => selectedKeys.has(d.key))
          .map((d) => ({
            label: d.label,
            description: d.description,
            minutes: d.minutes,
            assignee: String(form.get(`assignee_${d.key}`) || "") || primaryAssignee,
          }));

        // Support legacy 3-dropdown callers cleanly if present
        if (selectedTasks.length === 0 && form.get("equipment_assignee")) {
          const fallbackAssignees = [
            String(form.get("equipment_assignee") || ""),
            String(form.get("access_assignee") || ""),
            String(form.get("handover_assignee") || ""),
          ];
          pkgSpec.deliverables.forEach((d, idx) => {
            selectedTasks.push({
              label: d.label,
              description: d.description,
              minutes: d.minutes,
              assignee: fallbackAssignees[idx] || fallbackAssignees[0] || "",
            });
          });
        }

        const res = await proposeEquipmentWork(ctx, session, business, roles, requestId, selectedTasks);
        telemetry.track("equipment_proposed", session.check.person);
        return redirectHome(
          business,
          `${res.count} IT task${res.count === 1 ? "" : "s"} sent to Steward (${res.id}) for owner approval.`,
        );
      },
    );
  }

  function block(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update equipment blocker.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "An Equipment Approver must update the equipment status", isReadOnly },
      async ({ form, session, business }) => {
        const outcome = await toggleRequestBlock(
          ctx,
          session,
          business,
          String(form.get("request") || ""),
          String(form.get("action") || ""),
          String(form.get("reason") || ""),
        );
        return redirectHome(business, outcome === "blocked" ? "Equipment request marked blocked." : "Blocker cleared.", { filter: "all" });
      },
    );
  }

  function taskStatus(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update Steward task status.",
      "POC4",
      { requiredRole: EQUIPMENT_TECHNICIAN, roleErrorMessage: "Only the assigned Equipment Technician can advance this task", isReadOnly },
      async ({ form, session, business }) => {
        const status = String(form.get("status") || "");
        await advanceTaskStatus(
          ctx,
          session,
          business,
          String(form.get("request") || ""),
          String(form.get("task") || ""),
          status,
        );
        telemetry.track("equipment_task_updated", session.check.person);
        return redirectHome(business, "Task status updated in Steward.");
      },
    );
  }

  function fileHandover(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to file handover receipt.",
      "POC4",
      { isReadOnly },
      async ({ form, session, business, roles }) => {
        if (!roles.includes(EQUIPMENT_APPROVER) && !roles.includes(EQUIPMENT_TECHNICIAN)) {
          throw new SignInRefused("An Equipment Approver or Technician must sign the handover receipt.", "role_required");
        }
        const requestId = String(form.get("request") || "");
        const filed = await signAndFileHandoverRecord(ctx, session, business, requestId, {
          assetTag: String(form.get("asset_tag") || ""),
          handoverNote: String(form.get("handover_note") || ""),
        });
        telemetry.track("handover_filed", session.check.person);
        if (String(form.get("return_to") || "") === "record") {
          return new Response(null, {
            status: 303,
            headers: {
              location: `/records/equipment-${encodeURIComponent(requestId)}?business=${encodeURIComponent(business)}`,
            },
          });
        }
        return redirectHome(business, `Handover receipt signed and filed to Steward Records (${filed.id}).`);
      },
    );
  }

  function feedStatus(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update Courier/MDM feed state.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "An Equipment Approver must update feed status", isReadOnly },
      async ({ form, session, business }) => {
        const nextState = await updateCourierFeedHealth(ctx, session, business, String(form.get("state") || ""));
        return redirectHome(business, `Courier/MDM feed state reported to Steward: ${nextState}.`);
      },
    );
  }

  async function record(request: Request, recordRef: string): Promise<Response> {
    try {
      const session = await auth.requireSession(request);
      const url = new URL(request.url);
      const queryBusiness = url.searchParams.get("business") || undefined;
      const allowedBusinesses = session.check.businesses.map((b) => b.business);
      const matched = await store.findRecord(recordRef, allowedBusinesses, queryBusiness);
      if (!matched) {
        throw new SignInRefused("This equipment task record does not exist", "not_found");
      }

      const roles = await auth.currentRoles(matched.business, session);
      const approver = roles.includes(EQUIPMENT_APPROVER);
      const technician = roles.includes(EQUIPMENT_TECHNICIAN);
      if (!approver && !technician) {
        throw new SignInRefused("You need an Equipment Provisioning role to view this task record", "role_required");
      }
      if (!approver && !matched.item.planSteps?.some((step) => step.assignee === session.check.person)) {
        throw new SignInRefused("This equipment task record is not assigned to you", "not_assignee");
      }

      const member = session.check.businesses.find((item) => item.business === matched.business);
      const liveDetails = await fetchLiveTaskDetails(ctx, matched.business, matched.item, session.accessToken);
      return htmlResponse(taskRecord(matched.business, member?.name || matched.business, matched.item, liveDetails, session.check.name || "IT Team"));
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function advancePhase(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to advance provisioning phase.",
      "POC4",
      { requiredRole: EQUIPMENT_TECHNICIAN, roleErrorMessage: "Equipment Technician role is required", isReadOnly },
      async ({ form, business }) => {
        const reqId = String(form.get("request") || "");
        const phase = String(form.get("phase") || "order") as ProvisioningPhase;
        const result = await store.updateBusiness(business, (requests) => {
          const item = requests.get(reqId);
          if (!item) return { ok: false, error: "Request not found" };
          const res = completeProvisioningPhase(item, phase);
          if (res.ok) {
            item.updatedAt = new Date().toISOString();
            item.activity.push(makeActivity(`Completed provisioning phase: ${phase}`, "success"));
          }
          return res;
        });
        return redirectHome(business, result.ok ? `Phase '${phase}' completed.` : result.error || "Phase update skipped.");
      },
    );
  }

  async function reassignTask(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to reassign equipment task.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "Equipment Approver role is required", isReadOnly },
      async ({ form, session, business }) => {
        const reqId = String(form.get("request") || "");
        const assignee = String(form.get("assignee") || "");
        if (!assignee) return redirectHome(business, "Choose a technician to reassign.");
        const item = (await store.requestsFor(business)).get(reqId);
        if (!item?.task) return redirectHome(business, "No active task to reassign.");
        await reassignEquipmentTask(
          {
            updateTaskStatus: (b, t, body) =>
              core.updateTaskStatus(
                b,
                t,
                (body.status || "active") as Parameters<typeof core.updateTaskStatus>[2],
                session.accessToken,
              ),
            notifyMember: (b, body) =>
              core.notifyMember(b, body as unknown as Parameters<typeof core.notifyMember>[1]) as Promise<{ id: string }>,
            withdrawNotice: (b, body) => core.withdrawNotice(b, body.id),
          },
          business,
          item,
          assignee,
        );
        await store.updateBusiness(business, (requests) => {
          const target = requests.get(reqId);
          if (!target) return;
          target.assignee = assignee;
          target.notices = item.notices;
          target.updatedAt = new Date().toISOString();
          target.activity.push(makeActivity(`Reassigned task to ${assignee}`, "info"));
        });
        return redirectHome(business, `Reassigned ${item.key} task and updated technician notice.`);
      },
    );
  }

  async function escalateSla(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to escalate Phase-1 SLA.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "Equipment Approver role is required", isReadOnly },
      async ({ form, session, business }) => {
        const reqId = String(form.get("request") || "");
        const item = (await store.requestsFor(business)).get(reqId);
        if (!item) return redirectHome(business, "Request not found.");
        const sent = await checkAndEscalatePhase1Sla(
          {
            notifyMember: (b, body) =>
              core.notifyMember(b, body as unknown as Parameters<typeof core.notifyMember>[1]) as Promise<{ id: string }>,
            withdrawNotice: (b, body) => core.withdrawNotice(b, body.id),
            createBoardPost: (b, body) => core.boardPost(b, body as unknown as Parameters<typeof core.boardPost>[1]),
          },
          business,
          item,
          session.check.person,
          Date.now() + 25 * 60 * 60 * 1000,
        );
        if (sent) {
          await store.updateBusiness(business, (requests) => {
            const target = requests.get(reqId);
            if (!target) return;
            target.phase1EscalatedAt = item.phase1EscalatedAt;
            target.notices = item.notices;
            target.activity.push(makeActivity("Escalated Phase-1 SLA to IT Lead", "warning"));
          });
        }
        return redirectHome(business, sent ? `SLA escalation notice & Board post sent for ${item.key}.` : `${item.key} already escalated or past Order phase.`);
      },
    );
  }

  async function proposeOutside(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to create proposal from external relay.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "Equipment Approver role is required", isReadOnly },
      async ({ form, session, business }) => {
        const reqId = String(form.get("request") || "");
        const item = (await store.requestsFor(business)).get(reqId);
        if (!item) return redirectHome(business, "Request not found.");
        const assignee = item.assignee || session.check.person;
        const res = await proposeFromOutsideReply(
          {
            createProposal: (b, body) =>
              core.propose(b, body as unknown as Parameters<typeof core.propose>[1], session.accessToken) as Promise<{ id: string }>,
          },
          business,
          item,
          {
            assignee,
            outsideSendId: `mos_demo_${item.id}`,
            outsideMessageN: 1,
            replyParts: [`Courier dispatch confirmed for ${item.key}`, `Target date ${item.neededOn}`],
          },
        ).catch(() => null);
        if (res?.proposalId) {
          await store.updateBusiness(business, (requests) => {
            const target = requests.get(reqId);
            if (!target) return;
            target.outsideProposalId = res.proposalId;
            target.activity.push(makeActivity(`Proposed task from external relay (${res.proposalId})`, "info"));
          });
        }
        return redirectHome(
          business,
          res?.proposalId
            ? `Human-gated proposal ${res.proposalId} queued from external relay.`
            : `External relay proposal requires a live outside_send ID in Steward.`,
        );
      },
    );
  }

  async function aiDraftSpec(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to draft IT specification with Steward AI.",
      "POC4",
      { requiredRole: EQUIPMENT_APPROVER, roleErrorMessage: "Equipment Approver role is required", isReadOnly },
      async ({ form, session, business }) => {
        const reqId = String(form.get("request") || "");
        const item = (await store.requestsFor(business)).get(reqId);
        if (!item) return redirectHome(business, "Request not found.");
        let draftError: string | undefined;
        let draftTitle: string | undefined;
        try {
          const res = await runStructuredAiStep<{ title: string; description: string; acceptanceCriteria: string[] }>(
            {
              completeAi: (b, body) =>
                core.complete(
                  b,
                  body as unknown as Parameters<typeof core.complete>[1],
                  session.accessToken,
                ) as unknown as Promise<{ output: unknown; cost_micro_usd?: number }>,
            },
            business,
            {
              step: "draft_it_spec",
              systemInstruction: "Generate an IT hardware provisioning task title, description, and acceptance criteria.",
              untrustedInput: `Request ${item.key} · Package ${item.package} · Needed ${item.neededOn}`,
              outputSchema: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  description: { type: "string" },
                  acceptanceCriteria: { type: "array", items: { type: "string" } },
                },
                required: ["title", "description", "acceptanceCriteria"],
              },
            },
          );
          draftTitle = res.output?.title;
        } catch (err) {
          draftError = err instanceof Error ? err.message : String(err);
        }

        await store.updateBusiness(business, (requests) => {
          const target = requests.get(reqId);
          if (!target) return;
          if (draftTitle) {
            target.aiDraftTitle = draftTitle;
            delete target.aiDraftError;
            target.activity.push(makeActivity(`AI drafted IT spec: ${draftTitle}`, "success"));
          } else if (draftError) {
            target.aiDraftError = draftError;
            target.activity.push(makeActivity(`Steward AI Gateway notice: ${draftError}`, "warning"));
          }
        });
        return redirectHome(
          business,
          draftError
            ? `Steward AI Gateway notice for ${item.key}: ${draftError}`
            : `AI drafted IT spec for ${item.key}: ${draftTitle || "Ready"}.`,
        );
      },
    );
  }

  async function logout(): Promise<Response> {
    return auth.logout();
  }

  return { steward, signin, callback, site, propose, block, taskStatus, fileHandover, feedStatus, record, advancePhase, reassignTask, escalateSla, proposeOutside, aiDraftSpec, logout };
}

let instance: ReturnType<typeof createModule> | null = null;
export function handlers() {
  if (!instance) instance = createModule();
  return instance;
}
