# Steward POCs (v3) — End-to-End Workflows

This document maps **every complexity** in the v3 HR & IT Onboarding suite to the exact **Steward SDK workflow**, **human decision point**, and **live UI action**.

---

## 1. Master Cross-Module Architecture

```mermaid
flowchart LR
    S["Steward Sandbox\n(Contacts, Out-Tray, Calendar, Board, Records)"] -->|"1. Handoff (onboard_hire)"| POC3["POC 3: Onboarding Coordinator\n(:8794 · linked)"]
    POC3 -->|"2. listUnits + listReportingLines"| ORG["Regional Routing & 4 Stakeholders\n(HR, Manager, Buddy, Security)"]
    POC3 -->|"3. complete (parts[], output_schema)"| AI["4-Stage AI Pipeline\n(Extract -> Classify -> Drafts)"]
    POC3 -->|"4. callModule (open / amend / cancel)"| POC4["POC 4: Equipment Provisioning\n(:8795 · linked)"]
    POC4 -->|"5. createProposalPlan + updateTaskStatus"| IT["4-Phase IT Delivery\n(Order -> Configure -> Ship -> Handover)"]
    POC4 -->|"6. publishEvent (request.changed)"| POC3
    POC4 -->|"6b. publishEvent (request.changed)"| POC5["POC 5: Client Onboarding Portal\n(:8796 · fragments)"]
    POC5 -->|"7. listClientShares + getFirstNames"| CLI["External Client Pages\n(/client, /status, /documents)"]
    POC4 -->|"8. fileRecord (SHA-256 PDF)"| S
    POC3 -->|"9. finishAssignment (made: /ONB-n)"| S
```

---

## 2. Workflow A — Multi-Person Intake, Regional Routing & 6 Calendar Schedules (`POC 3`)
**Complexity solved:** One hire involves 4 stakeholders (Regional Coordinator, Hiring Manager, Buddy/Mentor, Security Lead) and 6 coordinated milestone dates.

1. **In Steward:** Assign a Contact (or Email/Capture) to **Onboarding Coordinator**.
2. **In POC 3 (`:8794`):**
   - `getAssignment` + `claimAssignmentToken` reads only the authorized hire.
   - `OrgUnitRouter` (`units.ts`) maps department → `APAC` / `EMEA` / `AMERICAS` and walks `listReportingLines` (3 hops) for Hiring Manager + Skip-Level Approver.
3. **In POC 3 Card (`Assign Team & 6 Schedules` → `POST /assign-stakeholders`):**
   - Pick **Region**, **Buddy / Mentor**, and **Security Lead** from `listPeople()`.
   - POC 3 calls `reportAssignment({ dates })` to place **6 milestones** on Steward Calendar:
     - `IT Hardware Ship / Prep` (`-2d`)
     - `Day-1 Orientation & Badge` (`neededOn`)
     - `Manager 1:1 Check-in` (`+1d`)
     - `Buddy Coffee & Team Intro` (`+2d`)
     - `Security & Access Audit` (`+3d`)
     - `First-Week Review` (`+7d`)
   - Posts a deduplicated milestone update to Steward Board (`BoardPostManager`).

---

## 3. Workflow B — 4-Stage AI Pipeline & Skip-Level Approval Gate (`POC 3`)
**Complexity solved:** Untrusted intake text must be analyzed safely without prompt injection, runaway AI cost, or autonomous email/task mutations.

1. **Click `Run 4-Stage AI Pipeline` (`POST /v3-ai-pipeline`):**
   - `runFourStageAiIntake` isolates untrusted text inside `parts: string[]` (`buildSafeAiParts`) and validates JSON against `output_schema`:
     1. **Extract:** `{ name, role, department, startDate, remote, kitHint }`
     2. **Classify:** `{ urgencyScore, seniority, escalate }`
     3. **Draft Welcome:** `{ subject, body, tone }` → staged into Steward **Out-Tray** via `createMessage` (never auto-sent).
     4. **Draft IT Spec:** `{ title, description, acceptanceCriteria }` → used for IT proposal review.
   - Micro-USD spend per step appears on the card (`Cap >80%` alert if nearing `monthly_ai_cap_usd: 5`).
   - Export full spend breakdown at **`http://127.0.0.1:8794/usage-export`**.
