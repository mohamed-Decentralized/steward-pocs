import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientPortalStore } from "../lib/store.ts";
import { handlePortalEvent, renderClientPortalFragment, type PortalCoreLike } from "../lib/portal.ts";

describe("POC 5 Client-Share Portal (fragments mode)", () => {
  it("scopes projects by listClientShares, resolves owner first names via getFirstNames, and renders guest pages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poc5-test-"));
    try {
      const store = new ClientPortalStore(join(dir, "portal.json"));
      const receipts: Array<{ event: string; count: number }> = [];
      const core: PortalCoreLike = {
        async clientShares() {
          return { shares: [{ id: "csh_1", project: "prj_shared", client: "cli_1" }] };
        },
        async projects() {
          return {
            projects: [
              { id: "prj_shared", key: "HIR-1", title: "Contractor Hiring Q4", owner: "per_maya" },
              { id: "prj_internal", key: "INT-1", title: "Internal Secret Project", owner: "per_noah" },
            ],
          };
        },
        async firstNames(_biz, project, people) {
          assert.equal(project, "prj_shared");
          assert.ok(people.includes("per_maya"));
          return { names: [{ person: "per_maya", first_name: "Maya" }] };
        },
        async deletionReceipt(_biz, eventId, body) {
          receipts.push({ event: eventId, count: body.deleted });
        },
      };

      await handlePortalEvent(core, store, {
        id: "evt_1",
        type: "equipment-provisioning-poc.request.changed",
        business: "biz_1",
        data: { request: "req_1", onboarding: "onb_1", state: "ready", at: "2026-11-27T10:00:00Z" },
      });
      await store.addDocLink("biz_1", {
        recordId: "rec_1",
        title: "Equipment Custody Certificate",
        projectId: "prj_shared",
        filedAt: "2026-11-27T10:05:00Z",
      });

      const clientHtml = await renderClientPortalFragment(core, store, {
        business: "biz_1",
        pagePath: "/client",
        viewerClientId: "cli_1",
      });
      assert.match(clientHtml, /Contractor Hiring Q4/);
      assert.match(clientHtml, /Maya/);
      assert.doesNotMatch(clientHtml, /Internal Secret Project/);

      const statusHtml = await renderClientPortalFragment(core, store, {
        business: "biz_1",
        pagePath: "/status",
        viewerClientId: "cli_1",
      });
      assert.match(statusHtml, /req_1/);
      assert.match(statusHtml, /Ready for Day 1/);

      const updatedChecklist = await store.toggleChecklistItem("biz_1", "chk_msa");
      assert.equal(updatedChecklist.find((i) => i.id === "chk_msa")?.completed, true);

      const docsHtml = await renderClientPortalFragment(core, store, {
        business: "biz_1",
        pagePath: "/documents",
        viewerClientId: "cli_1",
      });
      assert.match(docsHtml, /Equipment Custody Certificate/);

      // Legal Hold (`module.read_only`) renders banner without wiping data
      await handlePortalEvent(core, store, {
        id: "evt_ro",
        type: "module.read_only",
        business: "biz_1",
        data: {},
      });
      const roHtml = await renderClientPortalFragment(core, store, {
        business: "biz_1",
        pagePath: "/client",
        viewerClientId: "cli_1",
      });
      assert.match(roHtml, /Legal Hold Active/);

      // Erasure (`records.erased`) wipes pointers and emits deletionReceipt
      await handlePortalEvent(core, store, {
        id: "evt_erase",
        type: "records.erased",
        business: "biz_1",
        data: {},
      });
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0]?.event, "evt_erase");
      assert.equal(receipts[0]?.count, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
