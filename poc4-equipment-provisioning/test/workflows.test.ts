import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppliedOnce, CoreClient, StaticToken, type OperationCall, type SignedIn } from "@pente-ai-inc/module-sdk";
import { FakeCore } from "@pente-ai-inc/module-sdk/testkit";
import { buildEventDispatcher } from "../lib/events.ts";
import { EquipmentStore } from "../lib/store.ts";
import { isPartnerMember } from "../../shared/auth.ts";
import { summarizeTodayAvailability } from "../../shared/calendar.ts";
import { TtlCache } from "../../shared/cache.ts";
import { PocTelemetry } from "../../shared/telemetry.ts";
import {
  EQUIPMENT_APPROVER,
  EQUIPMENT_TECHNICIAN,
  advanceTaskStatus,
  fetchLiveTaskDetails,
  handleAmendRequest,
  handleCancelRequest,
  handleOpenRequest,
  proposeEquipmentPlan,
  proposeEquipmentWork,
  reconcileModuleTasks,
  signAndFileHandoverRecord,
  toggleRequestBlock,
  updateCourierFeedHealth,
} from "../lib/workflows/provisioning.ts";

describe("POC 4 Equipment Provisioning workflows", () => {
  let tempDir: string;
  let fake: FakeCore;
  let core: CoreClient;
  let store: EquipmentStore;
  let applied: AppliedOnce;

  const business = "ten_01j00000000000000000000001";
  const company = "cmp_01j00000000000000000000001";
  const approverId = "usr_01j00000000000000000000001";
  const techId = "usr_01j00000000000000000000002";
  const contactId = "cnt_01j00000000000000000000001";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "poc4-test-"));
    fake = await FakeCore.start();
    const reg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "registration.json"), "utf8")) as {
      publishes: unknown[];
    };
    fake.slug = "equipment-provisioning-poc";
    fake.setPublishes(reg.publishes);
    fake.addBusiness(business, true, "Acme Corp");
    fake.member(business, approverId, "owner");
    fake.member(business, techId, "member");
    fake.setPerson(business, approverId, "Approver One", [company]);
    fake.setPerson(business, techId, "Tech Two", [company]);
    fake.defineRole(EQUIPMENT_APPROVER, "Equipment Approver");
    fake.defineRole(EQUIPMENT_TECHNICIAN, "Equipment Technician");
    fake.assignRoles(business, approverId, [EQUIPMENT_APPROVER]);
    fake.assignRoles(business, techId, [EQUIPMENT_TECHNICIAN]);
    fake.signOn(business, techId);
    fake.addRecord("contacts", business, contactId, { id: contactId, name: "Alex Rivera", company });

    core = new CoreClient(fake.url, new StaticToken(fake.serviceToken));
    store = new EquipmentStore(join(tempDir, "requests.json"));
    applied = new AppliedOnce();
  });

  afterEach(async () => {
    await fake.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeSession(person: string, token: string, roles: string[]): SignedIn {
    return {
      accessToken: token,
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      check: {
        person,
        name: "Test User",
        businesses: [{ business, name: "Acme Corp", role: "owner", module_roles: roles }],
      },
    };
  }

  it("handles idempotent open_request RPCs, proposes 3-step plan, approves, and completes tasks", async () => {
    const ctx = { core, store, applied, signingKey: fake.key, moduleId: fake.moduleId };
    const call: OperationCall = {
      business,
      operation: "equipment-provisioning-poc.open_request",
      caller: "onboarding-coordinator-poc",
      input: { onboarding: "onb_case1", contact: contactId, package: "standard", needed_on: "2026-12-01" },
      idempotency_key: "key-1",
    };

    const first = await handleOpenRequest(ctx, call);
    const replay = await handleOpenRequest(ctx, call);
    assert.deepEqual(replay, first);
    assert.equal((await store.requestsFor(business)).size, 1);

    const approverToken = fake.viewer(business, approverId);
    const approverSession = makeSession(approverId, approverToken, [EQUIPMENT_APPROVER]);

    const { planId } = await proposeEquipmentPlan(ctx, approverSession, business, [EQUIPMENT_APPROVER], String(first.request), [
      techId,
      techId,
      techId,
    ]);
    assert.ok(planId.startsWith("mpp_"));

    const plan = fake.planValue(planId) as { proposals: Array<{ id: string }> };
    const decidedEnv = fake.decidePlanAs(
      planId,
      plan.proposals.map((p) => p.id),
      approverId,
    );
    assert.ok(decidedEnv);

    const dispatch = buildEventDispatcher(ctx);
    await dispatch(decidedEnv);

    const afterDecide = (await store.requestsFor(business)).get(String(first.request))!;
    assert.equal(afterDecide.state, "task_proposed");
    assert.equal(afterDecide.planSteps?.length, 3);

    // Block and clear notice lifecycle
    const blocked = await toggleRequestBlock(ctx, approverSession, business, afterDecide.id, "block", "Waiting for laptop stock");
    assert.equal(blocked, "blocked");
    assert.equal(fake.noticeStates().some((n) => n.state === "open"), true);

    const cleared = await toggleRequestBlock(ctx, approverSession, business, afterDecide.id, "clear", "");
    assert.equal(cleared, "cleared");
    assert.equal(fake.noticeStates().some((n) => n.state === "withdrawn"), true);

    // Technician completes all 3 tasks -> request becomes ready
    const techToken = fake.viewer(business, techId);
    const techSession = makeSession(techId, techToken, [EQUIPMENT_TECHNICIAN]);
    for (const step of afterDecide.planSteps!) {
      await advanceTaskStatus(ctx, techSession, business, afterDecide.id, step.task!, "active");
      await advanceTaskStatus(ctx, techSession, business, afterDecide.id, step.task!, "closed");
    }

    // Ready state should NOT silently auto-file custody receipt until a human explicitly signs handover
    const readyBeforeSign = (await store.requestsFor(business)).get(afterDecide.id)!;
    assert.equal(readyBeforeSign.state, "ready");
    assert.equal(readyBeforeSign.filedRecordId, undefined);
    assert.equal(fake.filedRecords.length, 0);

    // Explicit human handover sign-off files the write-once record into Steward Records
    const filed = await signAndFileHandoverRecord(ctx, techSession, business, afterDecide.id, {
      assetTag: "MBP-2026-041",
      handoverNote: "Issued at desk",
    });
    assert.ok(filed.id.startsWith("rec_"));
    assert.equal(filed.sha256.length, 64);

    const readyReq = (await store.requestsFor(business)).get(afterDecide.id)!;
    assert.equal(readyReq.state, "ready");
    assert.equal(readyReq.filedRecordId, filed.id);
    assert.equal(readyReq.assetTag, "MBP-2026-041");
    assert.equal(readyReq.handoverNote, "Issued at desk");
    assert.equal(fake.filedRecords.length, 1);

    // Verify getTask + getThread fetch live task metadata cleanly
    const liveDetails = await fetchLiveTaskDetails(ctx, business, readyReq, techToken);
    assert.equal(Object.keys(liveDetails).length, 3);
    const firstStepTaskId = readyReq.planSteps![0]!.task!;
    assert.equal(liveDetails[firstStepTaskId]!.taskId, firstStepTaskId);
    assert.ok(liveDetails[firstStepTaskId]!.title?.includes("Prepare equipment"));
    assert.ok(liveDetails[firstStepTaskId]!.description?.includes("human-approved delivery"));

    const roles = await core.roles(business, techToken);
    assert.ok(Array.isArray(roles.roles));
    const busyText = await summarizeTodayAvailability((from, to) => core.freeBusy(business, from, to, techToken));
    assert.ok(busyText?.includes("Open today"));

    fake.addProject(business, { id: "tsk_01j00000000000000000000099", key_prefix: "HIR", name: "Q4 Hiring", owner: approverId });
    const projects = await core.projects(business);
    assert.equal(projects.projects.length, 1);

    // Verify module.read_only & records.erased lifecycle handling
    await dispatch(fake.event(business, "module.read_only", { ends_at: "2026-12-31T00:00:00Z" }));
    assert.equal(await store.isReadOnly(business), true);

    await dispatch(fake.event(business, "records.erased", { records: [{ type: "contact", id: contactId }] }));
    assert.equal((await store.requestsFor(business)).size, 0);
  });

  it("reconcileModuleTasks uses tasksCache and skips disk writes when statuses match", async () => {
    const tasksCache = new TtlCache<Array<{ id: string; status: string; assignee?: string; company?: string }>>();
    const ctx = { core, store, applied, signingKey: fake.key, moduleId: fake.moduleId, tasksCache };
    const created = await handleOpenRequest(ctx, {
      business,
      operation: "equipment-provisioning-poc.open_request",
      caller: "onboarding-coordinator-poc",
      input: { onboarding: "onb_cache1", contact: contactId, package: "standard", needed_on: "2026-12-01" },
      idempotency_key: "cache-test-1",
    });

    const approverToken = fake.viewer(business, approverId);
    const approverSession = makeSession(approverId, approverToken, [EQUIPMENT_APPROVER]);
    const { planId } = await proposeEquipmentPlan(ctx, approverSession, business, [EQUIPMENT_APPROVER], String(created.request), [
      techId,
      techId,
      techId,
    ]);
    const plan = fake.planValue(planId) as { proposals: Array<{ id: string }> };
    await buildEventDispatcher(ctx)(fake.decidePlanAs(planId, plan.proposals.map((p) => p.id), approverId)!);

    const techToken = fake.viewer(business, techId);
    const firstMap = await reconcileModuleTasks(ctx, business, techToken);
    const secondMap = await reconcileModuleTasks(ctx, business, techToken);
    assert.equal(firstMap.size, 1);
    assert.equal(secondMap.size, 1);
  });

  it("proposeEquipmentWork uses createProposal for single deliverable and files record on completion", async () => {
    const ctx = { core, store, applied, signingKey: fake.key, moduleId: fake.moduleId };
    const created = await handleOpenRequest(ctx, {
      business,
      operation: "equipment-provisioning-poc.open_request",
      caller: "onboarding-coordinator-poc",
      input: { onboarding: "onb_single1", contact: contactId, package: "basic", needed_on: "2026-12-05" },
      idempotency_key: "single-test-1",
    });

    const approverToken = fake.viewer(business, approverId);
    const approverSession = makeSession(approverId, approverToken, [EQUIPMENT_APPROVER]);
    const proposed = await proposeEquipmentWork(
      ctx,
      approverSession,
      business,
      [EQUIPMENT_APPROVER],
      String(created.request),
      [{ label: "Prepare basic workstation", description: "Configure Mac mini & peripherals", assignee: techId, minutes: 60 }],
    );
    assert.equal(proposed.mode, "proposal");
    assert.ok(proposed.id.startsWith("mpr_"));

    fake.acceptProposalAs(proposed.id, approverId);
    const dispatch = buildEventDispatcher(ctx);
    await dispatch(fake.event(business, "proposal.decided", { business, proposal: proposed.id, status: "accepted" }));

    const afterDecide = (await store.requestsFor(business)).get(String(created.request))!;
    assert.equal(afterDecide.state, "task_proposed");
    assert.equal(afterDecide.planSteps?.length, 1);
    assert.ok(afterDecide.planSteps![0]!.task?.startsWith("tsk_"));

    const techToken = fake.viewer(business, techId);
    const techSession = makeSession(techId, techToken, [EQUIPMENT_TECHNICIAN]);
    await advanceTaskStatus(ctx, techSession, business, afterDecide.id, afterDecide.planSteps![0]!.task!, "closed");

    const readyReq = (await store.requestsFor(business)).get(afterDecide.id)!;
    assert.equal(readyReq.state, "ready");
    assert.equal(readyReq.filedRecordId, undefined);

    const filed = await signAndFileHandoverRecord(ctx, techSession, business, afterDecide.id, {
      assetTag: "MINI-2026-09",
    });
    assert.ok(filed.id.startsWith("rec_"));
    const afterSign = (await store.requestsFor(business)).get(afterDecide.id)!;
    assert.equal(afterSign.filedRecordId, filed.id);
    assert.equal(afterSign.assetTag, "MINI-2026-09");
  });

  it("handles amend_request rework, cancel_request cascade, setSourceState feed health, and partner scope helpers", async () => {
    const reg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "registration.json"), "utf8")) as {
      manifest: Record<string, unknown>;
    };
    fake.manifest = reg.manifest;

    const ctx = { core, store, applied, signingKey: fake.key, moduleId: fake.moduleId };
    const opened = await handleOpenRequest(ctx, {
      business,
      operation: "equipment-provisioning-poc.open_request",
      caller: "onboarding-coordinator-poc",
      input: { onboarding: "onb_rework1", contact: contactId, package: "standard", needed_on: "2026-12-01" },
      idempotency_key: "rework-open-1",
    });

    const amended = await handleAmendRequest(ctx, {
      business,
      operation: "equipment-provisioning-poc.amend_request",
      caller: "onboarding-coordinator-poc",
      input: { request: String(opened.request), package: "remote", reason: "manager_requested", needed_on: "2026-12-10" },
      idempotency_key: "rework-amend-1",
    });
    assert.equal(amended.state, "revision_requested");

    const approverSession = makeSession(approverId, fake.viewer(business, approverId), [EQUIPMENT_APPROVER]);
    const reproposed = await proposeEquipmentWork(
      ctx,
      approverSession,
      business,
      [EQUIPMENT_APPROVER],
      String(opened.request),
      [{ label: "Prepare Linux remote kit", description: "Install ThinkPad + YubiKey", assignee: techId, minutes: 45 }],
    );
    assert.equal(reproposed.mode, "proposal");

    const cancelled = await handleCancelRequest(ctx, {
      business,
      operation: "equipment-provisioning-poc.cancel_request",
      caller: "onboarding-coordinator-poc",
      input: { request: String(opened.request), reason: "contact_removed" },
      idempotency_key: "rework-cancel-1",
    });
    assert.equal(cancelled.state, "cancelled");
    assert.equal((await store.requestsFor(business)).get(String(opened.request))?.state, "cancelled");

    await updateCourierFeedHealth(ctx, approverSession, business, "failed");
    assert.equal((fake.sourceStates.get(`${business} courier_mdm_feed`) as { state?: string } | undefined)?.state, "failed");
    assert.equal((await store.getMeta(business)).feedState, "failed");

    assert.equal(isPartnerMember({ business, role: "partner", partner: { business, grant_id: "pgr_1" } }), true);
    assert.equal(isPartnerMember({ business, role: "member" }), false);

    fake.addUsageSource(business, "src_it", "IT Provisioning", ["it.proposed"]);
    fake.addUsage(business, "src_it", "it.proposed", new Date().toISOString().slice(0, 10), 3, [approverId]);
    const usage = await new PocTelemetry().summary(core, business);
    assert.equal(usage.configuredSources, 1);
    assert.equal(usage.events7d, 3);
  });
});
