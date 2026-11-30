import { getPackageSpec } from "../../shared/packages.ts";
import { buildSharedStyles, esc, getHireProfile } from "../../shared/ui-base.ts";
import type { OnboardingCase } from "./store.ts";

export interface ComplianceAlert {
  level: "danger" | "warning" | "info";
  caseKey: string;
  hireName: string;
  message: string;
}

/** Computes real-time HR, Legal, and IT compliance exceptions across cases. */
export function computeComplianceAlerts(cases: OnboardingCase[], nowMs = Date.now()): ComplianceAlert[] {
  const alerts: ComplianceAlert[] = [];
  for (const c of cases) {
    const key = c.caseKey || c.id;
    const hireName = getHireProfile(c.contact, c.package).name;
    const docs = c.complianceDocs ?? {};
    const missingDocs = [
      !docs.offerSigned && "Offer Agreement",
      !docs.ndaSigned && "NDA",
      !docs.securityPolicySigned && "Security Policy",
    ].filter(Boolean) as string[];

    if (c.legalHold) {
      alerts.push({
        level: "warning",
        caseKey: key,
        hireName,
        message: "Legal Hold active — record locked for audit retention.",
      });
    }

    if (c.jobKind === "offboard_exit") {
      const guestActive = c.guestStatus === "accepted" || c.guestStatus === "awaiting_approval";
      const itOpen = Boolean(c.request) && c.state !== "ready" && c.state !== "cancelled";
      if (guestActive || itOpen) {
        const parts = [
          guestActive ? `guest pass still ${c.guestStatus}` : null,
          itOpen ? `IT asset return ${c.requestKey || ""} (${c.state}) still open`.trim() : null,
        ].filter(Boolean);
        alerts.push({
          level: "danger",
          caseKey: key,
          hireName,
          message: `Offboarded employee has open access/assets: ${parts.join(" & ")}.`,
        });
      }
      continue;
    }

    if (c.state === "cancelled" || c.completed) continue;

    const neededMs = Date.parse(`${c.neededOn}T00:00:00Z`);
    const daysUntilStart = Number.isFinite(neededMs) ? Math.ceil((neededMs - nowMs) / 86_400_000) : 99;
    if ((daysUntilStart <= 3 || c.state === "ready") && missingDocs.length > 0) {
      alerts.push({
        level: daysUntilStart <= 1 || c.state === "ready" ? "danger" : "warning",
        caseKey: key,
        hireName,
        message: `${c.state === "ready" ? "IT hardware ready" : `Starts in ${Math.max(0, daysUntilStart)}d`} — missing ${missingDocs.join(", ")}.`,
      });
    }
  }
  return alerts;
}

