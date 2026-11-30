import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CoreClient, SigningKey, StaticToken, StewardSignIn } from "@pente-ai-inc/module-sdk";
import { FakeCore } from "@pente-ai-inc/module-sdk/testkit";
import { buildEventDispatcher } from "../lib/events.ts";
import { createModule } from "../lib/module.ts";
import { OnboardingStore } from "../lib/store.ts";
import {
  analyzeCaseWithAi,
  completeOnboardingCase,
  createNewHireHandoff,
  dispatchCourierRelay,
  draftWelcomeMessage,
  refreshWelcomeDraftStatuses,
  selectCaseReviewer,
  sendRevisionToIt,
} from "../lib/workflows/onboarding.ts";
import { inviteGuestForCase, loadGuestPortalData, notifyGuestIfReady, revokeGuestForCase } from "../lib/workflows/guest-portal.ts";
import { linkCaseToProject, sendReadinessAsk } from "../lib/workflows/asks.ts";
import { askFragmentHtml } from "../lib/ui.ts";
import { summarizeTodayAvailability } from "../../shared/calendar.ts";
import { CooldownGate, TtlCache } from "../../shared/cache.ts";
import { CatchUpCoordinator, catchUpBusinessEvents } from "../../shared/lifecycle.ts";
import { AtomicJsonStore } from "../../shared/store.ts";
import { PocTelemetry } from "../../shared/telemetry.ts";

