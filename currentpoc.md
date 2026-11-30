Here is a **v5.0 Story Plan** designed to upgrade the POCs from normal happy-path flows into **complex, real-world failure, AI, external-vendor, partner, telemetry, and legal/compliance scenarios** — covering the remaining Steward SDK capabilities (`completeAi`, `sendOutside`, `capture` In-Tray triage, rejection/change-order loops, external telemetry, client shares, and legal holds).

No files or branches have been modified yet.

---

### The v5.0 Story: **"Acme Global Hiring Wave — Vendor Delays, AI Intake, Rejection Rework & Legal Hold"**

#### Cast & Roles
- **HR / Business Owner (You):** Runs onboarding in Steward & POC 3 (`:8794`).
- **Two Contrasting Hires:**
  1. **Maya Lin (Remote Senior Engineer):** Starts from a messy forwarded email / In-Tray note (`capture`), needs a custom kit, triggers an **AI kit recommendation** + **Manager Rejection Rework Loop** + **External Courier API (`sendOutside`)** + **Handover Sign-Off (`fileRecord`)**.
  2. **Liam Patel (Withdrawn Contractor):** Placed on a client-shared project (`listClientShares`), **cancels mid-flight** (contact archived / email deleted), triggering cross-module cancellation & deletion receipts.
- **Hiring Manager:** Confirms or **rejects** Day-1 readiness inside Steward Out-Tray (`askPerson` with `not_ready` note & failed checkboxes).
- **In-House IT + Outsourced MSP Partner (`partner` role):** Fulfill tasks and vendor dispatches.
- **Records Keeper & Legal Admin:** Inspects write-once PDFs and tests **Legal Hold** blocking deletion.

---

### Chapter-by-Chapter Story Flow

#### Chapter 1: Messy AI Intake & In-Tray `capture` Triage *(Upgrades POC 3)*
- **What happens in the story:** Instead of picking a neat Contact card, a recruiter drops a quick unstructured note in **Steward In-Tray** (*"Urgent remote hire Maya Lin starting Monday, needs Linux-ready laptop + YubiKey, Cloud team"*) or forwards an email (`email.captured`). HR clicks **`Start Onboarding`** (`onboard_hire` supporting **`capture`** + `email` + `contact`).
- **Complex SDK capabilities exercised:**
  - **`completeAi`** (`POST /{business}/ai/complete`): POC 3 passes the untrusted email/capture text in `parts[]` with a strict JSON `output_schema` (`recommended_package`, `needed_on`, `role`, `department`, `urgency_reason`) through **Steward's AI Gateway** (`monthly_ai_cap_usd` metered, prompt-injection wrapped, zero external AI keys in POC 3).
  - **`made: { id, key }`** on **`finishAssignment`**: When done, Steward's In-Tray entry updates cleanly to `"Made into ONB-..."` linking back to the case.
  - **UI:** Case card shows an **`AI Suggested (verify before confirming)`** badge sourced from the email/capture pointer (`data-sources`).

#### Chapter 2: Manager Rejects Readiness → Automated Change-Order Loop *(Upgrades POC 3 ↔ POC 4)*
- **What happens in the story:** IT finishes preparing a *Standard Kit*, and HR sends the Day-1 Readiness Ask (`askPerson`) to the Hiring Manager. Inside Steward Out-Tray, the Manager spots a problem: **unticks `crit_equip`**, selects **`Not ready yet`**, and writes *"Maya is remote — switch to Remote Kit + YubiKey and re-ship"*.
- **Complex SDK capabilities exercised:**
  - **`ask.answered` (`choice: "not_ready"`, `ticks`, `note`)**: Instead of only logging the rejection, POC 3 detects `not_ready` + failed `crit_equip`, marks the onboarding stage **`Revision Requested`**, and displays the Manager's exact feedback banner.
  - **2nd Cross-Module RPC (`offers` / `callModule`) — `equipment-provisioning-poc.amend_request`:** HR clicks **"Send Revision to IT"** -> POC 3 calls POC 4 via signed Steward RPC -> POC 4 reopens `EQR-...` from `ready` back to `requested` (or `amendment_needed`), raises an **`action_needed` `notifyMember` alert**, and forces IT to propose a revised **`createProposal`** task for the upgrade!

