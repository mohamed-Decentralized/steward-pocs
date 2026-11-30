# How POC 3 & POC 4 Work Together (Plain-Language Walkthrough)

This guide explains the full end-to-end onboarding and equipment provisioning flow in **everyday language** — clearly showing **which app/screen you are on**, **who each person is**, and **how every Steward SDK feature fits into the updated workflow**.

---

### First, Who and What Are in This Story

* **You (HR / Onboarding Coordinator / Business Owner):** You run onboarding and approvals using **Steward** (`https://sandbox.runsteward.ai`) and the **Onboarding Coordinator app**.
* **Isla Eze (the New Hire):** She just accepted a job offer. She does **not** have a company account yet, so her details live as a **Contact** inside Steward's Contacts list.
* **The Hiring Manager (Reviewer):** An existing employee (auto-suggested from Steward reporting lines) who confirms Isla is ready for Day 1.
* **The IT Approver & IT Technician:** Existing employees in the IT team who review the hardware package, propose deliverables, and set up Isla's laptop.
* **The 4 Apps You Will See:**
  1. **Steward** (`https://sandbox.runsteward.ai`) — your main workspace (holds your Contacts, Email, Projects, Calendar, Tasks, Out-Tray, Board, and Approvals).
  2. **Onboarding Coordinator app** (`http://localhost:8794`) — the HR onboarding web app (`onboarding-coordinator-poc`).
  3. **Equipment Provisioning app** (`http://localhost:8795`) — the IT hardware setup web app (`equipment-provisioning-poc`).
  4. **Client Onboarding Portal** (`http://localhost:8796`) — the `fragments`-mode external client sponsor portal (`client-portal-poc`).

---

### Why Steward Needs All These Features (The Big Picture)

Think of **Steward** as a strict security guard sitting between your company data and outside apps.
Instead of letting the **Onboarding Coordinator** or **Equipment Provisioning** apps freely scan all company emails or assign random tasks to staff, Steward forces apps to:
1. Only read the exact Contact or email **you explicitly hand over** (never storing copies of private records).
2. Ask **a human for approval** before creating real tasks or sending real emails.
3. Prove **who approved what**, show live context inside Steward without keeping copies, and **delete local data** when work finishes.

---

### The Step-by-Step Story Across All 14 Areas of the Steward SDK

---

#### 1. Work Delegation & Handoffs
**Why you need it:** An app should not secretly scan all of your company's contacts or emails on its own. Work only starts when **you** pick one specific person (or captured onboarding email) in Steward and hand it to the app.

**What happens:**
1. **In Steward**, you go to **Contacts** (or click **`+ Assign Contact in Steward ↗`** from the Onboarding Coordinator toolbar), open **Isla Eze**, scroll to **Related items**, and click **Assign to Onboarding Coordinator** (`Start new-hire onboarding`). *(Standing assignments can also auto-trigger on `email.captured`.)*
2. Steward now hands just Isla Eze's contact over to the **Onboarding Coordinator app (`:8794`)**:
   * **`getAssignment`**: Reads the `onboard_hire` job HR just sent and learns it needs to onboard **Isla Eze**.
   * **`claimAssignmentToken`**: Claims a temporary pass (`X-Steward-Grant`) that lets it read **only Isla Eze** — it cannot see any other company contacts.
   * **`reportAssignment`**: Places 3 milestone dates onto **your Steward Calendar** (*Equipment ready*, *Manager check-in*, *First-week review*) so the schedule lives in Steward.
   * **`answerRequest`**: If you click **Ask Onboarding Coordinator** (`Ask for onboarding status`) on Isla's Steward contact page, the app replies automatically inside Steward with her current stage and target date.
   * **`finishAssignment`**: Later, **only after** IT marks hardware `ready` **and** HR finishes Day-1 prep (welcome draft, Pre-Day-1 guest notification, and manager sign-off), HR clicks **Complete Onboarding & Close Handoff**. That explicitly tells Steward the job is finished (attaching a `made: { id, key }` deep link to `/ONB-<n>`), clears open notices, and revokes any temporary guest access.

*(Note: The HR dashboard also has a collapsed **`+ Local Demo Case`** drawer for quick sandbox testing without a Steward Contact; demo cases are clearly marked `Local Demo` and never fabricate fake Out-Tray emails.)*

