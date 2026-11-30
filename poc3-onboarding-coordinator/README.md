# POC 3: Onboarding Coordinator

A **linked-mode** Steward module. It opens as its own local site and signs people in through Steward.

## What it demonstrates

1. HR hands a contact, or an email with its sender contact, to the `onboard_hire` job.
2. The module claims the assignment token and reads only that handed contact.
3. It creates an onboarding case and calls Equipment Provisioning through Steward.
4. It receives Equipment Provisioning's status event.
5. It reports equipment, manager check-in and first-week milestones on the handoff owner's Steward Calendar.
6. A person can use **Ask for onboarding status** on the handed contact and receive one safe, sourced status answer.
7. When equipment is ready, an Onboarding Coordinator can prepare a welcome-email draft; Steward holds it for human approval before it can send.
8. It finishes the HR assignment with a sourced report once equipment is ready.
9. It reads a Board mention only after Steward sends one, records it as information, and never treats it as a work command.
10. It can suggest the handoff owner's manager from live Steward reporting lines and lets the coordinator choose the review route.

## Dashboard features

- Friendly onboarding states, status filters and active/waiting/blocked/completed totals.
- A per-case timeline of the handoff, IT request, task progress and completion.
- Due-date warnings for work that is due soon or overdue.
- Calendar milestone chips and a ready-only welcome-draft action.
- A one-off status-answer job for managers who need an update without access to the dashboard.
- Access is limited to people holding the `onboarding_coordinator` module role.
- The review route is a human choice; a reporting line never creates work automatically.

Board updates are visibility only. They do not cause either module to act.

## Local development

Copy `.env.example` to `.env.local`, supply local sandbox credentials when you later register the module, then run:

```sh
npm install
PORT=8794 npm run dev
```

The important Steward endpoints are:

```text
POST /steward/events
GET  /steward/health
GET  /steward/signin
GET  /auth/callback
POST /draft-welcome
POST /reviewer
```

After registering the linked version, set `STEWARD_WEB_CLIENT_ID` from `steward modules keys onboarding-coordinator-poc --show`. Then open `http://localhost:8794`, choose **Sign in with Steward**, and select the business.

`STEWARD_MODULE_ID` is only needed for signed Board posts. It is intentionally absent until a module has been registered; all other module behavior can be developed without it.

## Storage

This learning POC keeps its per-business cases in a local, gitignored `.poc-data/` JSON file so Next.js's separate development routes can share them. A real module needs a per-business encrypted database and durable idempotency storage.
