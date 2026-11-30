import {
  ClientCredentials,
  CoreClient,
  EventReceiver,
  PageNotFound,
  SignInRefused,
  SigningKey,
  StaticToken,
  StewardSessions,
  StewardSignIn,
  rolesIn,
  stewardHandlers,
  type SignedIn,
  type SignedPage,
} from "@pente-ai-inc/module-sdk";
import { UsageTracker } from "@pente-ai-inc/module-sdk/usage";
import { StewardAuth, normalizeBusinesses } from "../../shared/auth.ts";
import { TtlCache } from "../../shared/cache.ts";
import { summarizeTodayAvailability } from "../../shared/calendar.ts";
import { optionalEnv, requireEnv } from "../../shared/config.ts";
import { htmlResponse, redirectHome, toRefusedResponse, withAuthorizedForm } from "../../shared/http.ts";
import { makeActivity } from "../../shared/store.ts";
import { CatchUpCoordinator, catchUpBusinessEvents } from "../../shared/lifecycle.ts";
import { getPackageSpec } from "../../shared/packages.ts";
import { PocTelemetry, type UsageSummary } from "../../shared/telemetry.ts";
import { reconcileLocalEquipmentStates } from "./dev-fallback.ts";
import { buildEventDispatcher } from "./events.ts";
import { OnboardingStore } from "./store.ts";
import { buildComplianceAuditCsv, renderComplianceRecordsPage } from "./records-ui.ts";
import { renderComplianceDocumentHtml, type ComplianceDocKind } from "./compliance-docs.ts";
import { askFragmentHtml, dashboard, getHireProfile, guestPortalPage, refused, registerHireProfile, type PersonView, type ProjectOption } from "./ui.ts";
import { linkCaseToProject, sendReadinessAsk, withdrawReadinessAsk } from "./workflows/asks.ts";
import { inviteGuestForCase, loadGuestPortalData, revokeGuestForCase } from "./workflows/guest-portal.ts";
import {
  applyAiPipelineToCase,
  buildUsageCsv,
  checkManagerFreeBusyConflict,
  postCaseMilestone,
  processOffboardExit,
  routeCaseByOrg,
  runFourStageAiIntake,
} from "./workflows/v3-pipeline.ts";
import {
  ONBOARDING_ROLE,
  analyzeCaseWithAi,
  completeOnboardingCase,
  createNewHireHandoff,
  dispatchCourierRelay,
  draftWelcomeMessage,
  refreshWelcomeDraftStatuses,
  selectCaseReviewer,
  sendRevisionToIt,
} from "./workflows/onboarding.ts";

export interface ModuleDeps {
  core?: CoreClient;
  signingKey?: SigningKey;
  signIn?: StewardSignIn;
  store?: OnboardingStore;
  moduleId?: string;
}

const VALID_FILTERS = new Set(["all", "attention", "waiting", "in_progress", "blocked", "ready", "completed", "cancelled", "revision_requested"]);

/**
 * Composition root for POC 3 (Onboarding Coordinator). Wires Steward auth,
 * webhook event handlers, and Next.js route handlers.
 */