2. **Skip-Level VP Approval Gate (`POST /skip-level-ask`):**
   - For senior/VP hires, click **`Send Skip-Level VP Ask`** → sends an `askPerson` check to the skip-level manager in Steward Out-Tray before IT fulfillment proceeds.

---

## 4. Workflow C — 4-Phase IT Provisioning, Re-Assignment & SLA Escalation (`POC 4`)
**Complexity solved:** Hardware delivery spans multiple ordered phases, technician handoffs, >24h bottlenecks, and HR rework loops.

```mermaid
stateDiagram-v2
    [*] --> Order: open_request RPC
    Order --> Configure: Advance Phase (25%)
    Configure --> Ship: Advance Phase (50%)
    Ship --> Handover: Advance Phase (75%)
    Handover --> Ready: fileRecord SHA-256 PDF (100%)
    Order --> Escalated: >24h SLA -> notifyMember + boardPost
    Ready --> RevisionRequested: HR amend_request RPC
    RevisionRequested --> Order: Re-propose plan
```

1. **Propose Plan (`:8795`):** Pick Primary Technician + check 2+ deliverables → `createProposalPlan` → Owner accepts in Steward Out-Tray.
2. **Sequential Phase Gating (`POST /advance-phase`):** Complete phases strictly in order (`order → configure → ship → handover`) via `v3-phases.ts`.
3. **Technician Handoff (`POST /reassign-task`):** Reassign an active task to another tech → `updateTaskStatus`, `withdrawNotice` (clears old tech's alert), and `notifyMember` (alerts new tech).
4. **SLA Escalation (`POST /escalate-sla`):** Sends a deduplicated `action_needed` notice to the IT Lead + posts to Steward Board.
5. **Rework Loop:** If Hiring Manager marks `Not ready yet` on the Day-1 Ask in Steward, HR clicks **Send Revision to IT** (`amend_request` RPC) → POC 4 displays **Revision Requested**.
6. **Compliance Sealing:** When all tasks close, POC 4 seals an **Equipment Custody Certificate PDF** (`fileRecord`) and emits `request.changed` (`ready`) to POC 3 & POC 5.

---

## 5. Workflow D — Conversational External Relay & Feed Circuit Breaker (`POC 3` & `POC 4`)
**Complexity solved:** External vendor/courier replies are untrusted text and external feeds can go down.

1. **Dispatch (`POC 3` → `POST /dispatch-outside`):** Calls `sendOutside` via `courier-hris-relay`.
2. **Human-Gated Proposal (`POC 4` → `POST /propose-outside`):** Turns `outside.answered` reply parts into a human-approved `createProposal` citing `outside_send` (`proposeFromOutsideReply`) — never auto-mutating tasks.
3. **Circuit Breaker (`POC 4` → `/feed-status`):** Reporting `failed` via `setSourceState` pauses new outbound dispatches (`isFeedDispatchPaused`).

---

## 6. Workflow E — Client-Share Portal (`POC 5`) & Legal Hold / Erasure (`POC 3`, `4`, `5`)
**Complexity solved:** External client sponsors need scoped visibility, while Steward enforces strict read-only Legal Hold and verifiable GDPR erasure.

1. **Client-Share Portal (`POC 5` `:8796`, `page_mode: "fragments"`):**
   - Listens to `equipment-provisioning-poc.request.changed`, `client_share.changed`, and `project.changed`.
   - Renders `/client`, `/status`, and `/documents` scoped strictly to `listClientShares` with resolved owner first names (`getFirstNames`).
2. **Records & Audit Centre (`POC 3` `http://127.0.0.1:8794/records`):** Role-gated view of all cases, regions, IT keys, and AI costs.
3. **Legal Hold (`module.read_only`):** Locks all write routes into read-only mode without deleting evidence.
4. **Erasure (`records.erased` / `assignment.ended` / `module.disabled` with `mode: delete`):**
   - Withdraws open asks (`withdrawAsk`), clears notices (`withdrawNotice`), revokes guest keys (`revokeGuestKey`), cascade-cancels IT requests (`cancel_request`), wipes local pointers, and emits `createDeletionReceipt`.