---

#### 2. Human-in-the-Loop Proposals & Plans
**Why you need it:** An app should never silently put tasks onto an employee's to-do list without a human checking them first.

**What happens:**
1. Inside the **Equipment Provisioning app (`:8795`)**, the IT Approver sees the incoming hardware request for Isla Eze (`EQR-10` — showing *Standard Kit*, *Remote Kit*, or *Basic Kit* deliverables). No fake "Pending approval" placeholder cards are shown yet.
2. The IT Approver selects **1 Primary Technician** and checks whichever **package deliverables** apply (for example: *Provision & enroll laptop*, *Pack monitor & dock*, *Stage desk setup / shipping*):
   * **1 deliverable checked → `createProposal` (`mpr_...`)**: Submits a single task proposal to **Steward → Out-Tray / Modules**.
   * **2 or more deliverables checked → `createProposalPlan` (`mpp_...`)**: Submits those deliverables together as one atomic multi-step plan in Steward.
3. **In Steward**, the owner reviews and clicks **Accept**.
   * **`getProposal` / `getProposalPlan`**: Steward creates the real task(s), and the Equipment Provisioning app reads back the new task IDs and updates the card from *Needs IT Plan* → *Awaiting Approval* → *Provisioning*.

---

#### 3. Task Management & Queues
**Why you need it:** Once tasks are approved, technicians work on them and both Steward and the Equipment Provisioning app stay in sync.

**What happens:**
* **`listModuleTasks`**: On page load, the **Equipment Provisioning app** reconciles live Steward task statuses and assignees (skipping disk writes when nothing changed).
* **`getTask`**: On `/records/<recordRef>`, fetches the live task title, description, and due date directly from Steward.
* **`getThread`**: On that same record page, fetches live comments/discussion notes written on that task inside Steward.
* **`updateTaskStatus`**: When the IT Technician clicks **Start work**, **Mark waiting**, or **Complete**, Steward updates the real task status (`active`, `waiting`, `closed`) immediately.
* **4-Phase Provisioning & Re-Assignment (`v3-phases.ts`):** POC 4 enforces sequential phase gating (`order → configure → ship → handover`) around atomic proposal plans, supports reassigning open tasks to another `it_tech` (with `withdrawNotice` + `notifyMember`), and auto-escalates Phase 1 tasks open >24h to the IT Lead.

---

#### 4. App-to-App Handoff (Inter-Module RPC & Events)
**Why you need it:** HR uses **Onboarding Coordinator (`:8794`)**, and IT uses **Equipment Provisioning (`:8795`)**. Sending Isla to HR shouldn't require manually re-typing her laptop order in IT.

**What happens:**
* **`callModule`** *(in Onboarding Coordinator)*: As soon as HR receives Isla's assignment, it calls `equipment-provisioning-poc.open_request` through Steward with an `idempotency_key` so retries never duplicate hardware requests. HR can also call **`amend_request`** (when a manager marks `Not ready yet` or requests a kit/date revision) and **`cancel_request`** (when a case is withdrawn, deleted, or erased).
* **Operation Provider (`offers`)** *(in Equipment Provisioning)*: Exposes `/steward/operations/equipment-provisioning-poc.open_request`, `amend_request`, and `cancel_request`, creates **`EQR-10`**, and returns the request ID/key back to HR.
* **`publishEvent`**: Whenever IT updates `EQR-10` (`approval_pending`, `task_proposed`, `blocked`, `ready`), POC 4 emits `equipment-provisioning-poc.request.changed` to POC 3. Deep links (`?business=...#req-...`) jump directly between Isla's HR card and IT card. When `ready` arrives, POC 3 keeps Isla's case open in **Day-1 Prep** rather than closing prematurely.

---

#### 5. Asking a Person (Detailed Day-1 Sign-Off + Live Ask Fragment)
**Why you need it:** Before Day 1, HR wants a fast, structured readiness confirmation from the Hiring Manager right inside Steward's Out-Tray/In-Tray — with full live context instead of generic placeholders.

**What happens:**
1. Inside the **Onboarding Coordinator app (`:8794`)**, you click **Ask [Manager] for Day-1 Sign-Off** on Isla's card.
   * **`askPerson`**: Automatically links the top-toolbar **Hiring Program** project behind the scenes and sends an `onboarding_verify` Ask (`Ready for Day 1` / `Not ready yet`) into the Hiring Manager's **Steward Out-Tray / In-Tray**.
