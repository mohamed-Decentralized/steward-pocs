import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkAndEscalatePhase1Sla,
  completeProvisioningPhase,
  computePhaseProgress,
  isFeedDispatchPaused,
  proposeFromOutsideReply,
  reassignEquipmentTask,
} from "../lib/workflows/v3-phases.ts";
import type { EquipmentRequest } from "../lib/store.ts";

function makeReq(overrides: Partial<EquipmentRequest> = {}): EquipmentRequest {
  return {
    id: "req_v3_1",
    key: "EQR-99",
    onboarding: "onb_1",
    contact: "cnt_1",
    package: "standard",
    neededOn: "2026-12-15",
    state: "task_proposed",
    task: "tsk_1",
    assignee: "per_noah",
    updatedAt: "2026-11-25T08:00:00Z",
    activity: [],
    ...overrides,
  };
}

describe("POC 4 Version 3 Workflows", () => {
  it("enforces sequential 4-phase provisioning (order -> configure -> ship -> handover)", () => {
    const req = makeReq();
    assert.equal(computePhaseProgress(req).currentPhase, "order");

    const invalid = completeProvisioningPhase(req, "ship");
    assert.equal(invalid.ok, false);

    assert.equal(completeProvisioningPhase(req, "order").ok, true);
    assert.equal(computePhaseProgress(req).currentPhase, "configure");
    assert.equal(computePhaseProgress(req).percent, 25);

    assert.equal(completeProvisioningPhase(req, "configure").ok, true);
    assert.equal(completeProvisioningPhase(req, "ship").ok, true);
    assert.equal(completeProvisioningPhase(req, "handover").ok, true);
    assert.equal(computePhaseProgress(req).percent, 100);
  });

  it("reassigns equipment task, withdraws prior notices, and escalates >24h Phase 1 SLA", async () => {
    const req = makeReq();
    const notices: string[] = [];
    const withdrawn: string[] = [];
    const posts: string[] = [];
    let updatedAssignee = "";

    const core = {
      async updateTaskStatus(_b: string, _t: string, body: { assignee?: string }) {
        updatedAssignee = body.assignee || "";
      },
      async notifyMember(_b: string, body: { member: string; title: string }) {
        notices.push(`${body.member}:${body.title}`);
        return { id: `ntc_${notices.length}` };
      },
      async withdrawNotice(_b: string, body: { id: string }) {
        withdrawn.push(body.id);
      },
      async createBoardPost(_b: string, body: { title?: string }) {
        posts.push(body.title || "");
        return { id: "pst_1" };
      },
    };

    const reassigned = await reassignEquipmentTask(core, "biz_1", req, "per_carlos");
    assert.equal(reassigned.ok, true);
    assert.equal(updatedAssignee, "per_carlos");
    assert.equal(req.assignee, "per_carlos");
    assert.equal(notices.length, 1);

    // Reassign again to verify prior notice is withdrawn
    await reassignEquipmentTask(core, "biz_1", req, "per_noah");
    assert.deepEqual(withdrawn, ["ntc_1"]);

    // Escalate >24h Phase 1 SLA once (deduplicated)
    const nowMs = new Date("2026-11-27T10:00:00Z").getTime();
    assert.equal(await checkAndEscalatePhase1Sla(core, "biz_1", req, "per_lead", nowMs), true);
    assert.equal(await checkAndEscalatePhase1Sla(core, "biz_1", req, "per_lead", nowMs), false);
    assert.equal(posts.length, 1);
  });

  it("turns untrusted outside.answered replies into human createProposal citing outside_send", async () => {
    const req = makeReq();
    let capturedOutsideSend = "";
    const res = await proposeFromOutsideReply(
      {
        async createProposal(_b, body) {
          capturedOutsideSend = body.outside_send;
          return { id: "mpr_outside_1" };
        },
      },
      "biz_1",
      req,
      {
        assignee: "per_noah",
        outsideSendId: "mos_123",
        outsideMessageN: 2,
        replyParts: ["Courier tracking #TRK-9981", "ETA Dec 12"],
      },
    );
    assert.equal(res.proposalId, "mpr_outside_1");
    assert.equal(capturedOutsideSend, "mos_123");
    assert.equal(req.outsideProposalId, "mpr_outside_1");
    assert.equal(isFeedDispatchPaused("failed"), true);
    assert.equal(isFeedDispatchPaused("connected"), false);
  });
});
