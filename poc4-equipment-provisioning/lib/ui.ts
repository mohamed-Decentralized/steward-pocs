import { DASHBOARD_ENHANCE_SCRIPT } from "../../shared/client-script.ts";
import { getPackageSpec } from "../../shared/packages.ts";
import { type UsageSummary } from "../../shared/telemetry.ts";
import {
  buildSharedStyles,
  deadline,
  esc,
  getHireProfile as getBaseHireProfile,
  initials,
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

export interface PlanStepView {
  proposal: string;
  label: string;
  assignee?: string;
  assigneeName?: string;
  task?: string;
  status: string;
}

export interface RequestView {
  id: string;
  key: string;
  jobKind?: "open_request" | "reclaim_equipment" | "audit_custody" | "incident_replace";
  onboarding: string;
  contact?: string;
  package: string;
  neededOn: string;
  state: string;
  proposal?: string;
  plan?: string;
  task?: string;
  assignee?: string;
  blockedReason?: string;
  revisionReason?: string;
  cancelledReason?: string;
  updatedAt: string;
  activity: ActivityView[];
  boardMentions?: string[];
  planSteps?: PlanStepView[];
  filedRecordId?: string;
  filedSha256?: string;
  filedAt?: string;
  filedByName?: string;
  assetTag?: string;
  handoverNote?: string;
  currentPhase?: "order" | "configure" | "ship" | "handover";
  completedPhases?: string[];
  phase1EscalatedAt?: string;
  notices?: Array<{ noticeId: string; key: string; memberId: string; reason: "action_needed" | "info"; sentAt: string }>;
  outsideProposalId?: string;
  partialApproval?: boolean;
  collisionPaused?: boolean;
  aiDraftError?: string;
  aiDraftTitle?: string;
}

export interface LiveTaskDetail {
  taskId: string;
  title?: string;
  due?: string;
  description?: string;
  threadMessages: Array<{ id: string; direction: string; at: string; text: string }>;
}

interface StatusMeta {
  label: string;
  tone: "waiting" | "progress" | "bad" | "good";
  step: number;
}

const STATUS_MAP: Record<string, StatusMeta> = {
  requested: { label: "Needs IT Plan", tone: "waiting", step: 1 },
  revision_requested: { label: "Revision Requested", tone: "waiting", step: 1 },
  approval_pending: { label: "Awaiting Steward Approval", tone: "waiting", step: 2 },
  task_proposed: { label: "In Progress", tone: "progress", step: 3 },
  blocked: { label: "Blocked", tone: "bad", step: 1 },
  ready: { label: "Ready", tone: "good", step: 4 },
  cancelled: { label: "Cancelled", tone: "bad", step: 1 },
};

function statusOf(state: string): StatusMeta {
  return STATUS_MAP[state] ?? { label: state.replace(/_/g, " "), tone: "waiting", step: 1 };
}

function matches(item: RequestView, filter: string, approver: boolean, technician: boolean, viewer: string): boolean {
  if (filter === "all") return item.state !== "cancelled";
  if (filter === "attention") {
    const myOpenTask = technician && item.planSteps?.some((s) => s.assignee === viewer && s.task && s.status !== "closed");
    return item.state === "blocked" || (approver && (item.state === "requested" || item.state === "revision_requested")) || Boolean(myOpenTask);
  }
  if (filter === "waiting") return item.state === "requested" || item.state === "revision_requested" || item.state === "approval_pending";
  if (filter === "in_progress") return item.state === "task_proposed";
  if (filter === "blocked") return item.state === "blocked";
  if (filter === "ready" || filter === "completed") return item.state === "ready";
  if (filter === "cancelled") return item.state === "cancelled";
  return item.state === filter;
}

function renderStepper(state: string): string {
  const st = statusOf(state);
  const blocked = state === "blocked";
  const stages = [
    { num: 1, label: "Plan IT Tasks" },
    { num: 2, label: "Owner Approval" },
    { num: 3, label: "Provision & Pack" },
    { num: 4, label: "Ready / Handover" },
  ];
  return `<div class="stepper" aria-label="Provisioning stages">${stages
    .map((stage, idx) => {
      const cls =
        blocked && stage.num === 1
          ? "blocked"
          : stage.num < st.step || (state === "ready" && stage.num === 4)
            ? "done"
            : stage.num === st.step
              ? "current"
              : "";
      const mark = cls === "done" ? "✓" : blocked && stage.num === 1 ? "!" : String(stage.num);
      return `<span class="step-pill ${cls}"><span class="dot">${mark}</span>${esc(stage.label)}</span>${idx < stages.length - 1 ? `<span class="step-sep">›</span>` : ""}`;
    })
    .join("")}</div>`;
}

export function refused(code: string, message: string): string {
  return renderRefusedPage("Equipment Provisioning", code, message, "#2563eb");
}

export function proposalResult(key: string, plan: string, business: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>IT Work Proposed · Equipment Provisioning</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 2.25rem; max-width: 480px; width: 100%; text-align: center; }
    h1 { font-size: 1.35rem; margin-bottom: 0.5rem; }
    p { color: #64748b; font-size: 0.92rem; margin-bottom: 1.25rem; }
    .btn { display: inline-block; background: #2563eb; color: #fff; padding: 0.65rem 1.3rem; border-radius: 9999px; text-decoration: none; font-weight: 600; font-size: 0.9rem; margin: 0.25rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sent to Steward for Approval</h1>
    <p>Proposed IT work for <strong>${esc(key)}</strong> (<code>${esc(plan)}</code>).</p>
    <a href="https://sandbox.runsteward.ai/modules" target="_blank" class="btn" style="background:#0f172a;">Approve in Steward ↗</a>
    <a href="/?business=${encodeURIComponent(business)}" class="btn">Back to Equipment Desk</a>
  </div>
</body>
</html>`;
}

function renderHandoverBox(
  business: string,
  req: RequestView,
  canSign: boolean,
  signerName: string,
  returnTo: "dashboard" | "record",
  recordUrl?: string,
): string {
  if (req.filedRecordId) {
    const filedDate = req.filedAt ? new Date(req.filedAt).toLocaleString() : new Date(req.updatedAt).toLocaleString();
    return `
      <div class="box success">
        <div class="box-head">
          <div>
            <span class="eyebrow">Steward Records · Write-Once Compliance</span>
            <div class="box-title">Hardware Handover Receipt Filed in Steward</div>
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            ${recordUrl ? `<a href="${recordUrl}" class="btn btn-secondary">View Task Record →</a>` : ""}
            <a href="https://sandbox.runsteward.ai/records" target="_blank" class="btn btn-secondary">Open Steward Records ↗</a>
          </div>
        </div>
        <p class="muted-note" style="margin-top:0.25rem;">
          Signed by <strong>${esc(req.filedByName || signerName)}</strong> on ${esc(filedDate)}.
          ${req.assetTag ? `Asset: <code>${esc(req.assetTag)}</code>.` : ""}
          ${req.handoverNote ? `Note: ${esc(req.handoverNote)}.` : ""}
          Stored write-once in Steward Records (3-year retention; readable by Business Records Keepers in Steward).
        </p>
        <details style="margin-top:0.45rem;">
          <summary style="cursor:pointer;font-size:0.78rem;font-weight:600;color:#065f46;">Verification metadata</summary>
          <p style="font-size:0.75rem;color:#065f46;margin-top:0.35rem;word-break:break-all;">
            Record ID: <code>${esc(req.filedRecordId)}</code><br>
            SHA-256: <code>${esc(req.filedSha256 || "")}</code>
          </p>
        </details>
      </div>
    `;
  }

  return `
    <div class="box success">
      <div class="box-head">
        <div>
          <span class="eyebrow">Completed · Ready for Handover Sign-Off</span>
          <div class="box-title">Hardware prepared — ready to hand over</div>
        </div>
        ${recordUrl ? `<a href="${recordUrl}" class="btn btn-secondary">View Task Record →</a>` : ""}
      </div>
      <p class="muted-note" style="margin-top:0.2rem;">
        IT tasks are complete. Optionally sign and file a handover receipt to Steward Records when issuing this hardware.
      </p>
      ${canSign ? `
        <form action="/file-handover" method="post" style="margin-top:0.65rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:0.5rem;align-items:end;">
          <input type="hidden" name="business" value="${esc(business)}">
          <input type="hidden" name="request" value="${esc(req.id)}">
          <input type="hidden" name="return_to" value="${returnTo}">
          <label style="display:flex;flex-direction:column;gap:0.2rem;font-size:0.76rem;font-weight:600;">
            Asset Tag / Serial (optional)
            <input type="text" name="asset_tag" maxlength="80" class="input" placeholder="e.g. MBP-2026-041">
          </label>
          <label style="display:flex;flex-direction:column;gap:0.2rem;font-size:0.76rem;font-weight:600;">
            Handover Note (optional)
            <input type="text" name="handover_note" maxlength="200" class="input" placeholder="Desk pickup or courier tracking">
          </label>
          <button type="submit" class="btn btn-primary">Sign &amp; File Receipt (${esc(signerName)})</button>
        </form>
      ` : ""}
    </div>
  `;
}

export function taskRecord(
  business: string,
  businessName: string,
  item: RequestView,
  liveDetails: Record<string, LiveTaskDetail> = {},
  signerName = "IT Team",
): string {
  const steps = item.planSteps ?? [];
  const st = statusOf(item.state);
  const due = deadline(item.neededOn);
  const profile = getHireProfile(item.contact, item.package);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(item.key)} · Task Record · Equipment Provisioning</title>
  <style>${buildSharedStyles("#2563eb", "#1d4ed8", "#eff6ff", "#bfdbfe")}</style>
</head>
<body>
  <main class="container" style="max-width:780px;padding-top:1.75rem;">
    <div><a href="/?business=${encodeURIComponent(business)}" class="btn btn-secondary">← Back to Equipment Desk</a></div>
    <article class="work-card">
      <div class="card-header">
        <div>
          <span class="eyebrow">${esc(businessName)} · ${esc(item.key)}</span>
          <h1 style="font-size:1.35rem;margin:0.2rem 0;">${esc(profile.name)} — ${esc(getPackageSpec(item.package).label)}</h1>
          <p class="muted-note">${esc(profile.hardware)} · ${esc(due.label)}</p>
        </div>
        <span class="status-chip ${st.tone}"><span class="status-dot"></span>${esc(st.label)}</span>
      </div>

      <div style="padding:1.15rem 1.25rem;display:flex;flex-direction:column;gap:0.75rem;">
        <span class="eyebrow">Linked Steward Tasks</span>
        ${steps.length > 0 ? steps.map((s) => {
          const d = s.task ? liveDetails[s.task] : undefined;
          const msgs = d?.threadMessages?.length
            ? `<div style="margin-top:0.45rem;padding-top:0.45rem;border-top:1px dashed var(--line);font-size:0.78rem;color:var(--muted);">${d.threadMessages.slice(-3).map((m) => `<div><strong>${esc(m.direction === "in" ? "Inbound" : "Sent")}:</strong> ${esc(m.text)}</div>`).join("")}</div>`
            : "";
          return `
            <div class="box">
              <div class="box-head">
                <div>
                  <div class="box-title">${esc(d?.title || s.label)}</div>
                  <div class="muted-note">Technician: <strong>${esc(s.assigneeName || "Unassigned")}</strong>${d?.due ? ` · Due ${esc(d.due)}` : ""}${s.task ? ` · <code>${esc(s.task)}</code>` : ""}</div>
                </div>
                <span class="tag ${s.status === "closed" ? "accent" : ""}">${esc(s.status.replace(/_/g, " "))}</span>
              </div>
              ${d?.description ? `<p class="muted-note">${esc(d.description)}</p>` : ""}
              ${msgs}
            </div>`;
        }).join("") : `<div class="box"><p class="muted-note">No Steward tasks proposed yet for this request.</p></div>`}

        ${item.state === "ready" || item.filedRecordId ? renderHandoverBox(business, item, true, signerName, "record") : ""}
      </div>
    </article>
  </main>
</body>
</html>`;
}

export function dashboard(
  business: string,
  businessName: string,
  businesses: BusinessView[],
  requests: RequestView[],
  technicians: PersonView[],
  approver: boolean,
  technician: boolean,
  viewer: string,
  filter: string,
  notice?: string,
  viewerName?: string,
  approverRoles: string[] = [],
  busySummary?: string,
  readOnly = false,
  v2Meta?: { isPartner?: boolean; feedState?: string; usage?: UsageSummary },
): string {
  const counts = {
    all: requests.filter((item) => matches(item, "all", approver, technician, viewer)).length,
    attention: requests.filter((item) => matches(item, "attention", approver, technician, viewer)).length,
    waiting: requests.filter((item) => matches(item, "waiting", approver, technician, viewer)).length,
    in_progress: requests.filter((item) => matches(item, "in_progress", approver, technician, viewer)).length,
    blocked: requests.filter((item) => matches(item, "blocked", approver, technician, viewer)).length,
    ready: requests.filter((item) => matches(item, "ready", approver, technician, viewer)).length,
    cancelled: requests.filter((item) => matches(item, "cancelled", approver, technician, viewer)).length,
  };

  const tabs = [
    { id: "all", label: "All", count: counts.all },
    { id: "attention", label: "Needs attention", count: counts.attention },
    { id: "waiting", label: "Planning / Approval", count: counts.waiting },
    { id: "in_progress", label: "In progress", count: counts.in_progress },
    { id: "blocked", label: "Blocked", count: counts.blocked },
    { id: "ready", label: "Ready", count: counts.ready },
    ...(counts.cancelled > 0 ? [{ id: "cancelled", label: "Cancelled", count: counts.cancelled }] : []),
  ]
    .map(
      (t) => `<a class="filter-tab ${filter === t.id ? "active" : ""}" href="/?business=${encodeURIComponent(business)}&filter=${t.id}"><span>${esc(t.label)}</span><span class="count-pill">${t.count}</span></a>`,
    )
    .join("");

  const filtered = requests.filter((item) => matches(item, filter, approver, technician, viewer));
  const techOptions = (selected?: string) =>
    technicians
      .map((p) => `<option value="${esc(p.id)}"${(selected ? p.id === selected : p.id === viewer) ? " selected" : ""}>${esc(p.name)}${p.id === viewer ? " (You)" : ""}</option>`)
      .join("");

  const cardsHtml =
    !approver && !technician
      ? `<div class="empty-state"><h2>IT Role Required</h2><p>You need <code>equipment_approver</code> or <code>equipment_technician</code> in <strong>${esc(businessName)}</strong> to manage equipment provisioning.</p></div>`
      : filtered.length === 0
        ? `<div class="empty-state"><h2>${filter === "all" ? "No equipment requests yet" : "No requests in this view"}</h2><p>${filter === "all" ? "Requests arrive automatically when HR hands over a new hire in Onboarding Coordinator." : "Switch back to All requests to see active hardware orders."}</p>${filter !== "all" ? `<a class="btn btn-secondary reset-link" href="/?business=${encodeURIComponent(business)}&filter=all">Show All (${counts.all})</a>` : ""}</div>`
        : filtered
            .map((req) => {
              const st = statusOf(req.state);
              const due = deadline(req.neededOn);
              const spec = getPackageSpec(req.package);
              const profile = getHireProfile(req.contact, req.package);
              const steps = req.planSteps ?? [];
              const hrUrl = `http://localhost:8794/?business=${encodeURIComponent(business)}`;
              const recordUrl = `/records/equipment-${encodeURIComponent(req.id)}?business=${encodeURIComponent(business)}`;

              let bodyMain = "";

              if (req.state === "cancelled") {
                bodyMain = `
                  <div class="box danger">
                    <div class="box-head">
                      <div>
                        <span class="eyebrow">Cascade Cancelled from Onboarding</span>
                        <div class="box-title">Hardware provisioning withdrawn</div>
                      </div>
                    </div>
                    <p class="muted-note">Reason: ${esc(req.cancelledReason || "Cancelled or erased mid-flight in HR Onboarding")}</p>
                  </div>
                `;
              } else if ((req.state === "requested" || req.state === "revision_requested") && approver) {
                bodyMain = `
                  ${req.state === "revision_requested" ? `
                    <div class="box warning" style="margin-bottom:0.75rem;">
                      <div class="box-title">Manager / HR Revision Requested</div>
                      <p class="muted-note">Updated kit <strong>${esc(spec.label)}</strong> targeting <code>${esc(req.neededOn)}</code> (Reason: <code>${esc(req.revisionReason || "manager_requested")}</code>). Re-propose updated IT work below.</p>
                    </div>
                  ` : ""}
                  <div class="box highlight">
                    <div class="box-head">
                      <div>
                        <span class="eyebrow">Step 1 · Assign &amp; Propose IT Work</span>
                        <div class="box-title">Choose deliverables for ${esc(spec.label)}</div>
                      </div>
                    </div>
                    ${technicians.length > 0 ? `
                      <form action="/propose" method="post" style="display:flex;flex-direction:column;gap:0.75rem;">
                        <input type="hidden" name="business" value="${esc(business)}">
                        <input type="hidden" name="request" value="${esc(req.id)}">
                        <div class="inline-row">
                          <label for="tech-${esc(req.id)}" style="font-size:0.82rem;font-weight:700;">Technician:</label>
                          <select id="tech-${esc(req.id)}" name="primary_assignee" class="input" required>${techOptions()}</select>
                        </div>
                        <div style="display:flex;flex-direction:column;gap:0.45rem;">
                          ${spec.deliverables
                            .map(
                              (d) => `<label style="display:flex;align-items:flex-start;gap:0.5rem;font-size:0.84rem;background:#fff;padding:0.55rem 0.7rem;border:1px solid var(--line);border-radius:var(--radius-sm);cursor:pointer;">
                                <input type="checkbox" name="deliverable" value="${esc(d.key)}" ${d.defaultChecked ? "checked" : ""} style="margin-top:0.2rem;">
                                <span><strong>${esc(d.label)}</strong> <span class="muted-note">(${d.minutes}m)</span><br><span class="muted-note">${esc(d.description)}</span></span>
                              </label>`,
                            )
                            .join("")}
                        </div>
                        <div class="inline-row">
                          <button type="submit" class="btn btn-primary">Send to Steward for Approval</button>
                          <span class="muted-note">1 checked → single proposal; 2+ → grouped plan.</span>
                        </div>
                      </form>
                    ` : `<p class="muted-note">Assign the <code>equipment_technician</code> role to at least one person in Steward first.</p>`}
                  </div>
                `;
              } else if (req.state === "approval_pending") {
                bodyMain = `
                  <div class="box warning">
                    <div class="box-head">
                      <div>
                        <span class="eyebrow">Step 2 · Waiting for Owner Approval</span>
                        <div class="box-title">Steward keeps tasks gated until an owner accepts</div>
                      </div>
                      <a href="https://sandbox.runsteward.ai/modules" target="_blank" class="btn btn-primary">Approve in Steward ↗</a>
                    </div>
                    <p class="muted-note" style="margin-bottom:0.5rem;">Assignee: <strong>${esc(req.assignee || "IT Technician")}</strong>${approverRoles.length > 0 ? ` · Approvers: ${esc(approverRoles.join(", "))}` : ""}</p>
                    <div style="display:flex;flex-direction:column;gap:0.35rem;">
                      ${steps.map((s, idx) => `<div style="font-size:0.83rem;"><strong>${idx + 1}. ${esc(s.label)}</strong> · <span class="muted-note">${esc(s.assigneeName || "Technician")} (awaiting approval)</span></div>`).join("")}
                    </div>
                  </div>
                `;
              } else if (req.state === "task_proposed") {
                bodyMain = `
                  <div class="box">
                    <div class="box-head">
                      <span class="eyebrow">Step 3 · Active Steward Tasks</span>
                      <a href="${recordUrl}" class="btn-ghost-sm">Live Task Details &amp; Threads →</a>
                    </div>
                    <div style="display:flex;flex-direction:column;gap:0.55rem;">
                      ${steps
                        .map((s) => {
                          const isMine = s.assignee === viewer && Boolean(s.task);
                          const isClosed = s.status === "closed";
                          const isActive = s.status === "active";
                          const isWaiting = s.status === "waiting";
                          let controls = "";
                          if (isMine && !isClosed && s.task) {
                            controls = `<form action="/task-status" method="post" class="inline-row">
                              <input type="hidden" name="business" value="${esc(business)}">
                              <input type="hidden" name="request" value="${esc(req.id)}">
                              <input type="hidden" name="task" value="${esc(s.task)}">
                              ${
                                isActive
                                  ? `<button name="status" value="waiting" data-steward-task-status="waiting" type="submit" class="btn btn-secondary">Hold</button><button name="status" value="closed" data-steward-task-status="closed" type="submit" class="btn btn-primary">Complete</button>`
                                  : isWaiting
                                    ? `<button name="status" value="active" data-steward-task-status="active" type="submit" class="btn btn-primary">Resume</button>`
                                    : `<button name="status" value="active" data-steward-task-status="active" type="submit" class="btn btn-primary">Start</button>`
                              }
                            </form>`;
                          } else {
                            controls = `<span class="tag ${isClosed ? "accent" : ""}">${esc(isClosed ? "✓ Done" : s.status.replace(/_/g, " "))}</span>`;
                          }
                          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;background:#fff;padding:0.6rem 0.75rem;border:1px solid var(--line);border-radius:var(--radius-sm);flex-wrap:wrap;">
                            <div>
                              <div style="font-size:0.88rem;font-weight:700;">${esc(s.label)}</div>
                              <div class="muted-note">${esc(s.assigneeName || "Unassigned")} · Status: ${esc(s.status)}</div>
                            </div>
                            ${controls}
                          </div>`;
                        })
                        .join("")}
                    </div>
                  </div>
                `;
              } else if (req.state === "blocked") {
                bodyMain = `
                  <div class="box danger">
                    <div class="box-title">Blocked: ${esc(req.blockedReason || "Waiting on stock or vendor delivery")}</div>
                    <p class="muted-note" style="margin:0.25rem 0 0.65rem;color:#7f1d1d;">An escalation notice was sent to business owners in Steward.</p>
                    ${approver ? `
                      <form action="/block" method="post">
                        <input type="hidden" name="business" value="${esc(business)}">
                        <input type="hidden" name="request" value="${esc(req.id)}">
                        <input type="hidden" name="action" value="clear">
                        <button type="submit" class="btn btn-primary">Clear Blocker &amp; Resume</button>
                      </form>
                    ` : ""}
                  </div>
                `;
              } else if (req.state === "ready") {
                bodyMain = renderHandoverBox(
                  business,
                  req,
                  approver || technician,
                  viewerName || "IT Team",
                  "dashboard",
                  recordUrl,
                );
              }

              const blockerControl =
                approver && req.state !== "ready" && req.state !== "blocked" && req.state !== "cancelled"
                  ? `<details style="margin-top:0.25rem;">
                      <summary style="cursor:pointer;font-size:0.79rem;font-weight:600;color:var(--muted);">Report Blocker to Owners</summary>
                      <form action="/block" method="post" class="inline-row" style="margin-top:0.45rem;">
                        <input type="hidden" name="business" value="${esc(business)}">
                        <input type="hidden" name="request" value="${esc(req.id)}">
                        <input type="text" name="reason" maxlength="160" class="input" placeholder="e.g. Laptop backordered" style="flex:1;min-width:180px;">
                        <button type="submit" class="btn btn-danger-outline">Flag Blocked</button>
                      </form>
                    </details>`
                  : "";

              return `
              <article id="req-${esc(req.id)}" class="work-card ${req.state === "blocked" || req.state === "cancelled" ? "is-blocked" : ""}">
                <div class="card-header">
                  <div class="person-block">
                    <div class="avatar">${esc(profile.avatar || initials(profile.name))}</div>
                    <div>
                      <div class="title-row">
                        <h2>${esc(profile.name)}</h2>
                        <span class="tag mono">${esc(req.key)}</span>
                        <span class="tag">${esc(spec.label)}</span>
                        <span class="tag accent">${esc(req.jobKind === "reclaim_equipment" ? "Asset Return" : req.jobKind === "audit_custody" ? "Custody Audit" : req.jobKind === "incident_replace" ? "Urgent Replace" : "New Hire Kit")}</span>
                      </div>
                      <div class="sub-line">${esc(profile.hardware)}</div>
                      <div class="meta-line">
                        <span class="deadline ${due.tone}">${esc(due.label)}</span>
                        <span>·</span>
                        <a href="${hrUrl}" target="_blank">← HR Onboarding</a>
                        <span>·</span>
                        <a href="${recordUrl}">Task record →</a>
                      </div>
                    </div>
                  </div>
                  <span class="status-chip ${st.tone}"><span class="status-dot"></span>${esc(st.label)}</span>
                </div>

                ${renderStepper(req.state)}

                <div class="card-body">
                  <div class="main-col">
                    ${req.partialApproval ? `<div class="box warning"><div class="box-title">Partial Proposal Plan Approval</div><p class="muted-note">Some deliverables were accepted while others were rejected. Propose a replacement step below.</p></div>` : ""}
                    ${req.collisionPaused ? `<div class="box warning"><div class="box-title">Mid-Flight Revision Collision</div><p class="muted-note">HR amended this request while IT tasks were active. Confirm the updated kit before resuming.</p></div>` : ""}
                    ${bodyMain}
                    ${req.state !== "cancelled" && req.task ? `
                      <details class="box" style="margin-top:0.5rem;">
                        <summary style="cursor:pointer;font-size:0.84rem;font-weight:700;color:var(--ink);">
                          Reassign IT Technician
                        </summary>
                        <div class="inline-row" style="gap:0.5rem;flex-wrap:wrap;margin-top:0.65rem;">
                          <form action="/reassign-task" method="post" style="display:inline-flex;gap:0.35rem;align-items:center;">
                            <input type="hidden" name="business" value="${esc(business)}">
                            <input type="hidden" name="request" value="${esc(req.id)}">
                            <select name="assignee" aria-label="Reassign Technician">
                              ${technicians.map((t) => `<option value="${esc(t.id)}"${req.assignee === t.id ? " selected" : ""}>Reassign: ${esc(t.name)}</option>`).join("")}
                            </select>
                            <button type="submit" class="btn-ghost-sm">Reassign Tech</button>
                          </form>
                        </div>
                      </details>
                    ` : ""}
                    ${blockerControl}
                  </div>
                  <aside class="side-col">
                    <div class="box">
                      <div class="box-head"><span class="eyebrow">Request Summary</span></div>
                      <ul class="side-list">
                        <li><span>Ticket</span><strong>${esc(req.key)}</strong></li>
                        <li><span>Onboarding ID</span><code>${esc(req.onboarding.slice(0, 14))}…</code></li>
                        <li><span>Assignee(s)</span><strong>${esc(req.assignee || "Unassigned")}</strong></li>
                      </ul>
                    </div>
                  </aside>
                </div>

                <details class="timeline-details">
                  <summary><span>Activity log (${req.activity.length})</span><span>▾</span></summary>
                  <ul class="timeline-list">
                    ${req.activity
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
  <title>Equipment Provisioning · Steward</title>
  <style>${buildSharedStyles("#2563eb", "#1d4ed8", "#eff6ff", "#bfdbfe")}</style>
</head>
<body>
  <header class="top-bar">
    <div class="top-inner">
      <div class="brand-group">
        <div class="brand-icon">IT</div>
        <div><span class="brand-name">Equipment Provisioning</span><span class="business-pill">${esc(businessName)}</span></div>
      </div>
      <div class="top-actions">
        ${v2Meta?.isPartner ? `<span class="role-badge" style="background:#d97706;color:#fff;">Partner View (Scoped)</span>` : ""}
        ${approver ? `<span class="role-badge" data-steward-role="equipment_approver">Equipment Approver</span>` : ""}
        ${technician ? `<span class="role-badge" data-steward-role="equipment_technician">Equipment Technician</span>` : ""}
        <a href="http://localhost:8794/?business=${encodeURIComponent(business)}" class="nav-pill">← HR Onboarding (:8794)</a>
        <a href="http://localhost:8796/?business=${encodeURIComponent(business)}" class="nav-pill">Client Portal (:8796) ↗</a>
        ${viewerName ? `<span class="user-greeting">${esc(viewerName)}</span>` : ""}
        <a href="/logout" class="signout-link">Sign out</a>
      </div>
    </div>
  </header>

  <main class="container">
    <div class="toolbar-row">
      <div class="toolbar-group" style="display:flex;align-items:center;gap:0.75rem;flex-wrap:wrap;">
        <form action="/" method="get" class="switcher-form">
          <input type="hidden" name="filter" value="${esc(filter)}">
          <label for="biz-select">Business</label>
          <select id="biz-select" name="business" onchange="this.form.submit()">
            ${businesses.map((b) => `<option value="${esc(b.id)}"${b.id === business ? " selected" : ""}>${esc(b.name)}</option>`).join("")}
          </select>
        </form>
        <a href="/search?business=${encodeURIComponent(business)}" class="btn btn-secondary">Search Requests</a>
      </div>
      <div class="toolbar-group" style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        ${v2Meta?.usage ? `<span class="tag" title="Privacy-preserving 7d telemetry">Telemetry: ${v2Meta.usage.events7d} events / 7d (${v2Meta.usage.configuredSources} src)</span>` : ""}
      </div>
    </div>

    <section class="summary-strip">
      <div class="summary-title">
        <h1>IT Equipment Desk</h1>
        <p>Plan hardware work → get owner approval in Steward → complete tasks &amp; file handover receipt.${busySummary ? ` · Today: ${esc(busySummary)}` : ""}</p>
      </div>
      <div class="metrics-grid">
        <a href="/?business=${encodeURIComponent(business)}&filter=all" class="metric-card ${filter === "all" ? "is-active" : ""}"><span class="metric-label">All</span><span class="metric-number">${counts.all}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=waiting" class="metric-card ${filter === "waiting" ? "is-active" : ""}"><span class="metric-label">Planning</span><span class="metric-number">${counts.waiting}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=in_progress" class="metric-card ${filter === "in_progress" ? "is-active" : ""}"><span class="metric-label">In Progress</span><span class="metric-number">${counts.in_progress}</span></a>
        <a href="/?business=${encodeURIComponent(business)}&filter=ready" class="metric-card ${filter === "ready" ? "is-active" : ""}"><span class="metric-label">Ready</span><span class="metric-number">${counts.ready}</span></a>
      </div>
    </section>

    ${readOnly ? `<div class="attention-banner"><strong>Read-only retention mode:</strong> Edits are disabled while preserving existing records.</div>` : ""}
    ${notice ? `<div class="notice-bar"><span>${esc(notice)}</span></div>` : ""}

    <nav class="filter-bar">${tabs}</nav>
    <section class="cards-stack">${cardsHtml}</section>
  </main>
  ${DASHBOARD_ENHANCE_SCRIPT}
</body>
</html>`;
}
