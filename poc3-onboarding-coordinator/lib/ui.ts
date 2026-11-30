import { DASHBOARD_ENHANCE_SCRIPT } from "../../shared/client-script.ts";
import { getPackageSpec } from "../../shared/packages.ts";
import { type UsageSummary } from "../../shared/telemetry.ts";
import {
  addDays,
  buildSharedStyles,
  deadline,
  esc,
  getHireProfile as getBaseHireProfile,
  registerHireProfile,
  renderRefusedPage,
  HIRE_PROFILES,
  type ActivityView,
  type BusinessView,
  type HireProfile,
  type PersonView,
} from "../../shared/ui-base.ts";

export { esc, registerHireProfile, HIRE_PROFILES };
export type { ActivityView, BusinessView, HireProfile, PersonView };

export function getHireProfile(contactId?: string, packageKey?: string): HireProfile {
  return getBaseHireProfile(contactId, packageKey);
}

export interface ProjectOption {
  id: string;
  key_prefix?: string;
  name: string;
  archived_at?: string | null;
  owner?: string;
}

export interface CaseView {
  id: string;
  jobKind?: "onboard_hire" | "role_transfer" | "offboard_exit";
  caseKey?: string;
  contact: string;
  request?: string;
  requestKey?: string;
  package: string;
  state: string;
  neededOn: string;
  updatedAt: string;
  activity: ActivityView[];
  completed?: boolean;
  isDemo?: boolean;
  welcomeDraft?: string;
  welcomeDraftStatus?: "awaiting_approval" | "sent" | "discarded";
  boardMentions?: string[];
  reviewer?: string;
  reviewerName?: string;
  suggestedManager?: string;
  suggestedManagerName?: string;
  suggestedEmail?: string;
  sourceEmail?: string;
  sourceEmailSubject?: string;
  assignmentNote?: string;
  sourceRef?: string;
  captureTitle?: string;
  captureCriteria?: string[];
  sourceItems?: Array<{ type: string; id: string }>;
  aiRecommendedPackage?: string;
  aiRoleHint?: string;
  aiDepartmentHint?: string;
  aiNeededOnHint?: string;
  aiCostMicroUsd?: number;
  region?: string;
  unitId?: string;
  buddyId?: string;
  buddyName?: string;
  securityLeadId?: string;
  securityLeadName?: string;
  securityStatus?: "pending" | "scheduled" | "cleared";
  buddyStatus?: "pending" | "scheduled" | "ready";
  skipLevelApprover?: string;
  skipLevelGateStatus?: "pending" | "approved" | "declined";
  freeBusyConflict?: string;
  aiStepSpends?: Array<{ step: string; microUsd: number; at: string }>;
  aiCapWarning?: boolean;
  aiWelcomeDraftSubject?: string;
  aiWelcomeDraftBody?: string;
  aiItSpecTitle?: string;
  complianceDocs?: {
    offerSigned?: boolean;
    ndaSigned?: boolean;
    securityPolicySigned?: boolean;
  };
  legalHold?: boolean;
  aiItSpecCriteria?: string[];
  notices?: Array<{ noticeId: string; key: string; memberId: string; reason: "action_needed" | "info"; sentAt: string }>;
  revisionReason?: string;
  outsideSendId?: string;
  outsideStatus?: string;
  outsideSummary?: string;
  guestKeyId?: string;
  guestScope?: string;
  guestStatus?: string;
  guestAcceptedAt?: string;
  projectId?: string;
  projectKey?: string;
  projectTitle?: string;
  askId?: string;
  askStatus?: string;
  askChoice?: string;
  askTicks?: string[];
  askNote?: string;
}

interface StatusMeta {
  label: string;
  tone: "waiting" | "progress" | "bad" | "good";
  step: number;
  summary: string;
}

const STATUS_MAP: Record<string, StatusMeta> = {
  received: { label: "Received", tone: "waiting", step: 1, summary: "Onboarding case created; sending equipment request to IT." },
  requested: { label: "Waiting on IT", tone: "waiting", step: 2, summary: "IT received the hardware request and is assigning a technician." },
  revision_requested: { label: "Revision Sent to IT", tone: "waiting", step: 2, summary: "Updated hardware package or start date sent to IT for re-planning." },
  approval_pending: { label: "IT Awaiting Approval", tone: "waiting", step: 2, summary: "IT proposed hardware tasks — owner approval is needed in Steward." },
  task_proposed: { label: "IT Preparing Kit", tone: "progress", step: 2, summary: "IT technicians are provisioning hardware." },
  blocked: { label: "Blocked by IT", tone: "bad", step: 2, summary: "IT flagged a hardware blocker in Steward." },
  ready: { label: "Day-1 Prep", tone: "good", step: 3, summary: "Hardware is ready! Finish manager sign-off, welcome email, and close handoff." },
  cancelled: { label: "Cancelled / Erased", tone: "bad", step: 1, summary: "Onboarding cancelled mid-flight; IT request cancelled and guest portal revoked." },
};

function statusOf(item: CaseView): StatusMeta {
  if (item.completed) {
    return { label: "Completed", tone: "good", step: 4, summary: "Onboarding finished and closed." };
  }
  return STATUS_MAP[item.state] ?? { label: item.state.replace(/_/g, " "), tone: "waiting", step: 2, summary: "In progress" };
}