describe("POC 3 AtomicJsonStore & Onboarding workflows", () => {
  let tempDir: string;
  let fake: FakeCore;
  let core: CoreClient;
  let store: OnboardingStore;

  const business = "ten_01j00000000000000000000001";
  const hrUser = "usr_01j00000000000000000000001";
  const contactId = "cnt_01j00000000000000000000001";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "poc3-test-"));
    fake = await FakeCore.start();
    fake.slug = "onboarding-coordinator-poc";
    fake.addBusiness(business, true, "Acme Corp");
    fake.member(business, hrUser, "owner");
    fake.signOn(business, hrUser);
    fake.addRecord("contacts", business, contactId, { id: contactId, name: "Alex Rivera", company: "cmp_01j00000000000000000000001" });
    core = new CoreClient(fake.url, new StaticToken(fake.serviceToken));
    store = new OnboardingStore(join(tempDir, "cases.json"));
  });

  afterEach(async () => {
    await fake.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("serializes concurrent AtomicJsonStore updates without lost writes", async () => {
    const rawStore = new AtomicJsonStore<{ items: number[] }>(join(tempDir, "concurrent.json"), () => ({ items: [] }));
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        rawStore.update((draft) => {
          draft.items.push(i);
        }),
      ),
    );
    const snapshot = await rawStore.read();
    assert.equal(snapshot.items.length, 20);
  });

  it("claims assignment, reports calendar milestones, opens RPC request, and keeps ready open until HR completes", async () => {
    const providerKey = SigningKey.generate();
    const providerServer = await import("node:http").then(({ createServer }) => {
      const srv = createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ output: { request: "eqr_test1", key: "EQR-1", state: "requested" } }));
      });
      return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as { port: number };
          resolve({
            url: `http://127.0.0.1:${addr.port}`,
            close: () => new Promise((r) => srv.close(() => r())),
          });
        });
      });
    });

    try {
      fake.setRc2({
        calls: [{ operation: "equipment-provisioning-poc.open_request", purpose: "Open equipment request" }],
      });
      fake.addProvider(
        "equipment-provisioning-poc",
        providerServer.url,
        providerKey,
        [
          {
            operation: "equipment-provisioning-poc.open_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: {
              onboarding: { type: "id" },
              contact: { type: "id" },
              package: { type: "enum", values: ["standard", "remote", "basic"] },
              needed_on: { type: "date" },
            },
            output: {
              request: { type: "id" },
              key: { type: "key" },
              state: { type: "enum", values: ["requested", "approval_pending", "task_proposed", "blocked", "ready"] },
            },
          },
        ],
        { on: [business] },
      );
      fake.setCallAccepted(business, "equipment-provisioning-poc.open_request", true);

      const [asgId, handoffEnv] = fake.handOff(business, hrUser, "onboard_hire", {
        items: [["contact", contactId]],
        sourceRef: `contact:${contactId}`,
      });
      assert.ok(handoffEnv);

      const dispatch = buildEventDispatcher({ core, store, signingKey: fake.key, moduleId: fake.moduleId });
      await dispatch(handoffEnv);

      const cases = await store.casesFor(business);
      assert.equal(cases.size, 1);
      const created = [...cases.values()][0]!;
      assert.equal(created.request, "eqr_test1");
      assert.equal(created.requestKey, "EQR-1");
      assert.equal(created.state, "requested");
      assert.equal(created.completed, false);

      // Simulate POC 4 publishing ready state back to POC 3
      const readyEvent = fake.event(business, "equipment-provisioning-poc.request.changed", {
        request: "eqr_test1",
        onboarding: created.id,
        state: "ready",
        at: new Date().toISOString(),
      });
      await dispatch(readyEvent);

      const updated = (await store.casesFor(business)).get(created.id)!;
      assert.equal(updated.state, "ready");
      assert.equal(updated.completed, false);

      // HR explicitly completes onboarding once Day-1 wrap-up is done
      const hrToken = fake.viewer(business, hrUser);
      await completeOnboardingCase(
        { core, store, signingKey: fake.key, moduleId: fake.moduleId },
        {
          accessToken: hrToken,
          refreshToken: null,
          expiresAt: Date.now() + 3600_000,
          check: { person: hrUser, name: "HR User", businesses: [{ business, name: "Acme", role: "owner" as const, module_roles: ["onboarding_coordinator"] }] },
        },
        business,
        created.id,
      );
      const completedCase = (await store.casesFor(business)).get(created.id)!;
      assert.equal(completedCase.completed, true);

      // Verify assignment cleanup via assignment.ended removes local case
      const endedEnv = fake.event(business, "assignment.ended", { assignment: asgId });
      await dispatch(endedEnv);
      assert.equal((await store.casesFor(business)).size, 0);
    } finally {
      await providerServer.close();
    }
  });

  it("reads email subject with getEmail and tracks welcome draft status with getMessage", async () => {
    const providerKey = SigningKey.generate();
    const providerServer = await import("node:http").then(({ createServer }) => {
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ output: { request: "eqr_test2", key: "EQR-2", state: "ready" } }));
      });
      return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => srv.close(() => r())) });
        });
      });
    });

    try {
      const emailId = "cap_01j00000000000000000000001";
      fake.addRecord("emails", business, emailId, {
        id: emailId,
        business,
        company: "cmp_01j00000000000000000000001",
        received_at: "2026-11-25T00:00:00Z",
        subject: "Offer Accepted: Alex Rivera",
      });
      fake.addRecord("contacts", business, contactId, {
        id: contactId,
        business,
        company: "cmp_01j00000000000000000000001",
        name: "Alex Rivera",
        channels: [{ id: "chn_1", kind: "email", label: "alex@example.com", verified: true }],
      });
      fake.setRc2({
        calls: [{ operation: "equipment-provisioning-poc.open_request", purpose: "Open equipment request" }],
      });
      fake.addProvider(
        "equipment-provisioning-poc",
        providerServer.url,
        providerKey,
        [
          {
            operation: "equipment-provisioning-poc.open_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: {
              onboarding: { type: "id" },
              contact: { type: "id" },
              package: { type: "enum", values: ["standard", "remote", "basic"] },
              needed_on: { type: "date" },
            },
            output: {
              request: { type: "id" },
              key: { type: "key" },
              state: { type: "enum", values: ["requested", "approval_pending", "task_proposed", "blocked", "ready"] },
            },
          },
        ],
        { on: [business] },
      );
      fake.setCallAccepted(business, "equipment-provisioning-poc.open_request", true);

      const [, handoffEnv] = fake.handOff(business, hrUser, "onboard_hire", {
        items: [["contact", contactId], ["email", emailId]],
        sourceRef: `email:${emailId}`,
      });
      assert.ok(handoffEnv);

      const ctx = { core, store, signingKey: fake.key, moduleId: fake.moduleId };
      const dispatch = buildEventDispatcher(ctx);
      await dispatch(handoffEnv);

      const cases = [...(await store.casesFor(business)).values()];
      assert.equal(cases.length, 1);
      assert.ok(cases[0]!.activity.some((a) => a.label.includes("Offer Accepted: Alex Rivera")));

      const hrToken = fake.viewer(business, hrUser);
      await draftWelcomeMessage(
        ctx,
        {
          accessToken: hrToken,
          refreshToken: null,
          expiresAt: Date.now() + 3600_000,
          check: { person: hrUser, name: "HR User", businesses: [{ business, name: "Acme", role: "owner" as const, module_roles: ["onboarding_coordinator"] }] },
        },
        business,
        cases[0]!.id,
      );

      const updatedCases = [...(await store.casesFor(business)).values()];
      const statuses = await refreshWelcomeDraftStatuses(ctx, business, updatedCases);
      assert.equal(statuses.get(updatedCases[0]!.id), "awaiting_approval");

      const units = await core.units(business, hrToken);
      assert.ok(Array.isArray(units.units));
      const busyText = await summarizeTodayAvailability((from, to) => core.freeBusy(business, from, to, hrToken));
      assert.ok(busyText?.includes("Open today"));

      // Verify lifecycle events (module.read_only -> module.enabled) and catch-up listEvents
      const roEnv = fake.event(business, "module.read_only", { ends_at: "2026-12-31T00:00:00Z" });
      await dispatch(roEnv);
      assert.equal(await store.isReadOnly(business), true);

      const enabledEnv = fake.event(business, "module.enabled", {});
      const seen = new Set<string>();
      const replayed = await catchUpBusinessEvents(
        (after) => core.events(business, after, 50),
        async () => (await store.getMeta(business)).lastSeq,
        async (seq) => { await store.patchMeta(business, { lastSeq: seq }); },
        seen,
        (env) => dispatch(env as typeof enabledEnv),
      );
      assert.ok(replayed >= 1);
      assert.equal(await store.isReadOnly(business), false);

      const bizList = await core.businesses();
      assert.ok(bizList.businesses.some((b) => b.business === business));
      const modSettings = await core.settings(business);
      assert.ok(modSettings && typeof modSettings.values === "object");
    } finally {
      await providerServer.close();
    }
  });

  it("supports Pre-Day-1 guest portal, scope isolation, project linkage, and readiness asks", async () => {
    const projectId = "tsk_01j00000000000000000000099";
    const reviewer2 = "usr_01j00000000000000000000009";
    fake.member(business, reviewer2, "member");
    fake.setPerson(business, hrUser, "HR Admin", ["cmp_01j00000000000000000000001"]);
    fake.setPerson(business, reviewer2, "Manager Two", ["cmp_01j00000000000000000000001"]);
    fake.defineRole("onboarding_coordinator", "Onboarding Coordinator");
    fake.assignRoles(business, hrUser, ["onboarding_coordinator"]);
    fake.assignRoles(business, reviewer2, ["onboarding_coordinator"]);
    fake.pageMode = "linked";
    fake.addProject(business, { id: projectId, key_prefix: "HIR", name: "Q4 Hiring Wave", owner: hrUser });
    fake.setRc2({
      asks: [
        {
          kind: "onboarding_verify",
          title: "Confirm Day-1 readiness for {key}",
          choices: [
            { key: "ready", label: "Ready for Day 1" },
            { key: "not_ready", label: "Not ready yet" },
          ],
          note_when: ["not_ready"],
        },
      ],
    });

    const ctx = { core, store, signingKey: fake.key, moduleId: fake.moduleId };
    const dispatch = buildEventDispatcher(ctx);
    const hrToken = fake.viewer(business, hrUser);
    const hrSession = {
      accessToken: hrToken,
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      check: {
        person: hrUser,
        name: "HR Admin",
        businesses: [{ business, name: "Acme Corp", role: "owner" as const, module_roles: ["onboarding_coordinator"] }],
      },
    };

    const caseId = "onb_guest_project_test";
    await store.updateBusiness(business, (cases) => {
      cases.set(caseId, {
        id: caseId,
        assignment: "asg_test_gp",
        grant: "sgt_test_gp",
        contact: contactId,
        package: "standard",
        state: "ready",
        neededOn: "2026-12-05",
        updatedAt: new Date().toISOString(),
        activity: [],
        completed: true,
        handoffOwner: hrUser,
        reviewer: hrUser,
      });
    });

    // 1. Guest portal invite, helper assignment, notification, scope enforcement, revoke
    const { guestKeyId } = await inviteGuestForCase(ctx, hrSession, business, caseId, "alex@example.com", "Alex Rivera");
    assert.ok(guestKeyId.startsWith("gky_"));

    // Simulate owner approving the guest key and guest accepting
    const guestUser = "usr_guest_01j0000000000000000001";
    const gk = fake.guestKeys.find((k) => k.id === guestKeyId)!;
    gk.status = "active";
    gk.user = guestUser;

    const seededItem = (await store.casesFor(business)).get(caseId)!;
    await notifyGuestIfReady(ctx, business, seededItem);
    assert.equal(fake.guestNotices.length, 1);

    const guestSession = {
      accessToken: fake.guestViewer(business, guestUser, "clt_test"),
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      check: {
        person: guestUser,
        name: "Alex Rivera",
        businesses: [{ business, name: "Acme Corp", role: "guest" as const, guest: { key_id: guestKeyId, label: "Day-1 Onboarding", scope: caseId } }],
      },
    };
    const portalData = await loadGuestPortalData(ctx, guestSession, business, caseId, "onboarding_coordinator");
    assert.equal(portalData.item.id, caseId);

    await assert.rejects(
      () => loadGuestPortalData(ctx, guestSession, business, "onb_other_case", "onboarding_coordinator"),
      /scoped to one onboarding case/,
    );

    await revokeGuestForCase(ctx, hrSession, business, caseId);
    assert.equal((await store.casesFor(business)).get(caseId)?.guestKeyId, undefined);

    // 2. Verify ask fragment, auto-linking via default program project, answer Ask, withdraw on reviewer change
    const listedProjects = await core.projects(business);
    assert.equal(listedProjects.projects.length, 1);

    const { askId } = await sendReadinessAsk(ctx, hrSession, business, caseId, projectId);
    assert.ok(askId);

    const linkedItem = (await store.casesFor(business)).get(caseId)!;
    assert.equal(linkedItem.projectId, projectId);
    assert.equal(linkedItem.projectKey, "HIR");
    const frag = askFragmentHtml(linkedItem);
    assert.ok(frag.includes('id="ask-item-crit_equip"'));
    assert.ok(frag.includes('id="ask-item-crit_accounts"'));
    assert.ok(frag.includes('id="ask-item-crit_checkin"'));

    // Verify signed Steward POST /steward/pages/ask-fragment/<caseId> renders rich fragment HTML
    const mod = createModule({
      core,
      store,
      signingKey: fake.key,
      moduleId: fake.moduleId,
      signIn: new StewardSignIn({ issuer: fake.url, clientId: "clt_test", redirectUri: "http://127.0.0.1:8794/auth/callback", core: fake.url }),
    });
    const pageSrv = await import("node:http").then(({ createServer }) => {
      const srv = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const webReq = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body });
        const webRes = await mod.steward.pages(webReq);
        res.statusCode = webRes.status;
        webRes.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(await webRes.text());
      });
      return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => srv.close(() => r())) });
        });
      });
    });
    try {
      const [status, html] = await fake.page(pageSrv.url, business, hrUser, `ask-fragment/${caseId}`, false);
      assert.equal(status, 200);
      assert.ok(html.includes('id="ask-item-crit_equip"'));
      assert.ok(html.includes("Day-1 Onboarding Readiness:"));
    } finally {
      await pageSrv.close();
    }

    const answeredEnv = fake.answerAsk(askId, hrUser, "ready", ["crit_equip"]);
    assert.ok(typeof answeredEnv !== "string");
    await dispatch(answeredEnv);

    const afterAnswer = (await store.casesFor(business)).get(caseId)!;
    assert.equal(afterAnswer.askStatus, "answered");
    assert.equal(afterAnswer.askChoice, "ready");

    // Verify linkCaseToProject remains valid for switching programs and changing reviewer auto-withdraws ask
    const { projectKey } = await linkCaseToProject(ctx, hrSession, business, caseId, projectId);
    assert.equal(projectKey, "HIR");
    const { askId: secondAsk } = await sendReadinessAsk(ctx, hrSession, business, caseId);
    assert.ok(secondAsk);
    await selectCaseReviewer(ctx, hrSession, business, caseId, reviewer2);
    const afterReassign = (await store.casesFor(business)).get(caseId)!;
    assert.equal(afterReassign.askStatus, "withdrawn");

    // 3. Verify local demo cases do not fabricate Steward Out-Tray drafts
    await createNewHireHandoff(ctx, hrSession, business, {
      name: "Sam Demo",
      role: "QA Engineer",
      department: "Quality",
      packageType: "basic",
      neededOn: "2026-12-10",
    });
    const demoCase = [...(await store.casesFor(business)).values()].find((c) => c.isDemo)!;
    assert.ok(demoCase);
    await store.updateBusiness(business, (cases) => {
      const demo = cases.get(demoCase.id);
      if (demo) demo.state = "ready";
    });
    await assert.rejects(() => draftWelcomeMessage(ctx, hrSession, business, demoCase.id), /local demo case/);
  });

  it("coalesces concurrent TtlCache loads, coordinates cold/warm catch-up, and skips settled getMessage calls", async () => {
    const cache = new TtlCache<number>();
    let loads = 0;
    const [a, b, c] = await Promise.all([
      cache.getOrLoad(`${business}:people`, 5_000, async () => {
        loads += 1;
        return 42;
      }),
      cache.getOrLoad(`${business}:people`, 5_000, async () => {
        loads += 1;
        return 42;
      }),
      cache.getOrLoad(`${business}:people`, 5_000, async () => {
        loads += 1;
        return 42;
      }),
    ]);
    assert.equal(a, 42);
    assert.equal(b, 42);
    assert.equal(c, 42);
    assert.equal(loads, 1);

    cache.invalidatePrefix(`${business}:`);
    const reloaded = await cache.getOrLoad(`${business}:people`, 5_000, async () => {
      loads += 1;
      return 99;
    });
    assert.equal(reloaded, 99);
    assert.equal(loads, 2);

    const gate = new CooldownGate();
    assert.equal(gate.isOpen(), false);
    gate.trip(5_000);
    assert.equal(gate.isOpen(), true);
    gate.reset();
    assert.equal(gate.isOpen(), false);

    const coordinator = new CatchUpCoordinator(60_000);
    let catchUpRuns = 0;
    await coordinator.ensureFresh(business, async () => {
      catchUpRuns += 1;
      return 1;
    });
    await coordinator.ensureFresh(business, async () => {
      catchUpRuns += 1;
      return 1;
    });
    assert.equal(catchUpRuns, 1);

    let messageCalls = 0;
    const stubCore = {
      getMessage: async () => {
        messageCalls += 1;
        return { status: "awaiting_approval" as const };
      },
    } as unknown as CoreClient;
    const statuses = await refreshWelcomeDraftStatuses(
      { core: stubCore, store, signingKey: fake.key },
      business,
      [
        {
          id: "onb_sent",
          assignment: "asg_1",
          grant: "sgt_1",
          contact: contactId,
          package: "standard",
          state: "ready",
          neededOn: "2026-12-01",
          updatedAt: new Date().toISOString(),
          activity: [],
          completed: true,
          welcomeDraft: "msg_done",
          welcomeDraftStatus: "sent",
        },
        {
          id: "onb_pending",
          assignment: "asg_2",
          grant: "sgt_2",
          contact: contactId,
          package: "standard",
          state: "ready",
          neededOn: "2026-12-01",
          updatedAt: new Date().toISOString(),
          activity: [],
          completed: true,
          welcomeDraft: "msg_wait",
        },
      ],
    );
    assert.equal(statuses.get("onb_sent"), "sent");
    assert.equal(statuses.get("onb_pending"), "awaiting_approval");
    assert.equal(messageCalls, 1);
  });

  it("supports capture intake, AI intake completions, sendOutside relay, and finishAssignment made link", async () => {
    const reg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "registration.json"), "utf8")) as {
      manifest: Record<string, unknown>;
      calls: Array<Record<string, unknown>>;
      asks: Array<Record<string, unknown>>;
    };
    fake.manifest = reg.manifest;
    fake.setRc2({
      calls: reg.calls,
      asks: reg.asks,
    });

    const providerKey = SigningKey.generate();
    const providerServer = await import("node:http").then(({ createServer }) => {
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ output: { request: "eqr_v2_1", key: "EQR-21", state: "ready" } }));
      });
      return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => srv.close(() => r())) });
        });
      });
    });

    try {
      fake.addProvider(
        "equipment-provisioning-poc",
        providerServer.url,
        providerKey,
        [
          {
            operation: "equipment-provisioning-poc.open_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: {
              onboarding: { type: "id" },
              contact: { type: "id" },
              package: { type: "enum", values: ["standard", "remote", "basic"] },
              needed_on: { type: "date" },
            },
            output: {
              request: { type: "id" },
              key: { type: "key" },
              state: { type: "enum", values: ["requested", "revision_requested", "approval_pending", "task_proposed", "blocked", "ready", "cancelled"] },
            },
          },
        ],
        { on: [business] },
      );
      fake.setCallAccepted(business, "equipment-provisioning-poc.open_request", true);

      const [asgId, handoffEnv] = fake.handOff(business, hrUser, "onboard_hire", {
        items: [["contact", contactId]],
        sourceRef: "capture:ent_01j00000000000000000000001",
        draft: { title: "Onboard Maya Lin (Remote Staff Engineer)", criteria: ["Laptop ready"] },
      });
      assert.ok(handoffEnv);

      const ctx = { core, store, signingKey: fake.key, moduleId: fake.moduleId };
      await buildEventDispatcher(ctx)(handoffEnv);

      const created = [...(await store.casesFor(business)).values()][0]!;
      assert.equal(created.caseKey, "ONB-1");
      assert.equal(created.captureTitle, "Onboard Maya Lin (Remote Staff Engineer)");
      assert.equal(created.aiCostMicroUsd, 1);
      assert.equal(fake.completions.length, 1);

      const hrToken = fake.viewer(business, hrUser);
      const hrSession = {
        accessToken: hrToken,
        refreshToken: null,
        expiresAt: Date.now() + 3600_000,
        check: { person: hrUser, name: "HR User", businesses: [{ business, name: "Acme", role: "owner" as const, module_roles: ["onboarding_coordinator"] }] },
      };

      await analyzeCaseWithAi(ctx, hrSession, business, created.id);
      assert.equal(fake.completions.length, 2);

      const relay = await dispatchCourierRelay(ctx, hrSession, business, created.id);
      assert.ok(relay.send.startsWith("mos_"));
      const afterRelay = (await store.casesFor(business)).get(created.id)!;
      assert.equal(afterRelay.outsideSendId, relay.send);

      await completeOnboardingCase(ctx, hrSession, business, created.id);
      const made = fake.madeOf(asgId);
      assert.deepEqual(made, { id: created.id, key: "ONB-1" });
    } finally {
      await providerServer.close();
    }
  });

  it("handles manager not_ready ask ticks, amend_request RPC rework loop, telemetry/clientShares, and mid-flight cancel_request cascade", async () => {
    const reg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "registration.json"), "utf8")) as {
      manifest: Record<string, unknown>;
      calls: Array<Record<string, unknown>>;
      asks: Array<Record<string, unknown>>;
    };
    fake.manifest = reg.manifest;
    fake.setRc2({
      calls: reg.calls,
      asks: reg.asks,
    });

    const recordedRpcs: Array<{ op: string; body: Record<string, unknown> }> = [];
    const providerKey = SigningKey.generate();
    const providerServer = await import("node:http").then(({ createServer }) => {
      const srv = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { operation?: string; input?: Record<string, unknown> };
          const op = parsed.operation || "";
          recordedRpcs.push({ op, body: parsed.input || {} });
          res.setHeader("content-type", "application/json");
          if (op.endsWith("open_request")) {
            res.end(JSON.stringify({ output: { request: "eqr_v2_2", key: "EQR-22", state: "requested" } }));
          } else if (op.endsWith("amend_request")) {
            res.end(JSON.stringify({ output: { request: "eqr_v2_2", state: "revision_requested" } }));
          } else {
            res.end(JSON.stringify({ output: { request: "eqr_v2_2", state: "cancelled" } }));
          }
        });
      });
      return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => srv.close(() => r())) });
        });
      });
    });

    try {
      fake.addProvider(
        "equipment-provisioning-poc",
        providerServer.url,
        providerKey,
        [
          {
            operation: "equipment-provisioning-poc.open_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: { onboarding: { type: "id" }, contact: { type: "id" }, package: { type: "enum", values: ["standard", "remote", "basic"] }, needed_on: { type: "date" } },
            output: { request: { type: "id" }, key: { type: "key" }, state: { type: "enum", values: ["requested", "revision_requested", "approval_pending", "task_proposed", "blocked", "ready", "cancelled"] } },
          },
          {
            operation: "equipment-provisioning-poc.amend_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: { request: { type: "id" }, package: { type: "enum", values: ["standard", "remote", "basic"] }, reason: { type: "enum", values: ["wrong_kit", "delayed", "manager_requested", "other"] }, needed_on: { type: "date" } },
            output: { request: { type: "id" }, state: { type: "enum", values: ["revision_requested"] } },
          },
          {
            operation: "equipment-provisioning-poc.cancel_request",
            kind: "write",
            callers: ["onboarding-coordinator-poc"],
            input: { request: { type: "id" }, reason: { type: "enum", values: ["contact_removed", "email_deleted", "offer_withdrawn", "other"] } },
            output: { request: { type: "id" }, state: { type: "enum", values: ["cancelled"] } },
          },
        ],
        { on: [business] },
      );

      const projId = "prj_01j00000000000000000000001";
      fake.addProject(business, { id: projId, key_prefix: "HIR", name: "Hiring Program", owner: hrUser });
      fake.addClientShare(business, { id: "csh_01j00000000000000000000001", project: projId, client: "cli_1", revoked_at: null });
      fake.addUsageSource(business, "src_1", "Onboarding Funnel", ["onb.started"]);
      fake.addUsage(business, "src_1", "onb.started", new Date().toISOString().slice(0, 10), 4, [hrUser]);

      const telemetry = new PocTelemetry();
      const usageSummary = await telemetry.summary(core, business);
      assert.equal(usageSummary.configuredSources, 1);
      assert.equal(usageSummary.events7d, 4);
      const shares = await core.clientShares(business);
      assert.equal(shares.shares.length, 1);

      const [, handoffEnv] = fake.handOff(business, hrUser, "onboard_hire", {
        items: [["contact", contactId]],
        sourceRef: `contact:${contactId}`,
      });
      assert.ok(handoffEnv);
      const ctx = { core, store, signingKey: fake.key, moduleId: fake.moduleId };
      const dispatch = buildEventDispatcher(ctx);
      await dispatch(handoffEnv);

      const created = [...(await store.casesFor(business)).values()][0]!;
      const hrToken = fake.viewer(business, hrUser);
      const hrSession = {
        accessToken: hrToken,
        refreshToken: null,
        expiresAt: Date.now() + 3600_000,
        check: { person: hrUser, name: "HR User", businesses: [{ business, name: "Acme", role: "owner" as const, module_roles: ["onboarding_coordinator"] }] },
      };

      const { askId } = await sendReadinessAsk(ctx, hrSession, business, created.id, projId);
      const askEnv = fake.answerAsk(askId, hrUser, "not_ready", ["crit_equip", "crit_access"], "Switch to remote Linux kit");
      assert.notEqual(typeof askEnv, "string");
      await dispatch(askEnv as Exclude<typeof askEnv, string>);

      const afterAsk = (await store.casesFor(business)).get(created.id)!;
      assert.equal(afterAsk.askChoice, "not_ready");
      assert.deepEqual(afterAsk.askTicks, ["crit_equip", "crit_access"]);

      await sendRevisionToIt(ctx, hrSession, business, created.id, {
        packageType: "remote",
        reason: "manager_requested",
        neededOn: "2026-12-10",
      });
      assert.ok(recordedRpcs.some((r) => r.op.endsWith("amend_request") && r.body.package === "remote"));

      await dispatch(fake.event(business, "records.erased", { records: [{ type: "contact", id: contactId }] }));
      assert.ok(recordedRpcs.some((r) => r.op.endsWith("cancel_request") && r.body.reason === "other"));
      assert.equal((await store.casesFor(business)).size, 0);
    } finally {
      await providerServer.close();
    }
  });
});