#### Chapter 3: External Courier / MDM Dispatch via Steward Relay *(Upgrades POC 4)*
- **What happens in the story:** Once IT approves the amended task and configures Maya's ThinkPad + YubiKey, IT shouldn't pretend shipping just happens locally — IT dispatches a **shipment/MDM webhook** to a mock local Logistics/MDM service (e.g., `/api/mock-courier` or standalone mock port `:8796`) **only through Steward (`sendOutside`)**.
- **Complex SDK capabilities exercised:**
  - **`sendOutside`** + **`manifest.outside_sources`** + **`outside.answered`**: All vendor credentials stay inside Steward; owner sees Steward's consent warning for external services (`no-direct-ai` compliant, non-AI courier relay).
  - **`setSourceState`**: Live **"Vendor / Courier Sync Health"** badge at the top of POC 4 (e.g., *MDM & Courier Connected* vs *Degraded / Timeout*).
  - Delivery confirmation webhook triggers IT's final task completion -> IT enters real courier tracking # + serial in **Sign & File Handover Receipt (`fileRecord`)**.

#### Chapter 4: App Telemetry & Outsourced Partner Scoping *(Upgrades Shared / POC 3 / POC 4)*
- **What happens in the story:** Leadership wants to see onboarding adoption metrics without tracking individuals, and an external **IT Partner** (`role: "partner"`) helps on ticket queues without seeing HR salaries, emails, or company contacts.
- **Complex SDK capabilities exercised:**
  - **`UsageTracker` (`sendUsageEvents`), `listUsage`, `listUsageSources`**: Privacy-preserving HMAC-hashed event tracking (`case_opened`, `ask_sent`, `handover_filed`, `ai_parsed`) feeding a live **Throughput & Usage** strip in the dashboard.
  - **`partner` viewer boundary (`partner.ended`)**: Partner users see only role-gated queues (`equipment_technician`) without triggering `partner_not_allowed` refusals on forbidden directory/email calls.

#### Chapter 5: Client Project Sharing *(Optional POC 5 `fragments` Portal or Extension)*
- **What happens in the story:** For contractor **Liam Patel**, an external client company (*Apex Client Co.*) has a live project share in Steward and wants to check contractor laptop/Day-1 status without seeing employee emails or internal tasks.
- **Complex SDK capabilities exercised:**
  - **`listClientShares` + `client_share.changed` + `getFirstNames`**: Real-time verification of live shares (`revoked` cuts access immediately) inside a small **`page_mode: "fragments"`** portal (`guest_pages: ["/client"]`), showing only staff first names (`getFirstNames`) when enabled.

#### Chapter 6: Mid-Flight Cancellation, Legal Hold & Conformance Audit *(Across POC 3 + POC 4)*
- **What happens in the story:** Liam's offer falls through mid-provisioning, **and** Maya's sealed handover receipt is tested under a company **Legal Hold**:
  1. **Cascade Cancellation (`contact.changed` / `email.deleted`):** Deleting Liam's email/contact in Steward causes POC 3 to erase Liam's case, revoke any guest key (`revokeGuestKey`), withdraw open asks (`withdrawAsk`), **notify POC 4 via a new `equipment-provisioning-poc.cancel_request` RPC**, clear IT alerts (`withdrawNotice`), and emit **`createDeletionReceipt`**.
  2. **Records Keeper & Legal Hold Test:** Assigning **Records Keeper** in Steward to inspect/download Maya's write-once handover PDF (`equipment_handover`), placing a **Legal Hold** in Steward, toggling switch-off (`module.disabled (mode: delete)`) to observe Steward withholding deletion until the hold is released, and running the **`steward-conformance`** binary against both POCs!

---

### Impact on Branching & Steward Registration (`v5.0`)
1. **Separate branch:** We'll branch cleanly from the current working state before changing anything (e.g., `poc-v5-complex-workflows`), keeping current `v4.0` intact as a clean checkpoint.
2. **Registration & Consent Testing Bonus:** Because v5.0 adds `completeAi`, `sendOutside`, `usage`, new `offers`/`calls` (`amend_request`, `cancel_request`), and client-share/capture capabilities, updating `registration.json` in Sandbox (`steward modules update`) will also exercise **Steward's wider-access owner re-consent flow** (`pending owner review`).
3. **Phased Delivery:** We can roll this out cleanly in phases:
   - **Phase A:** Chapter 1 & 2 (AI intake + `capture` + Manager `not_ready` Rework Loop + POC 4 `amend_request` RPC)
   - **Phase B:** Chapter 3 & 4 (`sendOutside` mock courier + `setSourceState` + `UsageTracker` / `listUsage` + partner guard)
   - **Phase C:** Chapter 6 (Cascade cancellation `cancel_request`, `steward-conformance`, Legal Hold & Records Keeper verification) *(plus optional Phase D for Chapter 5 `fragments` Client Share portal)*.

---

How does this storyline look to you? Tell me if you want to adjust any part (or skip/prioritize specific chapters), and confirm when you're ready for me to create the new branch and start **Phase A**!    