export function createModule(deps: ModuleDeps = {}) {
  const coreUrl = optionalEnv("STEWARD_CORE_URL") || "https://sandbox.runsteward.ai";
  const issuer = optionalEnv("STEWARD_ISSUER") || "https://id.sandbox.runsteward.ai/realms/copilot";
  const redirectUri = optionalEnv("STEWARD_REDIRECT_URI", "http://localhost:8794/auth/callback");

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
  const store = deps.store ?? new OnboardingStore();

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
    defaultRedirectOrigin: "http://localhost:8794",
  });

  const peopleCache = new TtlCache<PersonView[]>();
  const linesCache = new TtlCache<Array<{ report: string; manager: string }>>();
  const unitsCache = new TtlCache<string[]>();
  const projectsCache = new TtlCache<ProjectOption[]>();
  const clientSharesCache = new TtlCache<Array<{ project: string; client: string; revoked_at?: string | null }>>();
  const freeBusyCache = new TtlCache<string | undefined>();
  const catchUp = new CatchUpCoordinator(30_000);
  const telemetry = new PocTelemetry((opts) => new UsageTracker(opts));

  const ctx = { core, store, signingKey, moduleId: moduleId || undefined, peopleCache };
  const dispatchEvent = buildEventDispatcher(ctx);
  const seenEventIds = new Set<string>();

  /** Renders signed Steward Ask fragments (`ask-fragment/<caseId>`) even when main UI uses linked mode. */
  async function renderAskPage(page: SignedPage): Promise<string> {
    const match = page.path.match(/^ask-fragment\/([^/]+)$/);
    if (!match) throw new PageNotFound("Unknown page");
    const caseId = match[1]!;

    const cases = await reconcileLocalEquipmentStates(store, page.business);
    const item = cases.get(caseId);
    if (!item) throw new PageNotFound("Onboarding case not found");

    let authorized = item.reviewer === page.viewerId || item.handoffOwner === page.viewerId;
    if (!authorized && item.askId) {
      const liveAsk = await core.getAsk(page.business, item.askId).catch(() => null);
      if (liveAsk?.to === page.viewerId) authorized = true;
    }
    if (!authorized) {
      const holders = await core.moduleRoles(page.business).catch(() => null);
      if (holders?.people.some((p) => p.person === page.viewerId && p.roles.includes(ONBOARDING_ROLE))) {
        authorized = true;
      }
    }
    if (!authorized) throw new PageNotFound("Not authorized for this ask fragment");

    const [contactObj, peopleList, projectObj] = await Promise.all([
      item.isDemo ? Promise.resolve(null) : core.contact(page.business, item.contact, item.grant || page.viewer).catch(() => null),
      peopleCache
        .getOrLoad(`${page.business}:people`, 60_000, () =>
          core.people(page.business, page.viewer).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))),
        )
        .catch(() => [] as PersonView[]),
      item.projectId && !item.projectTitle ? core.project(page.business, item.projectId).catch(() => null) : Promise.resolve(null),
    ]);

    if (contactObj?.name) {
      const existing = getHireProfile(item.contact, item.package);
      const pkgSpec = getPackageSpec(item.package);
      const avatar = contactObj.name.trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";
      registerHireProfile(item.contact, {
        name: contactObj.name,
        role: existing.name !== "New Hire" ? existing.role : contactObj.title || "New Hire",
        department: existing.name !== "New Hire" ? existing.department : pkgSpec.label,
        hardware: pkgSpec.hardware,
        avatar,
      });
    }

    const reviewerName =
      (item.reviewer ? peopleList.find((p) => p.id === item.reviewer)?.name : undefined) || item.reviewerName;
    const draftMap = await refreshWelcomeDraftStatuses(ctx, page.business, [item]).catch(
      () => new Map<string, "awaiting_approval" | "sent" | "discarded">(),
    );

    const { assignment: _a, grant: _g, handoffOwner: _h, ...caseView } = item;
    return askFragmentHtml({
      ...caseView,
      reviewerName,
      welcomeDraftStatus: draftMap.get(item.id) ?? item.welcomeDraftStatus,
      projectKey: projectObj?.key_prefix || item.projectKey,
      projectTitle: projectObj?.name || item.projectTitle,
    });
  }

  const steward = stewardHandlers(receiver, {
    renderPage: renderAskPage,
    onEvent: async (event) => {
      await dispatchEvent(event);
      const prefix = `${event.business}:`;
      if (event.type === "module_roles.changed" || event.type === "role.changed" || event.type === "module.enabled" || event.type === "module.disabled") {
        auth.invalidateBusinessRoles(event.business);
        peopleCache.invalidatePrefix(prefix);
        unitsCache.invalidatePrefix(prefix);
      } else if (event.type === "reporting_line.changed") {
        linesCache.invalidatePrefix(prefix);
      } else if (event.type === "project.changed") {
        projectsCache.invalidatePrefix(prefix);
      } else if (event.type === "client_share.changed") {
        clientSharesCache.invalidatePrefix(prefix);
      } else if (event.type === "business.purged") {
        auth.invalidateBusinessRoles(event.business);
        peopleCache.invalidatePrefix(prefix);
        linesCache.invalidatePrefix(prefix);
        unitsCache.invalidatePrefix(prefix);
        projectsCache.invalidatePrefix(prefix);
        clientSharesCache.invalidatePrefix(prefix);
        freeBusyCache.invalidatePrefix(prefix);
      }
    },
  });
  const pickDefault = (businesses: Parameters<OnboardingStore["pickDefaultBusiness"]>[0]) =>
    store.pickDefaultBusiness(businesses);
  const isReadOnly = (business: string) => store.isReadOnly(business);
  const refusedHtml = (err: unknown) =>
    toRefusedResponse(err, refused, "You cannot use Onboarding Coordinator in this business.", "POC3");

  async function signin(): Promise<Response> {
    return auth.startSignIn();
  }

  async function callback(request: Request): Promise<Response> {
    try {
      return await auth.completeCallback(request, pickDefault, ["/"]);
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function site(request: Request): Promise<Response> {
    const startMs = Date.now();
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const member = session.check.businesses.find((item) => item.business === business);
      if (member?.role === "guest" && member.guest?.scope) {
        return guestPortal(request, member.guest.scope);
      }
      const roles = await auth.currentRoles(business, session);
      const canViewCases = roles.includes(ONBOARDING_ROLE);

      if (canViewCases) {
        await catchUp.ensureFresh(business, () =>
          catchUpBusinessEvents(
            (after) => core.events(business, after, 50),
            async () => (await store.getMeta(business)).lastSeq,
            async (seq) => { await store.patchMeta(business, { lastSeq: seq }); },
            seenEventIds,
            (env) => dispatchEvent(env as Parameters<typeof dispatchEvent>[0]),
          ),
        );
      }

      const [storedCases, meta] = await Promise.all([
        canViewCases ? reconcileLocalEquipmentStates(store, business).then((m) => [...m.values()]) : Promise.resolve([]),
        store.getMeta(business),
      ]);
      const today = new Date().toISOString().slice(0, 10);
      const signOnActive = Boolean(member?.sign_on?.active);
      const casesForEmailLookup = canViewCases ? storedCases.filter((c) => !c.isDemo && !c.guestKeyId && !c.completed) : [];
      const [peopleResult, lines, draftStatuses, orgUnits, busySummary, projects, clientShares, usageSummary, contactEmailPairs] = canViewCases
        ? await Promise.all([
            peopleCache
              .getOrLoad(`${business}:people`, 60_000, () =>
                core.people(business, session.accessToken).then((r) => r.people.map((p) => ({ id: p.id, name: p.name }))),
              )
              .catch(() => [] as PersonView[]),
            linesCache
              .getOrLoad(`${business}:lines:${today}`, 60_000, () => core.reportingLinesOn(business, today))
              .catch(() => [] as Array<{ report: string; manager: string }>),
            refreshWelcomeDraftStatuses(ctx, business, storedCases),
            unitsCache
              .getOrLoad(`${business}:units`, 60_000, () =>
                core.units(business, session.accessToken).then((r) => r.units.map((u) => u.name)),
              )
              .catch(() => [] as string[]),
            signOnActive
              ? freeBusyCache
                  .getOrLoad(`${business}:fb:${session.check.person}:${today}`, 30_000, () =>
                    summarizeTodayAvailability((from, to) => core.freeBusy(business, from, to, session.accessToken)),
                  )
                  .catch(() => undefined)
              : Promise.resolve(undefined),
            projectsCache
              .getOrLoad(`${business}:projects`, 45_000, () =>
                core.projects(business).then((r) =>
                  r.projects.map((p): ProjectOption => ({
                    id: p.id,
                    name: p.name,
                    key_prefix: p.key_prefix,
                    archived_at: p.archived_at ?? null,
                    owner: p.owner,
                  })),
                ),
              )
              .catch(() => [] as ProjectOption[]),
            clientSharesCache
              .getOrLoad(`${business}:clientShares`, 45_000, () =>
                core
                  .clientShares(business)
                  .then((r) => r.shares.map((s) => ({ project: s.project, client: s.client, revoked_at: s.revoked_at ?? null }))),
              )
              .catch(() => [] as Array<{ project: string; client: string; revoked_at?: string | null }>),
            telemetry.summary(core, business),
            Promise.all(
              casesForEmailLookup.map(async (c): Promise<[string, string | undefined]> => {
                const contactObj = await core.contact(business, c.contact, c.grant || session.accessToken).catch(() => null);
                const ch =
                  contactObj?.channels?.find((x) => x.kind === "email" && x.verified) ||
                  contactObj?.channels?.find((x) => x.kind === "email");
                return [c.id, ch?.value];
              }),
            ),
          ])
        : [
            [],
            [],
            new Map<string, "awaiting_approval" | "sent" | "discarded">(),
            [] as string[],
            undefined,
            [] as ProjectOption[],
            [] as Array<{ project: string; client: string; revoked_at?: string | null }>,
            undefined as UsageSummary | undefined,
            [] as Array<[string, string | undefined]>,
          ];
      const people: PersonView[] = [...peopleResult];
      if (people.length === 0 && session.check.person) {
        people.push({ id: session.check.person, name: session.check.name || "Mohamed Ibrahim" });
      }

      const peopleById = new Map(people.map((person) => [person.id, person.name]));
      const managerFor = new Map(lines.map((line) => [line.report, line.manager]));
      const emailByCaseId = new Map(contactEmailPairs);
      const activeProject =
        projects.find((p) => p.id === meta.defaultProjectId) ||
        projects[0] ||
        undefined;
      const sharedClientCount = (
        activeProject
          ? clientShares.filter((s) => s.project === activeProject.id && !s.revoked_at)
          : clientShares.filter((s) => !s.revoked_at)
      ).length;

      const visible = storedCases
        .map(({ assignment, grant, handoffOwner, reviewer, ...view }) => ({
          ...view,
          welcomeDraftStatus: draftStatuses.get(view.id) ?? view.welcomeDraftStatus,
          reviewer,
          reviewerName: reviewer ? peopleById.get(reviewer) || (reviewer === session.check.person ? (session.check.name || "Mohamed Ibrahim") : reviewer) : undefined,
          suggestedManager: handoffOwner ? managerFor.get(handoffOwner) : undefined,
          suggestedManagerName: handoffOwner && managerFor.get(handoffOwner) ? peopleById.get(managerFor.get(handoffOwner)!) : undefined,
          suggestedEmail: emailByCaseId.get(view.id),
        }))
        .sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));

      const url = new URL(request.url);
      const requestedFilter = url.searchParams.get("filter") || "all";
      const filter = VALID_FILTERS.has(requestedFilter) ? requestedFilter : "all";
      const activeProjects = projects.filter((p) => !p.archived_at);
      const programFilter = url.searchParams.get("program") || "all";
      const programStats = projects
        .filter((p) => !p.archived_at || visible.some((c) => c.projectId === p.id))
        .map((p) => {
          const matching = visible.filter((c) => c.projectId === p.id);
          const base = p.key_prefix ? `${p.key_prefix} · ${p.name}` : p.name;
          return {
            id: p.id,
            label: p.archived_at ? `${base} (Archived)` : base,
            total: matching.length,
            ready: matching.filter((c) => c.state === "ready" || c.completed).length,
          };
        });
      const programScoped = programFilter !== "all" ? visible.filter((c) => c.projectId === programFilter) : visible;
      const viewerName = session.check.person ? (peopleById.get(session.check.person) || session.check.name) : session.check.name;

      return htmlResponse(
        dashboard(
          business,
          member?.name || business,
          normalizeBusinesses(session.check.businesses),
          programScoped,
          people,
          canViewCases,
          filter,
          url.searchParams.get("notice") || undefined,
          viewerName,
          orgUnits,
          busySummary,
          meta.readOnly,
          activeProjects,
          activeProject?.id,
          { sharedClientCount, usage: usageSummary, programFilter, programStats, totalAllCount: visible.length },
        ),
        200,
        `total;dur=${Date.now() - startMs}`,
      );
    } catch (error) {
      return refusedHtml(error);
    }
  }

  function draftWelcome(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to create welcome draft.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must prepare the welcome draft", isReadOnly },
      async ({ form, session, business }) => {
        const name = await draftWelcomeMessage(ctx, session, business, String(form.get("case") || ""));
        telemetry.track("welcome_drafted", session.check.person);
        return redirectHome(business, `Welcome email draft created for ${name}. Queued in Steward awaiting human approval.`);
      },
    );
  }

  function selectReviewer(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update review route.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must choose the review route", isReadOnly },
      async ({ form, session, business }) => {
        await selectCaseReviewer(ctx, session, business, String(form.get("case") || ""), String(form.get("reviewer") || ""));
        return redirectHome(business, "Onboarding review route updated.");
      },
    );
  }

  function newHire(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to start new-hire onboarding.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must create new hires", isReadOnly },
      async ({ form, session, business }) => {
        const name = await createNewHireHandoff(ctx, session, business, {
          name: String(form.get("name") || ""),
          role: String(form.get("role") || "Software Engineer"),
          department: String(form.get("department") || "Engineering"),
          packageType: String(form.get("package") || "standard"),
          neededOn: String(form.get("needed_on") || ""),
        });
        return redirectHome(business, `New hire ${name} handed over. Equipment request opened for IT!`);
      },
    );
  }

  function inviteGuest(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to invite Pre-Day-1 guest.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must invite guests", isReadOnly },
      async ({ form, session, business }) => {
        await inviteGuestForCase(
          ctx,
          session,
          business,
          String(form.get("case") || ""),
          String(form.get("email") || ""),
          String(form.get("name") || ""),
        );
        return redirectHome(business, "Pre-Day-1 guest portal invitation requested in Steward.");
      },
    );
  }

  function revokeGuest(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to revoke guest key.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must revoke guest access", isReadOnly },
      async ({ form, session, business }) => {
        await revokeGuestForCase(ctx, session, business, String(form.get("case") || ""));
        return redirectHome(business, "Pre-Day-1 guest access revoked.");
      },
    );
  }

  async function guestPortal(request: Request, caseId: string): Promise<Response> {
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const member = session.check.businesses.find((item) => item.business === business);
      const { item, helpers, activeKeyStatus } = await loadGuestPortalData(ctx, session, business, caseId, ONBOARDING_ROLE);
      return htmlResponse(guestPortalPage(business, member?.name || business, item, helpers, activeKeyStatus));
    } catch (error) {
      return refusedHtml(error);
    }
  }

  function linkProject(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to link Steward project.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must link projects", isReadOnly },
      async ({ form, session, business }) => {
        const { projectKey } = await linkCaseToProject(ctx, session, business, String(form.get("case") || ""), String(form.get("project") || ""));
        return redirectHome(business, `Linked onboarding case to project ${projectKey}.`);
      },
    );
  }

  function askReadiness(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to send Day-1 sign-off ask.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must send Day-1 sign-off asks", isReadOnly },
      async ({ form, session, business }) => {
        const meta = await store.getMeta(business);
        const { askId } = await sendReadinessAsk(
          ctx,
          session,
          business,
          String(form.get("case") || ""),
          String(form.get("project") || "") || meta.defaultProjectId,
        );
        return redirectHome(business, `Day-1 sign-off ask (${askId}) sent to manager's Steward Out-Tray.`);
      },
    );
  }

  function selectProgram(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update Hiring Program.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must select the Hiring Program", isReadOnly },
      async ({ form, business }) => {
        const projectId = String(form.get("project") || "").trim();
        await store.patchMeta(business, { defaultProjectId: projectId || undefined });
        return redirectHome(business, "Active Hiring Program updated.");
      },
    );
  }

  function completeOnboarding(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to complete onboarding handoff.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must close onboarding cases", isReadOnly },
      async ({ form, session, business }) => {
        const name = await completeOnboardingCase(ctx, session, business, String(form.get("case") || ""));
        telemetry.track("onboarding_completed", session.check.person);
        return redirectHome(business, `Onboarding completed and closed for ${name}.`);
      },
    );
  }

  function withdrawAskAction(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to withdraw readiness ask.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must manage asks", isReadOnly },
      async ({ form, session, business }) => {
        await withdrawReadinessAsk(ctx, business, String(form.get("case") || ""));
        telemetry.track("ask_withdrawn", session.check.person);
        return redirectHome(business, "Pending readiness ask withdrawn.");
      },
    );
  }

  function aiRecommend(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to run Steward AI intake recommendation.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must run AI intake analysis", isReadOnly },
      async ({ form, session, business }) => {
        const pkgLabel = await analyzeCaseWithAi(ctx, session, business, String(form.get("case") || ""));
        telemetry.track("ai_analyzed", session.check.person);
        return redirectHome(business, `Steward AI analyzed intake and recommended ${pkgLabel}.`);
      },
    );
  }

  function amendEquipment(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to send hardware revision to IT.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must send revisions to IT", isReadOnly },
      async ({ form, session, business }) => {
        const reqKey = await sendRevisionToIt(ctx, session, business, String(form.get("case") || ""), {
          packageType: String(form.get("package") || "standard"),
          reason: String(form.get("reason") || "manager_requested"),
          neededOn: String(form.get("needed_on") || ""),
        });
        telemetry.track("revision_sent", session.check.person);
        return redirectHome(business, `Hardware revision sent to IT for ${reqKey}.`);
      },
    );
  }

  function dispatchOutside(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to dispatch external logistics relay.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "An Onboarding Coordinator must dispatch external relays", isReadOnly },
      async ({ form, session, business }) => {
        const { send, status } = await dispatchCourierRelay(ctx, session, business, String(form.get("case") || ""));
        telemetry.track("outside_dispatched", session.check.person);
        return redirectHome(business, `External relay ${send} (${status}).`);
      },
    );
  }

  /** Deep-link route (`/ONB-<n>`) referenced by `finishAssignment` `made.key`. */
  async function openCaseKey(request: Request, caseKey: string): Promise<Response> {
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const roles = await auth.currentRoles(business, session);
      if (!roles.includes(ONBOARDING_ROLE)) {
        return htmlResponse(refused("role_required", "Onboarding Coordinator role is required to view case deep links."), 403);
      }
      const cases = await store.casesFor(business);
      const cleanKey = decodeURIComponent(caseKey).trim();
      const matched = [...cases.values()].find((c) => c.caseKey === cleanKey || c.id === cleanKey);
      if (!matched) {
        return redirectHome(business, `Onboarding case ${cleanKey} was not found.`);
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: `/?business=${encodeURIComponent(business)}#case-${encodeURIComponent(matched.id)}`,
        },
      });
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function askFragment(request: Request, caseId: string): Promise<Response> {
    try {
      const { business } = await auth.activeSession(request, pickDefault);
      const item = (await store.casesFor(business)).get(caseId);
      if (!item) return htmlResponse("<p>Onboarding case not found.</p>", 404);
      return htmlResponse(askFragmentHtml(item));
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function usageExport(request: Request): Promise<Response> {
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const roles = await auth.currentRoles(business, session);
      if (!roles.includes(ONBOARDING_ROLE)) {
        return htmlResponse(refused("role_required", "Onboarding Coordinator role is required to export AI usage."), 403);
      }
      const cases = [...(await store.casesFor(business)).values()];
      const csv = buildUsageCsv(cases);
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="onboarding-ai-usage-${business}.csv"`,
        },
      });
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function recordsView(request: Request): Promise<Response> {
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const roles = await auth.currentRoles(business, session);
      if (!roles.includes(ONBOARDING_ROLE) && !roles.includes("records_keeper")) {
        return htmlResponse(refused("role_required", "Onboarding Coordinator or Records Keeper role is required."), 403);
      }
      const casesMap = await reconcileLocalEquipmentStates(store, business);
      const cases = [...casesMap.values()];
      await Promise.all(
        cases
          .filter((c) => !c.isDemo && getHireProfile(c.contact, c.package).name === "New Hire")
          .map(async (c) => {
            const contactObj = await core.contact(business, c.contact, c.grant || session.accessToken).catch(() => null);
            if (contactObj?.name) {
              const pkgSpec = getPackageSpec(c.package);
              const avatar = contactObj.name.trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";
              registerHireProfile(c.contact, {
                name: contactObj.name,
                role: contactObj.title || "New Hire",
                department: pkgSpec.label,
                hardware: pkgSpec.hardware,
                avatar,
              });
            }
          }),
      );
      const url = new URL(request.url);
      if (url.searchParams.get("format") === "csv") {
        return new Response(buildComplianceAuditCsv(cases), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="compliance-audit-${business}.csv"`,
          },
        });
      }
      const member = normalizeBusinesses(session.check.businesses).find((b) => b.id === business);
      const readOnly = await isReadOnly(business);
      return htmlResponse(
        renderComplianceRecordsPage({
          business,
          businessName: member?.name || business,
          cases,
          notice: url.searchParams.get("notice") || undefined,
          readOnly,
        }),
      );
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function recordsAction(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update compliance record.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "Onboarding Coordinator role is required", isReadOnly },
      async ({ form, session, business }) => {
        const caseId = String(form.get("case") || "");
        const action = String(form.get("action") || "");
        const field = String(form.get("field") || "");
        const actor = session.check.name || "Coordinator";
        let notice = "Compliance record updated.";

        await store.updateBusiness(business, (cases) => {
          const item = cases.get(caseId);
          if (!item) return;
          if (action === "toggle_doc" && (field === "offerSigned" || field === "ndaSigned" || field === "securityPolicySigned")) {
            item.complianceDocs = { ...(item.complianceDocs ?? {}) };
            const next = !item.complianceDocs[field];
            item.complianceDocs[field] = next;
            const labelMap = { offerSigned: "Offer Agreement", ndaSigned: "NDA", securityPolicySigned: "Security Policy" };
            notice = `${labelMap[field]} marked ${next ? "verified" : "pending"} for ${item.caseKey || item.id}.`;
            item.activity.push(makeActivity(`Compliance: ${labelMap[field]} ${next ? "verified" : "unverified"} by ${actor}`, next ? "success" : "warning"));
          } else if (action === "toggle_hold") {
            item.legalHold = !item.legalHold;
            notice = `Legal Hold ${item.legalHold ? "enabled" : "cleared"} for ${item.caseKey || item.id}.`;
            item.activity.push(makeActivity(`Legal Hold ${item.legalHold ? "enabled" : "cleared"} by ${actor}`, item.legalHold ? "warning" : "info"));
          }
          item.updatedAt = new Date().toISOString();
        });

        void ctx.core
          .audit(business, { action: `compliance_${action}`, record_type: "onboarding_case", record_id: caseId }, session.accessToken)
          .catch(() => undefined);

        const redirectRaw = String(form.get("redirect") || "");
        const redirectTarget =
          redirectRaw === "home"
            ? `/?business=${encodeURIComponent(business)}&notice=${encodeURIComponent(notice)}`
            : redirectRaw.startsWith("doc:")
              ? `/compliance-doc?business=${encodeURIComponent(business)}&case=${encodeURIComponent(caseId)}&doc=${encodeURIComponent(redirectRaw.slice(4))}`
              : `/records?business=${encodeURIComponent(business)}&notice=${encodeURIComponent(notice)}`;

        return new Response(null, {
          status: 303,
          headers: { location: redirectTarget },
        });
      },
    );
  }

  async function complianceDocView(request: Request): Promise<Response> {
    try {
      const { session, business } = await auth.activeSession(request, pickDefault);
      const roles = await auth.currentRoles(business, session);
      if (!roles.includes(ONBOARDING_ROLE) && !roles.includes("records_keeper")) {
        return htmlResponse(refused("role_required", "Onboarding Coordinator or Records Keeper role is required."), 403);
      }
      const url = new URL(request.url);
      const caseId = url.searchParams.get("case") || "";
      const docParam = url.searchParams.get("doc") || "offer";
      const kind: ComplianceDocKind = docParam === "nda" || docParam === "security" ? docParam : "offer";
      const cases = await store.casesFor(business);
      const caseItem = cases.get(caseId);
      if (!caseItem) {
        return redirectHome(business, "Onboarding case not found.");
      }
      if (!caseItem.isDemo && getHireProfile(caseItem.contact, caseItem.package).name === "New Hire") {
        const contactObj = await core.contact(business, caseItem.contact, caseItem.grant || session.accessToken).catch(() => null);
        if (contactObj?.name) {
          const pkgSpec = getPackageSpec(caseItem.package);
          const avatar = contactObj.name.trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "NH";
          registerHireProfile(caseItem.contact, {
            name: contactObj.name,
            role: contactObj.title || "New Hire",
            department: pkgSpec.label,
            hardware: pkgSpec.hardware,
            avatar,
          });
        }
      }
      const profile = getHireProfile(caseItem.contact, caseItem.package);
      const member = normalizeBusinesses(session.check.businesses).find((b) => b.id === business);
      return htmlResponse(
        renderComplianceDocumentHtml({
          kind,
          business,
          businessName: member?.name || business,
          caseItem,
          hireName: profile.name,
          role: profile.role,
          department: profile.department,
        }),
      );
    } catch (error) {
      return refusedHtml(error);
    }
  }

  async function assignStakeholders(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to update onboarding team & schedules.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "Onboarding Coordinator role is required", isReadOnly },
      async ({ form, session, business }) => {
        const caseId = String(form.get("case") || "");
        const region = String(form.get("region") || "DEFAULT");
        const buddyId = String(form.get("buddy") || "");
        const securityLeadId = String(form.get("securityLead") || "");
        const peopleRes = await core.people(business, session.accessToken).catch(() => ({ people: [] as Array<{ id: string; name?: string }> }));
        const findName = (id: string) => peopleRes.people.find((p) => p.id === id)?.name;

        const updated = await store.updateBusiness(business, (cases) => {
          const item = cases.get(caseId);
          if (!item) return null;
          item.region = region;
          if (buddyId) {
            item.buddyId = buddyId;
            item.buddyName = findName(buddyId) || buddyId;
            item.buddyStatus = "scheduled";
          }
          if (securityLeadId) {
            item.securityLeadId = securityLeadId;
            item.securityLeadName = findName(securityLeadId) || securityLeadId;
            item.securityStatus = "scheduled";
          }
          item.updatedAt = new Date().toISOString();
          item.activity.push(
            makeActivity(
              `Assigned team (${region}): Buddy=${item.buddyName || "-"}, Security=${item.securityLeadName || "-"}`,
              "info",
            ),
          );
          return item;
        });

        if (updated?.assignment && updated.grant && !updated.isDemo) {
          const shift = (days: number) => {
            const d = new Date(`${updated.neededOn}T09:00:00Z`);
            d.setUTCDate(d.getUTCDate() + days);
            return d.toISOString().slice(0, 10);
          };
          await core
            .reportAssignment(business, updated.assignment, updated.grant, {
              dates: [
                { key: "it_ship", label: "IT Hardware Ship / Prep", date: shift(-2) },
                { key: "day1_badge", label: "Day-1 Orientation & Badge", date: updated.neededOn },
                { key: "manager_checkin", label: "Manager 1:1 Check-in", date: shift(1) },
                { key: "buddy_coffee", label: "Buddy Coffee & Team Intro", date: shift(2) },
                { key: "security_audit", label: "Security & Access Audit", date: shift(3) },
                { key: "week1_review", label: "First-Week Review", date: shift(7) },
              ],
            } as unknown as Parameters<typeof core.reportAssignment>[3])
            .catch(() => undefined);
          await postCaseMilestone(
            { createBoardPost: (b, body) => core.boardPost(b, body as unknown as Parameters<typeof core.boardPost>[1]) },
            business,
            updated,
            "Multi-Stream Team Assigned",
            `Region ${region} · Buddy: ${updated.buddyName || "TBD"} · Security: ${updated.securityLeadName || "TBD"}`,
          );
        }
        return redirectHome(business, `Updated multi-person team and 6 calendar schedules for ${updated?.caseKey || caseId}.`);
      },
    );
  }

  async function runV3AiPipeline(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to run 4-stage AI pipeline.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "Onboarding Coordinator role is required", isReadOnly },
      async ({ form, session, business }) => {
        const caseId = String(form.get("case") || "");
        const item = (await store.casesFor(business)).get(caseId);
        if (!item) return redirectHome(business, "Onboarding case not found.");
        const profile = getHireProfile(item.contact, item.package);
        const intakeText = `Candidate: ${profile.name}; Role: ${profile.role}; Dept: ${profile.department}; Start: ${item.neededOn}; EmailSubject: ${item.sourceEmailSubject || "Offer Accepted"}`;

        const ai = await runFourStageAiIntake(
          {
            completeAi: (b, body) =>
              core.complete(
                b,
                body as unknown as Parameters<typeof core.complete>[1],
                session.accessToken,
              ) as unknown as Promise<{ output: unknown; cost_micro_usd?: number }>,
          },
          business,
          intakeText,
          5,
          item.grant || undefined,
        );

        await store.updateBusiness(business, (cases) => {
          const target = cases.get(caseId);
          if (!target) return;
          applyAiPipelineToCase(target, ai);
          target.updatedAt = new Date().toISOString();
          target.activity.push(
            makeActivity(
              ai.aiError
                ? `4-stage AI pipeline returned Steward response: ${ai.aiError}`
                : `Ran 4-stage AI pipeline (${ai.totalMicroUsd}µUSD)`,
              ai.aiError ? "warning" : "success",
            ),
          );
        });
        telemetry.track("v3_ai_pipeline", session.check.person);
        return redirectHome(
          business,
          ai.aiError
            ? `Steward AI Gateway notice for ${item.caseKey || caseId}: ${ai.aiError}`
            : `4-stage AI pipeline completed for ${item.caseKey || caseId} (${ai.totalMicroUsd}µUSD).`,
        );
      },
    );
  }

  async function skipLevelAsk(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to send skip-level VP approval ask.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "Onboarding Coordinator role is required", isReadOnly },
      async ({ form, session, business }) => {
        const caseId = String(form.get("case") || "");
        const item = (await store.casesFor(business)).get(caseId);
        if (!item) return redirectHome(business, "Onboarding case not found.");
        const routed = await routeCaseByOrg(
          business,
          item.aiDepartmentHint || item.region,
          item.handoffOwner || session.check.person,
          async () => {
            const u = await core.units(business, session.accessToken).catch(() => ({ units: [] as Array<{ id: string; name: string }> }));
            return u.units;
          },
          async () => {
            const r = await core.reportingLines(business).catch(() => ({ lines: [] as unknown[] }));
            return (r.lines as Array<{ member?: string; person?: string; report?: string; manager?: string }>)
              .map((l) => ({ person: l.person || l.member || l.report || "", manager: l.manager || "" }))
              .filter((l) => l.person && l.manager);
          },
        );
        const approverId = routed.skipLevelManagerId || item.reviewer || session.check.person;
        const askBody: Parameters<typeof core.askPerson>[1] = {
          kind: "onboarding_verify",
          to: approverId,
          key: item.caseKey || item.id,
          page: `/ask-fragment/${item.id}`,
          project: item.projectId || "default",
          items: ["crit_equip", "crit_access"],
        };
        const ask = await core.askPerson(business, askBody).catch(() => null);

        await store.updateBusiness(business, (cases) => {
          const target = cases.get(caseId);
          if (!target) return;
          target.skipLevelApprover = approverId;
          target.skipLevelGateStatus = "pending";
          if (ask?.id) target.askId = ask.id;
          target.updatedAt = new Date().toISOString();
          target.activity.push(makeActivity(`Sent skip-level VP approval Ask to ${approverId}`, "info"));
        });
        return redirectHome(
          business,
          ask?.id ? `Skip-level VP approval Ask (${ask.id}) sent.` : `Recorded skip-level approver ${approverId} (Ask skipped/demo).`,
        );
      },
    );
  }

  async function offboardCase(request: Request): Promise<Response> {
    return withAuthorizedForm(
      request,
      auth,
      pickDefault,
      refused,
      "Failed to offboard employee and reclaim hardware.",
      "POC3",
      { requiredRole: ONBOARDING_ROLE, roleErrorMessage: "Onboarding Coordinator or HR Manager role is required", isReadOnly },
      async ({ form, session, business }) => {
        const caseId = String(form.get("case") || "");
        const item = (await store.casesFor(business)).get(caseId);
        if (!item) return redirectHome(business, "Onboarding case not found.");
        const { reclaimKey } = await processOffboardExit(
          {
            notifyMember: (b, body) =>
              core.notifyMember(b, body as unknown as Parameters<typeof core.notifyMember>[1]) as Promise<{ id: string }>,
            withdrawNotice: (b, body) => core.withdrawNotice(b, body.id),
            callModule: (b, body) =>
              core.callModule(b, body as unknown as Parameters<typeof core.callModule>[1], session.accessToken) as unknown as Promise<Record<string, unknown>>,
            withdrawAsk: (b, askId) => core.withdrawAsk(b, askId),
            revokeGuestKey: (b, keyId) => core.revokeGuestKey(b, keyId),
          },
          business,
          item,
        );
        await store.updateBusiness(business, (cases) => {
          cases.set(caseId, item);
        });
        await checkManagerFreeBusyConflict(
          {
            freeBusy: (b, body) =>
              core.freeBusy(b, body.start, body.end, session.accessToken) as unknown as Promise<{
                busy?: Array<{ start: string; end: string }>;
              }>,
          },
          business,
          item,
        ).catch(() => undefined);
        telemetry.track("offboard_exit", session.check.person);
        return redirectHome(
          business,
          `Processed offboard_exit for ${item.caseKey || caseId}${reclaimKey ? ` (IT Reclaim ${reclaimKey})` : ""}.`,
        );
      },
    );
  }

  async function logout(): Promise<Response> {
    return auth.logout();
  }

  return {
    steward,
    signin,
    callback,
    site,
    draftWelcome,
    selectReviewer,
    newHire,
    inviteGuest,
    revokeGuest,
    guestPortal,
    linkProject,
    askReadiness,
    withdrawAskAction,
    aiRecommend,
    amendEquipment,
    dispatchOutside,
    openCaseKey,
    selectProgram,
    completeOnboarding,
    askFragment,
    usageExport,
    recordsView,
    recordsAction,
    complianceDocView,
    assignStakeholders,
    runV3AiPipeline,
    skipLevelAsk,
    offboardCase,
    logout,
  };
}

let instance: ReturnType<typeof createModule> | null = null;
export function handlers() {
  if (!instance) instance = createModule();
  return instance;
}