2. Even though POC 3 runs in `"page_mode": "linked"`, it serves Steward's signed **`POST /steward/pages/ask-fragment/<caseId>`** endpoint (`renderAskPage`). When the Hiring Manager opens the Ask in Steward, Steward fetches the live fragment and displays:
   * Isla's role, department, start date, hardware package & IT request status, Hiring Program, welcome draft status, Pre-Day-1 guest portal status, calendar milestones, and recent updates, plus
   * **5 checkable Day-1 criteria** (`crit_equip`, `crit_access`, `crit_accounts`, `crit_welcome`, `crit_checkin`) populated with live details next to Steward's `TICK WHAT APPLIES` checkboxes.
3. **`getAsk`**: Reads the manager's decision (`Ready for Day 1` or `Not ready yet`), ticked criteria, and optional note.
4. **`withdrawAsk`**: Automatically pulls back an open Ask if HR reassigns the Hiring Manager or clicks **Withdraw ask**.

---

#### 6. Team, Roles & Org Structure
**Why you need it:** Both apps populate dropdowns with your real employees, departments, managers, and app permissions without keeping separate HR directory tables.

**What happens:**
* **`listPeople`**: Loads active company staff for selecting Hiring Managers (`POC 3`) and Primary Technicians (`POC 4`).
* **`listReportingLines`**: Reads Steward's reporting chart to auto-suggest each handoff owner's manager as the Hiring Manager.
* **`listUnits` & `listRoles`**: Loads real organizational departments in POC 3's demo new-hire drawer and business directory roles in POC 4.
* **`listModuleRoles`**: Enforces `onboarding_coordinator`, `equipment_approver`, and `equipment_technician` access cleanly in both UIs and API routes.

---

#### 7. Emails & Owner Alerts (Communications & Member Notifications)
**Why you need it:** Outbound emails should never go out unapproved, and IT hardware blockers need immediate owner visibility.

