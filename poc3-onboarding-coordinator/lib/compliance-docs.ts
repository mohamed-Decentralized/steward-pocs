import { getPackageSpec } from "../../shared/packages.ts";
import { buildSharedStyles, esc } from "../../shared/ui-base.ts";
import type { OnboardingCase } from "./store.ts";

export type ComplianceDocKind = "offer" | "nda" | "security";

const DOC_META: Record<ComplianceDocKind, { title: string; subtitle: string; field: "offerSigned" | "ndaSigned" | "securityPolicySigned" }> = {
  offer: {
    title: "Offer of Employment & Role Confirmation",
    subtitle: "Standard Employment Terms & Day-1 Provisioning Summary",
    field: "offerSigned",
  },
  nda: {
    title: "Non-Disclosure & Confidentiality Agreement (NDA)",
    subtitle: "Proprietary Information, Intellectual Property & Confidentiality",
    field: "ndaSigned",
  },
  security: {
    title: "IT Acceptable Use & Security Policy",
    subtitle: "Device Custody, Access Control & Data Protection Acknowledgement",
    field: "securityPolicySigned",
  },
};

/** Renders a personalized Offer, NDA, or Security Policy document for an onboarding case. */
export function renderComplianceDocumentHtml(params: {
  kind: ComplianceDocKind;
  business: string;
  businessName: string;
  caseItem: OnboardingCase;
  hireName: string;
  role: string;
  department: string;
}): string {
  const { kind, business, businessName, caseItem, hireName, role, department } = params;
  const meta = DOC_META[kind];
  const pkg = getPackageSpec(caseItem.package);
  const caseKey = caseItem.caseKey || caseItem.id;
  const verified = Boolean(caseItem.complianceDocs?.[meta.field]);

  let bodyHtml = "";
  if (kind === "offer") {
    bodyHtml = `
      <p>Dear <strong>${esc(hireName)}</strong>,</p>
      <p><strong>${esc(businessName)}</strong> is pleased to confirm your onboarding for the role of <strong>${esc(role)}</strong> (${esc(department)}), scheduled to begin on <strong>${esc(caseItem.neededOn)}</strong>.</p>
      <h3>1. Role &amp; Onboarding Reference</h3>
      <ul>
        <li><strong>Employee / Candidate:</strong> ${esc(hireName)}</li>
        <li><strong>Onboarding Case:</strong> <code>${esc(caseKey)}</code></li>
        <li><strong>Target Start Date:</strong> ${esc(caseItem.neededOn)}</li>
        <li><strong>Assigned Hardware Kit:</strong> ${esc(pkg.label)} — ${esc(pkg.hardware)}</li>
      </ul>
      <h3>2. Contingencies</h3>
      <p>This offer is contingent upon completion of your Non-Disclosure Agreement (NDA), IT Security Policy acknowledgement, and Day-1 readiness verification coordinated via Steward.</p>
    `;
  } else if (kind === "nda") {
    bodyHtml = `
      <p>This Non-Disclosure &amp; Confidentiality Agreement (&ldquo;Agreement&rdquo;) is entered into as of <strong>${esc(caseItem.neededOn)}</strong> between <strong>${esc(businessName)}</strong> (&ldquo;Company&rdquo;) and <strong>${esc(hireName)}</strong> (&ldquo;Recipient&rdquo;), in connection with Recipient&rsquo;s role as <strong>${esc(role)}</strong> (Case <code>${esc(caseKey)}</code>).</p>
      <h3>1. Confidential Information</h3>
      <p>Recipient agrees to hold all proprietary technical, financial, customer, and personnel information of ${esc(businessName)} in strict confidence and use it solely to perform duties for the Company.</p>
      <h3>2. Intellectual Property &amp; Return of Property</h3>
      <p>All work product created within the scope of engagement belongs to ${esc(businessName)}. Upon separation or offboarding, Recipient agrees to return all Company hardware (${esc(pkg.label)}) and records immediately.</p>
    `;
  } else {
    bodyHtml = `
      <p>This IT Acceptable Use &amp; Security Policy applies to <strong>${esc(hireName)}</strong> (${esc(role)}, Case <code>${esc(caseKey)}</code>) effective <strong>${esc(caseItem.neededOn)}</strong> at <strong>${esc(businessName)}</strong>.</p>
      <h3>1. Hardware Custody &amp; Care</h3>
      <p>You are assigned the <strong>${esc(pkg.label)}</strong> (${esc(pkg.hardware)}). Company devices must remain encrypted, password-protected, and never shared with unauthorized third parties.</p>
      <h3>2. Access &amp; Steward Governance</h3>
      <p>All workspace access, multi-factor authentication, and guest/project permissions are governed by ${esc(businessName)} through Steward. Suspected security incidents or lost hardware must be reported to IT immediately.</p>
    `;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(meta.title)} — ${esc(hireName)}</title>
  <style>
    ${buildSharedStyles("#2563eb", "#1d4ed8", "#eff6ff", "#bfdbfe")}
    .doc-sheet { max-width:780px; margin:1.5rem auto; background:#fff; border:1px solid var(--line); border-radius:14px; padding:2rem 2.25rem; box-shadow:0 4px 16px rgba(15,23,42,0.05); }
    .doc-sheet h3 { margin:1.25rem 0 0.45rem; font-size:1rem; }
    .doc-sheet p, .doc-sheet li { line-height:1.6; color:#1f2937; font-size:0.95rem; }
    @media print { .no-print { display:none !important; } .doc-sheet { border:none; box-shadow:none; margin:0; padding:0; } }
  </style>
</head>
<body>
  <main class="container" style="padding:1.25rem 0 3rem;">
    <div class="toolbar no-print" style="max-width:780px;margin:0 auto 1rem;">
      <div class="toolbar-group">
        <a href="/?business=${encodeURIComponent(business)}" class="btn btn-secondary">← Back to Onboarding</a>
        <a href="/records?business=${encodeURIComponent(business)}" class="btn btn-secondary">Records &amp; Audit</a>
      </div>
      <div class="toolbar-group">
        <button type="button" onclick="window.print()" class="btn btn-secondary">Print / Save PDF</button>
        <form action="/records" method="post" style="display:inline;">
          <input type="hidden" name="business" value="${esc(business)}">
          <input type="hidden" name="case" value="${esc(caseItem.id)}">
          <input type="hidden" name="action" value="toggle_doc">
          <input type="hidden" name="field" value="${meta.field}">
          <input type="hidden" name="redirect" value="doc:${kind}">
          <button type="submit" class="btn ${verified ? "btn-secondary" : "btn-primary"}">${verified ? "✓ Verified (Click to Unmark)" : "Mark as Signed / Verified"}</button>
        </form>
      </div>
    </div>

    <article class="doc-sheet">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:1rem;border-bottom:1px solid var(--line);padding-bottom:1rem;margin-bottom:1.25rem;">
        <div>
          <span class="eyebrow">${esc(businessName)} · ${esc(caseKey)}</span>
          <h1 style="margin:0.25rem 0 0.25rem;font-size:1.45rem;">${esc(meta.title)}</h1>
          <p class="muted-note" style="margin:0;">${esc(meta.subtitle)}</p>
        </div>
        <span class="tag" style="${verified ? "background:#ecfdf3;color:#067647;border:1px solid #abefc6;" : ""}">${verified ? "✓ Signed / Verified" : "Pending Sign-Off"}</span>
      </div>
      ${bodyHtml}
      <div style="margin-top:2rem;padding-top:1rem;border-top:1px solid var(--line);display:flex;justify-content:space-between;font-size:0.85rem;color:var(--muted);">
        <span>Employee: <strong>${esc(hireName)}</strong></span>
        <span>Company: <strong>${esc(businessName)}</strong></span>
        <span>Status: <strong>${verified ? "Verified ✓" : "Awaiting Signature"}</strong></span>
      </div>
    </article>
  </main>
</body>
</html>`;
}