/** Builds a downloadable CSV of compliance status and legal hold state per case. */
export function buildComplianceAuditCsv(cases: OnboardingCase[]): string {
  const header = "case_key,hire_name,job_type,start_date,it_request,it_state,offer_signed,nda_signed,security_policy,guest_status,legal_hold,completed,updated_at";
  const rows = cases.map((c) => {
    const hireName = getHireProfile(c.contact, c.package).name.replace(/"/g, '""');
    const docs = c.complianceDocs ?? {};
    return [
      c.caseKey || c.id,
      `"${hireName}"`,
      c.jobKind || "onboard_hire",
      c.neededOn,
      c.requestKey || "",
      c.state,
      Boolean(docs.offerSigned),
      Boolean(docs.ndaSigned),
      Boolean(docs.securityPolicySigned),
      c.guestStatus || "none",
      Boolean(c.legalHold),
      Boolean(c.completed),
      c.updatedAt,
    ].join(",");
  });
  return [header, ...rows].join("\n");
}

function docToggleButton(
  business: string,
  caseId: string,
  field: "offerSigned" | "ndaSigned" | "securityPolicySigned",
  label: string,
  checked: boolean,
  readOnly: boolean,
): string {
  const docSlug = field === "offerSigned" ? "offer" : field === "ndaSigned" ? "nda" : "security";
  return `<span style="display:inline-flex;align-items:center;gap:0.2rem;">
    <form action="/records" method="post" style="display:inline;">
      <input type="hidden" name="business" value="${esc(business)}">
      <input type="hidden" name="case" value="${esc(caseId)}">
      <input type="hidden" name="action" value="toggle_doc">
      <input type="hidden" name="field" value="${esc(field)}">
      <button type="submit" class="${checked ? "tag" : "btn-ghost-sm"}" style="${checked ? "background:#ecfdf3;color:#067647;border:1px solid #abefc6;cursor:pointer;" : "cursor:pointer;"}"${readOnly ? " disabled" : ""}>${checked ? "✓ " : ""}${esc(label)}</button>
    </form>
    <a href="/compliance-doc?business=${encodeURIComponent(business)}&amp;case=${encodeURIComponent(caseId)}&amp;doc=${docSlug}" target="_blank" class="btn-ghost-sm" style="padding:0.15rem 0.4rem;font-size:0.72rem;">Doc ↗</a>
  </span>`;
}

/** Renders the real-time Legal Records, Compliance & Audit Centre page. */
export function renderComplianceRecordsPage(params: {
  business: string;
  businessName: string;
  cases: OnboardingCase[];
  notice?: string;
  readOnly?: boolean;
}): string {
  const { business, businessName, cases, notice, readOnly = false } = params;
  const sorted = [...cases].sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));
  const alerts = computeComplianceAlerts(sorted);
  const compliantCount = sorted.filter((c) => {
    const d = c.complianceDocs ?? {};
    return d.offerSigned && d.ndaSigned && d.securityPolicySigned;
  }).length;
  const holdCount = sorted.filter((c) => c.legalHold).length;

  const auditEvents = sorted
    .flatMap((c) => {
      const hireName = getHireProfile(c.contact, c.package).name;
      const key = c.caseKey || c.id;
      return (c.activity ?? []).map((a) => ({
        at: a.at,
        key,
        hireName,
        label: a.label,
        tone: a.tone || "info",
      }));
    })
    .sort((a, b) => (Date.parse(b.at || "") || 0) - (Date.parse(a.at || "") || 0))
    .slice(0, 20);

  const rowsHtml = sorted.length
    ? sorted
        .map((c) => {
          const profile = getHireProfile(c.contact, c.package);
          const docs = c.complianceDocs ?? {};
          const jobLabel = c.jobKind === "offboard_exit" ? "Employee Exit" : c.jobKind === "role_transfer" ? "Role Transfer" : "New Hire";
          const guestLabel = c.guestStatus === "accepted" ? "Active" : c.guestStatus === "awaiting_approval" ? "Awaiting Approval" : c.guestStatus === "revoked" ? "Revoked" : "None";
          return `
            <tr>
              <td>
                <strong>${esc(profile.name)}</strong>
                <div class="muted-note"><span class="tag mono">${esc(c.caseKey || c.id)}</span> · ${esc(jobLabel)} · Start ${esc(c.neededOn)}</div>
              </td>
              <td>
                <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
                  ${docToggleButton(business, c.id, "offerSigned", "Offer", Boolean(docs.offerSigned), readOnly)}
                  ${docToggleButton(business, c.id, "ndaSigned", "NDA", Boolean(docs.ndaSigned), readOnly)}
                  ${docToggleButton(business, c.id, "securityPolicySigned", "Security Policy", Boolean(docs.securityPolicySigned), readOnly)}
                </div>
              </td>
              <td>
                <div><strong>${esc(c.requestKey || "Pending")}</strong> · <span class="tag">${esc(c.state.replace(/_/g, " "))}</span></div>
                <div class="muted-note">${esc(getPackageSpec(c.package).label)}</div>
              </td>
              <td>
                <span class="tag">${esc(guestLabel)}</span>
                ${c.completed ? `<span class="tag" style="background:#ecfdf3;color:#067647;">Closed</span>` : ""}
              </td>
              <td>
                <form action="/records" method="post" style="display:inline;">
                  <input type="hidden" name="business" value="${esc(business)}">
                  <input type="hidden" name="case" value="${esc(c.id)}">
                  <input type="hidden" name="action" value="toggle_hold">
                  <button type="submit" class="${c.legalHold ? "btn btn-danger-outline" : "btn-ghost-sm"}"${readOnly ? " disabled" : ""}>${c.legalHold ? "🔒 Legal Hold On" : "Set Legal Hold"}</button>
                </form>
              </td>
            </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="muted-note" style="text-align:center;padding:1.5rem;">No employee onboarding or exit records yet.</td></tr>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Compliance, Legal Records &amp; Audit — ${esc(businessName)}</title>
  <style>
    ${buildSharedStyles("#2563eb", "#1d4ed8", "#eff6ff", "#bfdbfe")}
    .records-table { width:100%; border-collapse:collapse; background:#fff; border:1px solid var(--line); border-radius:12px; overflow:hidden; }
    .records-table th, .records-table td { padding:0.75rem 0.9rem; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; font-size:0.86rem; }
    .records-table th { background:#f8fafc; font-size:0.75rem; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted); }
  </style>
</head>
<body>
  <main class="container" style="padding:1.5rem 0 3rem;">
    <div class="toolbar">
      <div class="toolbar-group">
        <a href="/?business=${encodeURIComponent(business)}" class="btn btn-secondary">← Back to Onboarding</a>
        <span class="tag">${esc(businessName)}</span>
      </div>
      <div class="toolbar-group">
        <a href="/records?business=${encodeURIComponent(business)}&amp;format=csv" class="btn btn-primary">Export Compliance Audit CSV</a>
      </div>
    </div>

    <section class="summary-strip">
      <div class="summary-title">
        <h1>Legal Records, Compliance &amp; Audit</h1>
        <p>Live compliance exceptions, legal document sign-offs, offboarding clearance, legal holds, and audit trail.</p>
      </div>
      <div class="metrics-grid">
        <div class="metric-card"><span class="metric-label">Employees</span><span class="metric-number">${sorted.length}</span></div>
        <div class="metric-card"><span class="metric-label">Docs Verified</span><span class="metric-number">${compliantCount}</span></div>
        <div class="metric-card"><span class="metric-label">Live Alerts</span><span class="metric-number">${alerts.length}</span></div>
        <div class="metric-card"><span class="metric-label">Legal Hold</span><span class="metric-number">${holdCount}</span></div>
      </div>
    </section>

    ${notice ? `<div class="notice-bar"><span>${esc(notice)}</span></div>` : ""}

    ${
      alerts.length
        ? `<section class="box warning" style="margin-bottom:1.25rem;">
            <div class="box-head"><span class="eyebrow">Real-Time Compliance Exceptions (${alerts.length})</span></div>
            <ul class="timeline-list">
              ${alerts
                .map(
                  (a) => `<li><span><strong>${esc(a.caseKey)} · ${esc(a.hireName)}</strong> — ${esc(a.message)}</span><span class="tag">${esc(a.level.toUpperCase())}</span></li>`,
                )
                .join("")}
            </ul>
          </section>`
        : `<div class="box success" style="margin-bottom:1.25rem;"><div class="box-title">All active cases are compliant — no missing Day-1 paperwork or open exit assets.</div></div>`
    }

    <section style="margin-bottom:1.5rem;overflow-x:auto;">
      <table class="records-table">
        <thead>
          <tr>
            <th>Employee &amp; Case</th>
            <th>Legal &amp; Compliance Docs (Click to Verify)</th>
            <th>IT Hardware &amp; Custody</th>
            <th>Access &amp; Status</th>
            <th>Legal Hold</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </section>

    <section class="box">
      <div class="box-head"><span class="eyebrow">Live Chronological Audit Feed (Latest 20)</span></div>
      <ul class="timeline-list">
        ${
          auditEvents.length
            ? auditEvents
                .map(
                  (e) =>
                    `<li><span><strong>${esc(e.key)} · ${esc(e.hireName)}</strong> — ${esc(e.label)}</span><time>${esc(new Date(e.at).toLocaleString())}</time></li>`,
                )
                .join("")
            : `<li class="muted-note">No audit events recorded yet.</li>`
        }
      </ul>
    </section>
  </main>
</body>
</html>`;
}