**What happens:**
* **Welcome email safety (`createMessage` & `getMessage`):**
  1. Once Isla's hardware is **Ready**, HR clicks **Prepare welcome draft** in **Onboarding Coordinator** *(available on real Steward Contact handoffs, never fabricated on `Local Demo` cases)*.
  2. **`createMessage`**: Stages the Day-1 welcome draft into **Steward → Out-Tray** for human review (with Steward's 10-second Undo window).
  3. **`getMessage`**: Refreshes pending draft status (`Awaiting approval` → `Sent via Steward` or `Discarded`), skipping API calls once a draft is settled.
* **Blocker & completion alerts (`notifyMember` & `withdrawNotice`):**
  1. If stock runs out, IT opens the collapsible **Report blocker** panel in **Equipment Provisioning** and marks the request blocked.
  2. **`notifyMember`**: Sends an `action_needed` alert to business owners in Steward (and an `info` notice once hardware completes).
  3. **`withdrawNotice`**: Clears the open blocker alert automatically when IT resolves the blocker.

---

#### 8. The Board Collaboration Feed
**Why you need it:** Teams want milestone visibility on Steward's Board, and staff should be able to `@mention` an app for status without risking unintended side effects.

**What happens:**
* **`createBoardPost`**: Both apps post signed milestone updates to their module channel (guarded by a `CooldownGate` if the Board endpoint returns `503`).
* **`getBoardPost`**: When a teammate `@mentions` the app on the Board (`board.mention`), the module reads the post safely and replies status-only without creating tasks or mutations.

---

#### 9. Reading Company Emails, Contacts & Calendar Availability
**Why you need it:** Apps read only the authorized Contact, Email subject, or today's Free/Busy summary on demand — in memory only, never copied permanently to disk.

**What happens:**
* **`getContact`**: Reads Isla's name, job title, and verified email channel live from Steward (used for welcome drafts, lazy IT profile hydration via `hydrateMissingProfiles`, and live Pre-Day-1 guest email pre-fill without persisting emails to JSON).
* **`getEmail`**: Reads the subject of a handed-over or captured email so HR sees which offer/onboarding email started the case.
* **`getFreeBusy`**: Summarizes today's Calendar availability (`busy` / `open`) across both dashboards.

---

#### 10. Projects & Hiring Program Selection
**Why you need it:** New-hire onboarding usually runs under an active company Hiring Program project in Steward rather than linking each employee manually one by one.

**What happens:**
* **`listProjects` & `getProject`**: In **Onboarding Coordinator (`:8794`)**, HR selects the active **Hiring Program** once in the top toolbar (`/select-program`, defaulting automatically to the business's first project). Every Day-1 Readiness Ask automatically attaches to that project behind the scenes and stays synced on `project.changed`.
* **`listClientShares` & `getFirstNames`**: **POC 3** and **POC 5 (`client-portal-poc`)** read owner-managed external client shares (`listClientShares`, refreshed on `client_share.changed`) and resolve owner first names (`getFirstNames` via `NameResolver`) for client-facing portals. *(Note: `addClientShare` / `removeClientShare` do not exist in `contract.ts`; Business Owners manage shares in Steward UI.)*

---

#### 11. Guest Links for Pre-Day-1 New Hires (Guest Keys)
**Why you need it:** Before Day 1, Isla doesn't have an employee login yet, but you may optionally invite her to view **only her own** Day-1 hardware and start-date readiness page (`/guest/<caseId>`).

**What happens:**
1. On Isla's ready card, the **Pre-Day-1 Hire Portal** invite box pre-fills her email live in memory from her Steward Contact (never stored on disk). Clicking **Invite Guest** calls **`requestGuestKey`** locked strictly to her `caseId`.
2. **`setScopeHelpers` & `listScopeHelpers`**: Registers **both** the Onboarding Coordinator and the Hiring Manager as helpers visible on her guest portal page.
3. **`notifyGuest`**: Automatically notifies Isla through Steward if she accepted her guest invite before IT marked her hardware `ready`.
4. **`listGuestKeys` & `revokeGuestKey`**: Tracks guest portal status and revokes her temporary key manually or automatically when HR clicks **Complete Onboarding & Close Handoff**.
5. **POC 5 — External Client-Share Portal (`client-portal-poc`, `:8796`):** Uses `page_mode: "fragments"` with `guest_pages: ["/client", "/status", "/documents"]` to render read-only Hiring Program status and filed compliance documents for external client sponsors without exposing internal HR data or calling staff-only endpoints (`guest_not_allowed`).

---

#### 12. Signed Legal Records, Audit Trail & Data Deletion
**Why you need it:** Companies need tamper-evident handover proof, a full action audit log, and guaranteed cleanup when Steward deletes or pauses data.

**What happens:**
* **`fileRecord` & Records Centre (`/records`)**: Once all approved IT tasks for Isla's request (`EQR-10`) close, **Equipment Provisioning** builds an **Equipment Custody Certificate PDF** and files its SHA-256 hash in Steward (`rec_...`). **Onboarding Coordinator** also exposes `/records` (role-gated for `onboarding_coordinator` / `records_keeper`) and `/usage-export` (AI spend CSV).
* **`createAudit`**: Records all sensitive HR/IT actions (handoffs, proposals, blockers, manager changes, guest invites, sign-offs, completion) in Steward's audit log.
* **Legal Hold vs. Deletion (`module.read_only` & `createDeletionReceipt`)**: On `module.read_only`, modules lock into read-only Legal Hold mode (preserving evidence). When HR closes an assignment (`assignment.ended`), an email/contact is removed (`email.deleted`, `contact.changed`), records are erased (`records.erased`), or a business is purged/disabled in delete mode (`business.purged`, `module.disabled`), local state is wiped, open asks/notices/guest keys are cleared, and `createDeletionReceipt` confirms cleanup back to Steward.

---

#### 13. Shared Speed, Caching & Architecture (`pocs/shared/`)
All active POCs share a common infrastructure layer (`pocs/shared/`) built for fast rendering and safe state updates:
* **`TtlCache` (`cache.ts`) & `CooldownGate`**: Single-flight in-flight request coalescing + short TTL caches for `people`, `units`, `reportingLines`, `projects`, `freeBusy`, and `moduleTasks`.
* **`CatchUpCoordinator` (`lifecycle.ts`)**: Incremental `lastSeq` event cursoring via `listEvents` so dashboards don't replay already-processed history.
* **`AtomicJsonStore` (`store.ts`)**: Per-file write mutex + atomic `.tmp` rename swaps (`keeps_copies_of: []` compliance).
* **`OrgUnitRouter` (`units.ts`) & `NameResolver` (`names.ts`)**: Regional department routing (`APAC`/`EMEA`/`AMERICAS`), 3-hop reporting-line lookup, and cached `getFirstNames` personalization.
* **`NotificationManager` (`notifications.ts`) & `BoardPostManager` (`board.ts`)**: Deduplicated `notifyMember` registry with bulk `withdrawNotice` cleanup and stage-deduplicated Board milestone posts.
* **`AiPipelineHelper` (`ai.ts`) & `PocTelemetry` (`telemetry.ts`)**: Prompt-injection-isolated `parts: string[]` `completeAi` calls, >80% `monthly_ai_cap_usd` warnings, and `UsageTracker` / `listUsage` / `listUsageSources` telemetry.
* **`packages.ts` & `ui-base.ts`**: Shared hardware package deliverable specs (`Standard Kit`, `Remote Kit`, `Basic Kit`), 4-stage visual cards, optimistic form-submit indicators (`client-script.ts`), and cross-app deep links.

---

#### 14. AI Gateway, External Relays, Telemetry & Inbound Webhooks
* **Active AI, External Relay & Telemetry Features (`v2` & `v3`):**
  * **`completeAi`** (`monthly_ai_cap_usd: 5` in POC 3): 4-stage structured pipeline (`extract → classify → draft_welcome || draft_it_spec`) using `parts: string[]` prompt-injection isolation and JSON `output_schema`; AI outputs always stage as Out-Tray drafts (`createMessage`) or Proposals (`createProposal`) for human approval.
  * **`sendOutside` & `outside.answered`**: Dispatches sanitized logistics payloads via `courier-hris-relay`; untrusted `outside.answered` replies in POC 4 are converted into human-approved `createProposal` items citing `outside_send` (`proposeFromOutsideReply`).
  * **`setSourceState`**: Reports `courier_mdm_feed` health (`connected` / `failed`) via `/feed-status` in POC 4 and pauses outbound dispatches when `failed`.
  * **`UsageTracker` (`sendUsageEvents`), `listUsage` & `listUsageSources`**: Tracks hashed usage events and renders live telemetry + `/usage-export` CSV.
* **Excluded Platform-Admin / Owner-Only Features (Not Called by User-Scoped POCs):**
  * `steward modules submit` (staging/prod submission), `intent_sends` platform toggle, `direct_ai` sister-module allowlist, `hipaaReady` / `baa: true` flags, and non-existent `addClientShare` / `removeClientShare` APIs.
* **Active Inbound Webhooks (27 handled across POC 3, POC 4 & POC 5):**
  * **Work Delegation & Mail:** `instruction.given`, `email.captured`, `assignment.ended`, `email.deleted`, `contact.changed`
  * **Proposals & Tasks:** `proposal.decided`, `proposal_plan.decided`, `task.changed`
  * **Cross-Module Pub/Sub & External Relays:** `equipment-provisioning-poc.request.changed`, `outside.answered`
  * **Asks, Guests & Notices:** `ask.answered`, `ask.withdrawn`, `guest.accepted`, `guest.ended`, `notice.done`
  * **Org, Projects, Client Shares & Collaboration:** `module_roles.changed`, `role.changed`, `reporting_line.changed`, `project.changed`, `client_share.changed`, `board.mention`
  * **Lifecycle, Partner & Privacy:** `business.created`, `business.purged`, `module.enabled`, `module.disabled`, `module.read_only`, `partner.ended`, `records.erased`

---

### Quick Summary
1. **Steward** is the central vault holding your real Contacts, Emails, Projects, Tasks, Calendar, Out-Tray, and Approvals.
2. **Onboarding Coordinator (`:8794`)** and **Equipment Provisioning (`:8795`)** stay fast via shared caching (`TtlCache`), keep HR cases open until Day-1 welcome & manager sign-off complete, support flexible 1-task (`createProposal`) or multi-task (`createProposalPlan`) IT delivery, serve live Ask fragments (`/steward/pages/ask-fragment/<caseId>`) in linked mode, and automatically erase local pointers with deletion receipts when work finishes or records are deleted.