function matches(item: CaseView, filter: string): boolean {
  if (filter === "all") return !item.completed && item.state !== "cancelled";
  if (filter === "attention") {
    return item.state === "blocked" || item.askChoice === "not_ready" || (item.state === "ready" && !item.completed) || !item.reviewer;
  }
  if (filter === "waiting") {
    return item.state === "received" || item.state === "requested" || item.state === "revision_requested" || item.state === "approval_pending";
  }
  if (filter === "in_progress") return item.state === "task_proposed";
  if (filter === "blocked") return item.state === "blocked";
  if (filter === "ready") return item.state === "ready" && !item.completed;
  if (filter === "completed") return Boolean(item.completed);
  if (filter === "cancelled") return item.state === "cancelled";
  return item.state === filter;
}

function renderStepper(item: CaseView): string {
  const st = statusOf(item);
  const blocked = item.state === "blocked";
  const stages = [
    { num: 1, label: "Hire Received" },
    { num: 2, label: "IT Hardware" },
    { num: 3, label: "Day-1 Welcome & Sign-Off" },
    { num: 4, label: "Completed" },
  ];
  return `<div class="stepper" aria-label="Onboarding stages">${stages
    .map((stage, idx) => {
      const cls =
        blocked && stage.num === 2
          ? "blocked"
          : stage.num < st.step || (item.completed && stage.num === 4)
            ? "done"
            : stage.num === st.step
              ? "current"
              : "";
      const mark = cls === "done" ? "✓" : blocked && stage.num === 2 ? "!" : String(stage.num);
      return `<span class="step-pill ${cls}"><span class="dot">${mark}</span>${esc(stage.label)}</span>${idx < stages.length - 1 ? `<span class="step-sep">›</span>` : ""}`;
    })
    .join("")}</div>`;
}

export function refused(code: string, message: string): string {
  return renderRefusedPage("Onboarding Coordinator", code, message, "#0f766e");
}

export function askFragmentHtml(item: CaseView): string {
  const profile = getHireProfile(item.contact, item.package);
  const pkgSpec = getPackageSpec(item.package);
  const due = deadline(item.neededOn);
  const equipStatus = statusOf(item);
  const equipReadiness =
    item.state === "ready"
      ? "ready and verified complete by IT"
      : item.state === "blocked"
        ? "blocked in IT provisioning"
        : item.state === "task_proposed"
          ? "approved and currently being prepared by IT"
          : item.state === "approval_pending"
            ? "awaiting owner approval in Steward"
            : "queued with IT";
  const welcomeStatus = item.isDemo
    ? "local demo case (prepare manual welcome instructions)"
    : item.welcomeDraftStatus === "sent"
      ? "approved and sent to the new hire"
      : item.welcomeDraftStatus === "discarded"
        ? "discarded in Steward Out-Tray (re-draft if needed)"
        : item.welcomeDraft
          ? "staged in Steward Out-Tray awaiting approval"
          : item.state === "ready"
            ? "not staged yet (ready to draft in Onboarding Coordinator)"
            : "pending hardware completion";
  const guestStatus = item.guestKeyId
    ? `Pre-Day-1 Guest Portal ${item.guestStatus || "invited"}`
    : "direct Day-1 email (no Guest Portal key issued)";
  const recentActivity = item.activity.slice(-3).reverse();

  return `<div>
  <h4>Day-1 Onboarding Readiness: ${esc(profile.name)} (${esc(item.requestKey || item.id)})</h4>
  <p><strong>Role &amp; Team:</strong> ${esc(profile.role)} · ${esc(profile.department)} · <strong>Target Start:</strong> ${esc(item.neededOn)} (${esc(due.label)})</p>
  <p><strong>Hardware Package:</strong> ${esc(pkgSpec.label)} — ${esc(profile.hardware)} · <strong>IT Status:</strong> ${esc(equipStatus.label)} (${esc(equipReadiness)})</p>
  <p><strong>Hiring Program:</strong> ${esc(item.projectKey ? `${item.projectKey}${item.projectTitle ? ` · ${item.projectTitle}` : ""}` : "Default program")} · <strong>Hiring Manager:</strong> ${esc(item.reviewerName || "Assigned reviewer")}</p>
  <p><strong>Welcome Email:</strong> ${esc(welcomeStatus)} · <strong>Arrival Access:</strong> ${esc(guestStatus)}</p>
  ${item.sourceEmailSubject ? `<p><strong>Source Email:</strong> "${esc(item.sourceEmailSubject)}"</p>` : ""}
  <p><strong>Steward Calendar Milestones:</strong> Equipment Ready on ${esc(item.neededOn)} · Manager Check-in on ${esc(addDays(item.neededOn, 1))} · First-Week Review on ${esc(addDays(item.neededOn, 7))}</p>
  ${recentActivity.length > 0 ? `<p><strong>Recent Updates:</strong> ${recentActivity.map((a) => esc(a.label)).join(" → ")}</p>` : ""}
  <ul id="ask-criteria-list">
    <li id="ask-item-crit_equip">Item 1 — Hardware Readiness: ${esc(pkgSpec.label)} (${esc(profile.hardware)}) for ${esc(profile.name)} is ${esc(equipReadiness)} (${esc(item.requestKey || "pending IT request")}) before ${esc(item.neededOn)}.</li>
    <li id="ask-item-crit_access">Item 2 — Manager and Role Scope: Hiring manager (${esc(item.reviewerName || "assigned reviewer")}) confirms ${esc(profile.role)} (${esc(profile.department)}) team onboarding scope and Day-1 point of contact.</li>
    <li id="ask-item-crit_accounts">Item 3 — Accounts and Permissions: Core workplace accounts, SSO credentials, and ${esc(profile.department)} permissions are provisioned for ${esc(profile.name)}'s start on ${esc(item.neededOn)}.</li>
    <li id="ask-item-crit_welcome">Item 4 — Welcome and Arrival Access: Day-1 welcome message (${esc(welcomeStatus)}) and onboarding instructions (${esc(guestStatus)}) are ready for ${esc(profile.name)}.</li>
    <li id="ask-item-crit_checkin">Item 5 — Onboarding Milestones: Calendar milestones are aligned: hardware handover on ${esc(item.neededOn)}, manager check-in on ${esc(addDays(item.neededOn, 1))}, and first-week review on ${esc(addDays(item.neededOn, 7))}.</li>
  </ul>
</div>`;
}

