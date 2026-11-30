# POC 4: Equipment Provisioning

A **linked-mode** Steward module. Its dashboard is a separate local website and uses Steward sign-in.

## What it demonstrates

1. Onboarding Coordinator calls the signed `open_request` operation through Steward.
2. The operation is idempotent with `AppliedOnce`.
3. An Equipment Approver signs in and proposes a three-step Steward delivery plan, selecting an Equipment Technician for each step.
4. A person accepts or rejects each item as one human decision in Steward.
5. Each assigned Equipment Technician advances only their own linked Steward task through Start, Wait and Done.
6. The module observes the plan and task events, marks the request ready, sends an owner notice when appropriate, and publishes status back to Onboarding Coordinator.

## Workspace features

- Friendly request cards with equipment package, requested date, IT owner and linked Steward-task state.
- A three-step IT delivery runbook: equipment, access checklist and first-day handover.
- Human-approved grouped proposals with separate equipment, access and handover technicians.
- Task controls are shown only to the assigned Equipment Technician; the approver monitors plan-level status.
- Waiting, blocked and ready filters with live summary totals.
- Equipment Approvers can record and clear a blocker; blocked status is shared with Onboarding Coordinator after the updated registration is accepted.
- Steward notices tell business owners when work is blocked or the full IT delivery plan is ready; a cleared blocker withdraws its open notice.
- Board mentions are read only after Steward delivers them and receive status-only acknowledgements.
- A short timeline explains what happened without treating Board posts as workflow commands.

Board posts document status. They never cause a module to do work.

## Local development

Copy `.env.example` to `.env.local`, supply sandbox credentials after later registration, then run:

```sh
npm install
PORT=8795 npm run dev
```

Open `http://localhost:8795`. The app starts Steward sign-in at:

```text
GET /steward/signin
GET /auth/callback
GET /logout
```

Steward's relay reaches:

```text
POST /steward/events
POST /steward/operations/open_request
GET  /steward/health
POST /task-status
```

`STEWARD_MODULE_ID` is required only when you later test signed Board posting after registration.

## Storage

This learning POC keeps its per-business request list and operation idempotency answers in a local, gitignored `.poc-data/` JSON file so Next.js's separate development routes can share them. Session data remains in memory. Production code must use durable, encrypted, per-business storage.