export function guestPortalPage(
  business: string,
  businessName: string,
  item: CaseView,
  helpers: Array<{ id: string; roleWords?: string }>,
  activeKeyStatus?: string,
): string {
  const profile = getHireProfile(item.contact, item.package);
  const st = statusOf(item);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Welcome ${esc(profile.name)} · Day-1 Onboarding</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f1f5f9; color: #0f172a; padding: 2rem 1rem; line-height: 1.5; }
    .portal { max-width: 640px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 2rem; box-shadow: 0 4px 12px rgb(0 0 0 / 0.05); }
    .eyebrow { font-size: 0.74rem; text-transform: uppercase; font-weight: 800; color: #0f766e; letter-spacing: 0.04em; }
    h1 { margin: 0.35rem 0 0.75rem; font-size: 1.5rem; }
    .pill { display: inline-block; padding: 0.25rem 0.7rem; border-radius: 9999px; background: #f0fdfa; color: #0f766e; font-size: 0.8rem; font-weight: 700; border: 1px solid #99f6e4; }
    .card-sec { margin-top: 1.25rem; padding-top: 1.15rem; border-top: 1px solid #e2e8f0; }
    .card-sec h2 { font-size: 0.9rem; font-weight: 700; margin-bottom: 0.4rem; }
    ul { margin: 0.4rem 0 0 1.2rem; color: #334155; font-size: 0.9rem; }
  </style>
</head>
<body>
  <main class="portal">
    <span class="eyebrow">${esc(businessName)} · Day-1 Onboarding Portal</span>
    <h1>Welcome, ${esc(profile.name)}</h1>
    <span class="pill">${esc(st.label)}</span>
    <p style="margin-top:0.8rem;color:#475569;">${esc(st.summary)} · Target Start Date: <strong>${esc(item.neededOn)}</strong></p>

    <div class="card-sec">
      <h2>Your Hardware Kit</h2>
      <p style="color:#334155;">${esc(profile.hardware)} — <strong>${item.state === "ready" ? "Ready for Day 1" : "Being prepared by IT"}</strong></p>
    </div>

    <div class="card-sec">
      <h2>Your Day-1 Contacts</h2>
      <ul>
        ${helpers.length > 0 ? helpers.map((h) => `<li><strong>${esc(h.roleWords || "Onboarding Coordinator")}</strong> · <code>${esc(h.id)}</code></li>`).join("") : `<li>HR Onboarding &amp; IT Setup Team</li>`}
      </ul>
      ${activeKeyStatus ? `<p style="margin-top:0.75rem;font-size:0.78rem;color:#64748b;">Portal status: ${esc(activeKeyStatus)} (${esc(business)})</p>` : ""}
    </div>
  </main>
</body>
</html>`;
}

export function dashboard(
  business: string,
  businessName: string,
  businesses: BusinessView[],
  cases: CaseView[],
  people: PersonView[],
  canViewCases: boolean,
  filter: string,
  notice?: string,
  viewerName?: string,
  orgUnits: string[] = [],
  busySummary?: string,
  readOnly = false,
  projects: ProjectOption[] = [],
  activeProjectId?: string,
  v2Meta?: {
    sharedClientCount?: number;
    usage?: UsageSummary;
    programFilter?: string;
    programStats?: Array<{ id: string; label: string; total: number; ready: number }>;
    totalAllCount?: number;
  },
): string {
  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0];
  const counts = {
    all: cases.filter((item) => matches(item, "all")).length,
    attention: cases.filter((item) => matches(item, "attention")).length,
    waiting: cases.filter((item) => matches(item, "waiting")).length,
    in_progress: cases.filter((item) => matches(item, "in_progress")).length,
    blocked: cases.filter((item) => matches(item, "blocked")).length,
    ready: cases.filter((item) => matches(item, "ready")).length,
    completed: cases.filter((item) => matches(item, "completed")).length,
    cancelled: cases.filter((item) => matches(item, "cancelled")).length,
  };

  const tabs = [
    { id: "all", label: "Active", count: counts.all },
    { id: "attention", label: "Needs action", count: counts.attention },
    { id: "waiting", label: "Waiting on IT", count: counts.waiting },
    { id: "in_progress", label: "IT Preparing", count: counts.in_progress },
    { id: "blocked", label: "Blocked", count: counts.blocked },
    { id: "ready", label: "Day-1 Ready", count: counts.ready },
    ...(counts.completed > 0 ? [{ id: "completed", label: "Completed", count: counts.completed }] : []),
    ...(counts.cancelled > 0 ? [{ id: "cancelled", label: "Cancelled", count: counts.cancelled }] : []),
  ]
    .map(
      (t) => `<a class="filter-tab ${filter === t.id ? "active" : ""}" href="/?business=${encodeURIComponent(business)}&filter=${t.id}"><span>${esc(t.label)}</span><span class="count-pill">${t.count}</span></a>`,
    )
    .join("");

  const filtered = cases.filter((item) => matches(item, filter));

  const cardsHtml = !canViewCases
    ? `<div class="empty-state"><h2>Onboarding Coordinator role required</h2><p>Your account needs the <code>onboarding_coordinator</code> role in <strong>${esc(businessName)}</strong> to manage onboarding cases.</p></div>`
    : filtered.length === 0
      ? `<div class="empty-state"><h2>${filter === "all" ? "No active onboarding cases" : "No cases in this view"}</h2><p>${filter === "all" ? "Open any Contact in Steward and click Assign to Onboarding Coordinator to begin." : "Try switching back to Active cases."}</p>${filter !== "all" ? `<a class="btn btn-secondary reset-link" href="/?business=${encodeURIComponent(business)}&filter=all">Show Active (${counts.all})</a>` : ""}</div>`
      : filtered
          .map((item) => {
            const st = statusOf(item);
            const due = deadline(item.neededOn);
            const profile = getHireProfile(item.contact, item.package);
            const managerId = item.reviewer || item.suggestedManager || "";
            const managerName = item.reviewerName || item.suggestedManagerName;
            const managerOpts = people
              .map((p) => `<option value="${esc(p.id)}"${p.id === managerId ? " selected" : ""}>${esc(p.name)}</option>`)
              .join("");
            const itUrl = `http://localhost:8795/?business=${encodeURIComponent(business)}${item.request ? `#req-${encodeURIComponent(item.request)}` : ""}`;
            const canDoDayOne = item.state === "ready" && !item.completed;

            const managerAndSignOffHtml = `
              <div class="box">
                <div class="box-head">
                  <span class="eyebrow">Hiring Manager &amp; Day-1 Sign-Off</span>
                  ${item.askStatus === "answered" ? `<span class="tag accent">✓ ${esc(item.askChoice === "ready" ? "Verified Ready" : item.askChoice || "Answered")}</span>` : item.askStatus === "open" ? `<span class="tag">Awaiting Sign-Off</span>` : ""}
                </div>
                ${people.length > 0 ? `
                  <form action="/reviewer" method="post" class="inline-row" style="margin-bottom:0.65rem;">
                    <input type="hidden" name="business" value="${esc(business)}">
                    <input type="hidden" name="case" value="${esc(item.id)}">
                    <label class="muted-note" for="mgr-${esc(item.id)}">Manager:</label>
                    <select id="mgr-${esc(item.id)}" name="reviewer" class="input" required>${managerOpts}</select>
                    <button type="submit" class="btn btn-secondary">Save</button>
                  </form>
                ` : ""}
                <div class="inline-row">
                  ${activeProject ? `
                    <form action="/ask-readiness" method="post">
                      <input type="hidden" name="business" value="${esc(business)}">
                      <input type="hidden" name="case" value="${esc(item.id)}">
                      <input type="hidden" name="project" value="${esc(activeProject.id)}">
                      <button type="submit" class="btn btn-secondary">${item.askStatus === "open" ? "Re-send Day-1 Sign-Off" : `Ask ${esc(managerName || "Manager")} for Day-1 Sign-Off`}</button>
                    </form>
                    ${item.askStatus === "open" ? `
                      <a href="https://sandbox.runsteward.ai/approvals" target="_blank" class="btn btn-secondary">Answer in Steward Out-Tray ↗</a>
                      <form action="/withdraw-ask" method="post">
                        <input type="hidden" name="business" value="${esc(business)}">
                        <input type="hidden" name="case" value="${esc(item.id)}">
                        <button type="submit" class="btn btn-danger-outline">Cancel Ask</button>
                      </form>
                    ` : ""}
                  ` : `<span class="muted-note">Create a Hiring Program project in Steward to enable manager sign-off requests.</span>`}
                </div>
                ${item.askTicks?.length ? `<p class="muted-note" style="margin-top:0.45rem;">Signed criteria (${item.askTicks.length}/5): <code>${esc(item.askTicks.join(", "))}</code></p>` : ""}
                ${item.askNote ? `<p class="muted-note" style="margin-top:0.35rem;">Manager note: "${esc(item.askNote)}"</p>` : ""}
              </div>
            `;

            const isRealContact = !item.isDemo && item.contact.startsWith("cnt_") && !item.contact.startsWith("cnt_cap_");
            const activeCase = !item.completed && item.state !== "cancelled";

            const aiAndRelayHtml = activeCase
              ? `
                <details class="box" style="margin-top:0.55rem;">
                  <summary style="cursor:pointer;font-size:0.84rem;font-weight:700;color:var(--ink);">Calendar Schedules &amp; Offboarding</summary>
                  <form action="/assign-stakeholders" method="post" class="inline-row" style="margin-top:0.6rem;justify-content:space-between;">
                    <input type="hidden" name="business" value="${esc(business)}">
                    <input type="hidden" name="case" value="${esc(item.id)}">
                    <span class="muted-note">Push 6 onboarding milestone dates (IT Ship, Day-1, Manager 1:1, Buddy, Security, Week-1) to Steward Calendar.</span>
                    <button type="submit" class="btn btn-secondary">Sync 6 Calendar Schedules</button>
                  </form>
                  <form action="/offboard-case" method="post" class="inline-row" style="margin-top:0.5rem;justify-content:space-between;">
                    <input type="hidden" name="business" value="${esc(business)}">
                    <input type="hidden" name="case" value="${esc(item.id)}">
                    <span class="muted-note">Employee leaving? Revokes guest access, withdraws asks, and triggers IT asset return.</span>
                    <button type="submit" class="btn btn-danger-outline">Offboard &amp; Reclaim Hardware</button>
                  </form>
                </details>

              ${item.request ? `
                <details class="box" ${item.askChoice === "not_ready" || item.state === "revision_requested" ? "open" : ""}>
                  <summary style="cursor:pointer;font-size:0.84rem;font-weight:700;color:var(--ink);">
                    ${item.askChoice === "not_ready" ? "⚠ Manager Requested Not-Ready Revision — Amend IT Order" : "Amend IT Equipment Package / Date (RPC)"}
                  </summary>
                  <form action="/amend-equipment" method="post" class="inline-row" style="margin-top:0.65rem;flex-wrap:wrap;gap:0.5rem;">
                    <input type="hidden" name="business" value="${esc(business)}">
                    <input type="hidden" name="case" value="${esc(item.id)}">
                    <select name="package" class="input">
                      <option value="standard"${item.package === "standard" ? " selected" : ""}>Standard Kit</option>
                      <option value="remote"${item.package === "remote" ? " selected" : ""}>Remote Kit</option>
                      <option value="basic"${item.package === "basic" ? " selected" : ""}>Basic Kit</option>
                    </select>
                    <select name="reason" class="input">
                      <option value="manager_requested"${(item.revisionReason || (item.askChoice === "not_ready" ? "manager_requested" : "")) === "manager_requested" ? " selected" : ""}>Manager requested change</option>
                      <option value="wrong_kit"${item.revisionReason === "wrong_kit" ? " selected" : ""}>Wrong kit selected</option>
                      <option value="delayed"${item.revisionReason === "delayed" ? " selected" : ""}>Start date moved / delayed</option>
                      <option value="other"${item.revisionReason === "other" ? " selected" : ""}>Other</option>
                    </select>
                    <input type="date" name="needed_on" class="input" value="${esc(item.neededOn)}">
                    <button type="submit" class="btn btn-secondary">Send Revision to IT</button>
                  </form>
                </details>
              ` : ""}
            `
              : "";

            const welcomeAndCloseHtml = canDoDayOne
              ? `
              <div class="box highlight">
                <div class="box-head">
                  <span class="eyebrow">Step 3 · Day-1 Welcome &amp; Completion</span>
                </div>

                <!-- A. Welcome Email -->
                <div style="margin-bottom:0.85rem;padding-bottom:0.85rem;border-bottom:1px solid var(--accent-border);">
                  <div class="box-title" style="margin-bottom:0.25rem;">1. Welcome Email (Steward Out-Tray)</div>
                  ${item.isDemo ? `
                    <p class="muted-note">Local demo hire (no Steward Contact email). Assign a real Contact in Steward to queue an Out-Tray email.</p>
                  ` : item.welcomeDraft ? `
                    <div class="inline-row">
                      <span class="tag accent">${item.welcomeDraftStatus === "sent" ? "✓ Sent via Steward" : item.welcomeDraftStatus === "discarded" ? "Discarded in Out-Tray" : "Queued for Human Approval"}</span>
                      ${item.welcomeDraftStatus !== "sent" && item.welcomeDraftStatus !== "discarded" ? `<a href="https://sandbox.runsteward.ai/approvals" target="_blank" class="btn btn-secondary">Review &amp; Send in Out-Tray ↗</a>` : ""}
                    </div>
                  ` : `
                    <form action="/draft-welcome" method="post" class="inline-row">
                      <input type="hidden" name="business" value="${esc(business)}">
                      <input type="hidden" name="case" value="${esc(item.id)}">
                      <button type="submit" class="btn btn-primary">Prepare Welcome Email Draft</button>
                      <span class="muted-note">Staged in Steward Out-Tray for final send.</span>
                    </form>
                  `}
                </div>

                <!-- B. Optional Pre-Day-1 Candidate Portal -->
                <details style="margin-bottom:0.85rem;padding-bottom:0.85rem;border-bottom:1px solid var(--accent-border);" ${item.guestKeyId ? "open" : ""}>
                  <summary style="cursor:pointer;font-size:0.86rem;font-weight:700;color:var(--ink);">
                    2. Pre-Day-1 Welcome Page ${item.guestKeyId ? `· (${esc(item.guestStatus || "pending")})` : "(Optional — Before Company Login Exists)"}
                  </summary>
                  <div style="margin-top:0.55rem;">
                    ${item.guestKeyId ? `
                      <div class="inline-row">
                        <span class="tag accent">Invite: ${esc(item.guestStatus || "awaiting_approval")}</span>
                        ${item.guestStatus === "awaiting_approval" ? `<a href="https://sandbox.runsteward.ai/approvals" target="_blank" class="btn btn-secondary">Approve Guest Invite in Steward ↗</a>` : `<a href="/guest/${esc(item.id)}?business=${encodeURIComponent(business)}" target="_blank" class="btn btn-secondary">Open Welcome Page ↗</a>`}
                        <form action="/revoke-guest" method="post">
                          <input type="hidden" name="business" value="${esc(business)}">
                          <input type="hidden" name="case" value="${esc(item.id)}">
                          <button type="submit" class="btn btn-danger-outline">Revoke Access</button>
                        </form>
                      </div>
                    ` : `
                      <form action="/invite-guest" method="post" class="inline-row">
                        <input type="hidden" name="business" value="${esc(business)}">
                        <input type="hidden" name="case" value="${esc(item.id)}">
                        <input type="hidden" name="name" value="${esc(profile.name)}">
                        <input type="email" name="email" class="input" placeholder="Personal email for Day-1 link" value="${esc(item.suggestedEmail || "")}" required style="min-width:220px;">
                        <button type="submit" class="btn btn-secondary">Send Day-1 Welcome Page Invite</button>
                      </form>
                    `}
                  </div>
                </details>

                <!-- C. Finish Onboarding -->
                <form action="/complete-onboarding" method="post" class="inline-row" style="justify-content:space-between;">
                  <input type="hidden" name="business" value="${esc(business)}">
                  <input type="hidden" name="case" value="${esc(item.id)}">
                  <span class="muted-note">Done with Day-1 prep? Closes the Steward handoff cleanly.</span>
                  <button type="submit" class="btn btn-primary">Complete Onboarding &amp; Close Handoff</button>
                </form>
              </div>
            `
              : "";

            return `
            <article id="case-${esc(item.id)}" class="work-card ${item.state === "blocked" || item.state === "cancelled" ? "is-blocked" : ""}" data-sources="${esc(item.contact)}">
              <div class="card-header">
                <div class="person-block">
                  <div class="avatar">${esc(profile.avatar)}</div>
                  <div>
                    <div class="title-row">
                      <h2>${esc(profile.name)}</h2>
                      ${item.caseKey ? `<span class="tag mono">${esc(item.caseKey)}</span>` : ""}
                      <span class="tag">${esc(profile.role)}</span>
                      <span class="tag">${esc(profile.department)}</span>
                      ${item.projectTitle ? `<span class="tag">${esc(item.projectKey ? `${item.projectKey} · ${item.projectTitle}` : item.projectTitle)}</span>` : ""}
                      <span class="tag accent">${item.isDemo ? "Local Demo" : item.captureTitle ? "📝 In-Tray Capture" : item.sourceEmail ? "✉ Steward Email" : "Steward Contact"}</span>
                    </div>
                    <div class="sub-line"><strong>${esc(getPackageSpec(item.package).label)}:</strong> ${esc(profile.hardware)}</div>
                    <div class="meta-line">
                      <span class="deadline ${due.tone}">${esc(due.label)}</span>
                      <span>·</span>
                      <a href="${itUrl}" target="_blank">IT Equipment (${esc(item.requestKey || "Pending")}) ↗</a>
                      ${item.state === "approval_pending" ? `<span>·</span><a href="https://sandbox.runsteward.ai/modules" target="_blank">Approve IT Plan in Steward ↗</a>` : ""}
                    </div>
                  </div>
                </div>
                <span class="status-chip ${st.tone}"><span class="status-dot"></span>${esc(st.label)}</span>
              </div>

              ${renderStepper(item)}

              <div class="card-body">
                <div class="main-col">
                  <div class="box ${item.state === "blocked" ? "danger" : item.state === "ready" ? "success" : ""}">
                    <div class="box-head">
                      <span class="box-title">${esc(st.summary)}</span>
                      <span class="tag accent">${esc(item.jobKind === "offboard_exit" ? "Employee Exit" : item.jobKind === "role_transfer" ? "Role Transfer" : "New Hire")}</span>
                    </div>
                    ${item.sourceEmailSubject ? `<p class="muted-note" style="margin-top:0.25rem;">Source email: "${esc(item.sourceEmailSubject)}"</p>` : ""}
                    ${item.assignmentNote ? `<p class="muted-note" style="margin-top:0.25rem;"><strong>Assignment note:</strong> &ldquo;${esc(item.assignmentNote)}&rdquo;</p>` : ""}
                    ${item.captureTitle ? `<p class="muted-note" style="margin-top:0.25rem;">In-Tray note (${esc(item.sourceRef || "capture")}): "${esc(item.captureTitle)}"</p>` : ""}
                    ${item.freeBusyConflict ? `<p class="muted-note" style="margin-top:0.35rem;color:#b45309;font-weight:600;">⚠ Calendar Conflict: ${esc(item.freeBusyConflict)}</p>` : ""}
                  </div>

                  ${aiAndRelayHtml}
                  ${welcomeAndCloseHtml}
                  ${activeCase ? managerAndSignOffHtml : ""}
                </div>

                <aside class="side-col">
                  <div class="box">
                    <div class="box-head"><span class="eyebrow">Scope &amp; Ownership</span></div>
                    <ul class="side-list">
                      <li><span>Hiring Manager</span><strong>${esc(item.reviewerName || item.suggestedManagerName || "Unassigned")}</strong></li>
                    </ul>
                  </div>
                  <div class="box" style="margin-top:0.65rem;">
                    <div class="box-head">
                      <span class="eyebrow">Compliance Docs</span>
                      ${item.complianceDocs?.offerSigned && item.complianceDocs?.ndaSigned && item.complianceDocs?.securityPolicySigned ? `<span class="tag" style="background:#ecfdf3;color:#067647;">All Verified ✓</span>` : `<span class="tag">Pending</span>`}
                    </div>
                    <div style="display:flex;gap:0.35rem;flex-wrap:wrap;margin-top:0.35rem;">
                      ${(
                        [
                          ["offerSigned", "offer", "Offer"],
                          ["ndaSigned", "nda", "NDA"],
                          ["securityPolicySigned", "security", "Security Policy"],
                        ] as const
                      )
                        .map(([field, docSlug, label]) => {
                          const ok = Boolean(item.complianceDocs?.[field]);
                          return `<span style="display:inline-flex;align-items:center;gap:0.2rem;">
                            <form action="/records" method="post" style="display:inline;">
                              <input type="hidden" name="business" value="${esc(business)}">
                              <input type="hidden" name="case" value="${esc(item.id)}">
                              <input type="hidden" name="action" value="toggle_doc">
                              <input type="hidden" name="field" value="${field}">
                              <input type="hidden" name="redirect" value="home">
                              <button type="submit" class="${ok ? "tag" : "btn-ghost-sm"}" style="${ok ? "background:#ecfdf3;color:#067647;border:1px solid #abefc6;cursor:pointer;" : "cursor:pointer;"}">${ok ? "✓ " : ""}${label}</button>
                            </form>
                            <a href="/compliance-doc?business=${encodeURIComponent(business)}&amp;case=${encodeURIComponent(item.id)}&amp;doc=${docSlug}" target="_blank" class="btn-ghost-sm" title="Open ${label} template for ${esc(profile.name)}" style="padding:0.15rem 0.4rem;font-size:0.72rem;">Doc ↗</a>
                          </span>`;
                        })
                        .join("")}
                    </div>
                  </div>
                  <div class="box" style="margin-top:0.65rem;">
                    <div class="box-head"><span class="eyebrow">Steward Calendar (6 Schedules)</span></div>
                    <ul class="side-list">
                      <li><span>IT Ship / Prep</span><strong>${esc(addDays(item.neededOn, -2))}</strong></li>
                      <li><span>Day-1 &amp; Badge</span><strong>${esc(item.neededOn)}</strong></li>
                      <li><span>Manager Check-in</span><strong>${esc(addDays(item.neededOn, 1))}</strong></li>
                      <li><span>Buddy Coffee</span><strong>${esc(addDays(item.neededOn, 2))}</strong></li>
                      <li><span>Security Audit</span><strong>${esc(addDays(item.neededOn, 3))}</strong></li>
                      <li><span>First-Week Review</span><strong>${esc(addDays(item.neededOn, 7))}</strong></li>
                    </ul>
                  </div>
                </aside>
              </div>

              <details class="timeline-details">
                <summary><span>Activity log (${item.activity.length})</span><span>▾</span></summary>
                <ul class="timeline-list">
                  ${item.activity
                    .slice(-6)
                    .reverse()
                    .map((a) => `<li><span>${esc(a.label)}</span><time>${esc(new Date(a.at).toLocaleString())}</time></li>`)
                    .join("")}
                </ul>
              </details>
            </article>
          `;
          })
          .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Onboarding Coordinator · Steward</title>
  <style>${buildSharedStyles("#0f766e", "#115e59", "#f0fdfa", "#99f6e4")}</style>
</head>
<body>
  <header class="top-bar">
    <div class="top-inner">
      <div class="brand-group">
        <div class="brand-icon">HR</div>
        <div><span class="brand-name">Onboarding Coordinator</span><span class="business-pill">${esc(businessName)}</span></div>
      </div>
      <div class="top-actions">
        ${canViewCases ? `<span class="role-badge" data-steward-role="onboarding_coordinator">Onboarding Coordinator</span>` : ""}
        <a href="http://localhost:8795/?business=${encodeURIComponent(business)}" class="nav-pill">IT Provisioning (:8795) ↗</a>
        <a href="http://localhost:8796/?business=${encodeURIComponent(business)}" class="nav-pill">Client Portal (:8796) ↗</a>
        ${viewerName ? `<span class="user-greeting">${esc(viewerName)}</span>` : ""}
        <a href="/logout" class="signout-link">Sign out</a>
      </div>
    </div>
  </header>

  <main class="container">
    <div class="toolbar-row">
      <div class="toolbar-group">
        <form action="/" method="get" class="switcher-form">
          <input type="hidden" name="filter" value="${esc(filter)}">
          <label for="biz-select">Business</label>
          <select id="biz-select" name="business" onchange="this.form.submit()">
            ${businesses.map((b) => `<option value="${esc(b.id)}"${b.id === business ? " selected" : ""}>${esc(b.name)}</option>`).join("")}
          </select>
        </form>

        ${canViewCases ? `
          <form action="/select-program" method="post" class="switcher-form">
            <input type="hidden" name="business" value="${esc(business)}">
            <label for="prog-select">Hiring Program</label>
            ${projects.length > 0 ? `
              <select id="prog-select" name="project">
                ${projects.map((p) => `<option value="${esc(p.id)}"${p.id === activeProject?.id ? " selected" : ""}>${esc(p.key_prefix ? `${p.key_prefix} · ${p.name}` : p.name)}</option>`).join("")}
              </select>
              <button type="submit" class="btn-ghost-sm">Set</button>
              ${v2Meta?.sharedClientCount && v2Meta.sharedClientCount > 0 ? `<span class="tag accent" title="External clients viewing this Hiring Program">Client Shared (${v2Meta.sharedClientCount})</span>` : ""}
            ` : `<a href="https://sandbox.runsteward.ai/projects" target="_blank" class="btn-ghost-sm">+ Create Project in Steward ↗</a>`}
          </form>
        ` : ""}
      </div>

      ${canViewCases ? `
        <div class="toolbar-group" style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
          ${v2Meta?.usage ? `<span class="tag" title="Privacy-preserving 7d telemetry sources">Telemetry: ${v2Meta.usage.events7d} events / 7d (${v2Meta.usage.configuredSources} src)</span>` : ""}
          <a href="/records?business=${encodeURIComponent(business)}" class="btn btn-secondary">Records &amp; Audit</a>
          <a href="/records?business=${encodeURIComponent(business)}&amp;format=csv" class="btn btn-secondary">Export Audit CSV</a>
          <a href="https://sandbox.runsteward.ai/contacts" target="_blank" class="btn btn-primary">+ Assign Contact in Steward ↗</a>
        </div>
      ` : ""}
    </div>

    <section class="summary-strip">
      <div class="summary-title">
        <h1>New-Hire Onboarding</h1>
        <p>Hand over Contacts from Steward → track IT laptop prep → finish Day-1 welcome &amp; sign-off.${busySummary ? ` · Today: ${esc(busySummary)}` : ""}</p>
      </div>
      <div class="metrics-grid">
        <a href="/?business=${encodeURIComponent(business)}&filter=all" class="metric-card ${filter === "all" ? "is-active" : ""}"><span class="metric-label">Active</span><span class="metric-number">${counts.all}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=waiting" class="metric-card ${filter === "waiting" || filter === "in_progress" ? "is-active" : ""}"><span class="metric-label">With IT</span><span class="metric-number">${counts.waiting + counts.in_progress}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=ready" class="metric-card ${filter === "ready" ? "is-active" : ""}"><span class="metric-label">Day-1 Ready</span><span class="metric-number">${counts.ready}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=blocked" class="metric-card ${filter === "blocked" ? "is-active" : ""}"><span class="metric-label">Blocked</span><span class="metric-number">${counts.blocked}</span></a>
      </div>
    </section>

    ${readOnly ? `<div class="attention-banner"><strong>Read-only retention mode:</strong> Edits are disabled while retaining existing onboarding records.</div>` : ""}
    ${
      canViewCases && v2Meta?.programStats?.length
        ? `<div class="toolbar-row" style="margin-bottom:0.85rem;padding-top:0;">
            <div class="toolbar-group" style="gap:0.4rem;flex-wrap:wrap;">
              <span class="eyebrow" style="margin-right:0.25rem;">Cohort Filter:</span>
              <a href="/?business=${encodeURIComponent(business)}&amp;filter=${encodeURIComponent(filter)}&amp;program=all" class="${(v2Meta.programFilter || "all") === "all" ? "btn btn-primary" : "btn-ghost-sm"}" style="padding:0.28rem 0.65rem;font-size:0.78rem;">All (${v2Meta.totalAllCount ?? cases.length})</a>
              ${v2Meta.programStats
                .map(
                  (ps) =>
                    `<a href="/?business=${encodeURIComponent(business)}&amp;filter=${encodeURIComponent(filter)}&amp;program=${encodeURIComponent(ps.id)}" class="${v2Meta.programFilter === ps.id ? "btn btn-primary" : "btn-ghost-sm"}" style="padding:0.28rem 0.65rem;font-size:0.78rem;">${esc(ps.label)} (${ps.total} hires · ${ps.ready} ready)</a>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    ${notice ? `<div class="notice-bar"><span>${esc(notice)}</span></div>` : ""}

    ${canViewCases ? `
      <details class="work-card">
        <summary style="padding:0.75rem 1.15rem;cursor:pointer;font-size:0.85rem;font-weight:700;color:var(--ink-2);">
          + Local Demo Case (Simulated without a Steward Contact)
        </summary>
        <form action="/new-hire" method="post" style="padding:0 1.15rem 1rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:0.65rem;align-items:end;">
          <input type="hidden" name="business" value="${esc(business)}">
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.78rem;font-weight:600;">Candidate Name<input type="text" name="name" class="input" placeholder="e.g. Jordan Lee" required></label>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.78rem;font-weight:600;">Role<input type="text" name="role" class="input" placeholder="Backend Engineer" required></label>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.78rem;font-weight:600;">Department${orgUnits.length > 0 ? `<select name="department" class="input">${orgUnits.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join("")}</select>` : `<input type="text" name="department" class="input" placeholder="Engineering" required>`}</label>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.78rem;font-weight:600;">Kit<select name="package" class="input"><option value="standard">Standard Kit (MacBook Pro + 4K)</option><option value="remote">Remote Kit (ThinkPad + YubiKey)</option><option value="basic">Basic Kit (14" MacBook + Display)</option></select></label>
          <label style="display:flex;flex-direction:column;gap:0.25rem;font-size:0.78rem;font-weight:600;">Start Date<input type="date" name="needed_on" class="input" value="${new Date().toISOString().slice(0, 10)}" required></label>
          <button type="submit" class="btn btn-secondary">Create Demo Case</button>
        </form>
      </details>
    ` : ""}

    <nav class="filter-bar">${tabs}</nav>
    <section class="cards-stack">${cardsHtml}</section>
  </main>
  ${DASHBOARD_ENHANCE_SCRIPT}
</body>
</html>`;
}
