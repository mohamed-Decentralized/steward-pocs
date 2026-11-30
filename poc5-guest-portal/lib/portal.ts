import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NameResolver, type FirstNamesCoreLike } from "../../shared/names.ts";
import { buildSharedStyles } from "../../shared/ui-base.ts";
import type { ClientPortalStore } from "./store.ts";

export interface PortalCoreLike extends FirstNamesCoreLike {
  clientShares(business: string): Promise<{ shares?: Array<{ id: string; project?: string; client?: string }> }>;
  projects(business: string): Promise<{ projects?: Array<{ id: string; key?: string; title?: string; owner?: string }> }>;
  deletionReceipt(business: string, eventId: string, body: { deleted: number }): Promise<unknown>;
}

const nameResolver = new NameResolver();

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stateTone(state: string): { label: string; tone: "waiting" | "progress" | "bad" | "good"; step: number } {
  const s = state.toLowerCase();
  if (s === "ready") return { label: "Ready for Day 1", tone: "good", step: 4 };
  if (s === "blocked" || s === "cancelled") return { label: s === "cancelled" ? "Cancelled" : "Blocked", tone: "bad", step: 2 };
  if (s === "task_proposed" || s === "in_progress") return { label: "Provisioning", tone: "progress", step: 3 };
  return { label: "Requested", tone: "waiting", step: 1 };
}

function renderStepper(state: string): string {
  const meta = stateTone(state);
  const steps = [
    { num: 1, label: "Requested" },
    { num: 2, label: "Approved" },
    { num: 3, label: "Provisioning" },
    { num: 4, label: "Day-1 Ready" },
  ];
  return `<div class="stepper">${steps
    .map((s) => {
      const cls = s.num < meta.step ? "done" : s.num === meta.step ? (meta.tone === "bad" ? "bad" : "active") : "";
      return `<div class="step ${cls}"><span class="step-dot">${s.num < meta.step ? "✓" : s.num}</span><span class="step-label">${esc(s.label)}</span></div>`;
    })
    .join('<div class="step-line"></div>')}</div>`;
}

/**
 * Renders a rich, card-styled Steward `fragments`-mode page for `/client`,
 * `/status`, or `/documents` (and also powers the standalone preview on `:8796`).
 */
export async function renderClientPortalFragment(
  core: PortalCoreLike,
  store: ClientPortalStore,
  params: {
    business: string;
    pagePath: string;
    viewerClientId?: string;
    viewer?: unknown;
  },
): Promise<string> {
  const [sharesRes, projectsRes, milestones, docs, checklist, activity, meta] = await Promise.all([
    core.clientShares(params.business).catch(() => ({ shares: [] as Array<{ id: string; project?: string; client?: string }> })),
    core.projects(params.business).catch(() => ({ projects: [] as Array<{ id: string; key?: string; title?: string; owner?: string }> })),
    store.listMilestones(params.business),
    store.listDocs(params.business),
    store.getChecklist(params.business),
    store.listActivity(params.business),
    store.getMeta(params.business),
  ]);

  const allShares = sharesRes.shares ?? [];
  const relevantShares = params.viewerClientId
    ? allShares.filter((s) => !s.client || s.client === params.viewerClientId)
    : allShares;
  const sharedProjectIds = new Set(relevantShares.map((s) => s.project).filter(Boolean) as string[]);

  const projects = (projectsRes.projects ?? []).filter((p) =>
    sharedProjectIds.size > 0 ? sharedProjectIds.has(p.id) : true,
  );
  const firstProjectId = projects[0]?.id || "default";
  const ownerIds = projects.map((p) => p.owner).filter(Boolean) as string[];
  const names = await nameResolver.resolveMany(core, params.business, firstProjectId, ownerIds, params.viewer);

  const visibleMilestones = milestones
    .filter((m) => !m.projectId || sharedProjectIds.size === 0 || sharedProjectIds.has(m.projectId))
    .sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));
  const visibleDocs = docs
    .filter((d) => !d.projectId || sharedProjectIds.size === 0 || sharedProjectIds.has(d.projectId))
    .sort((a, b) => (Date.parse(b.filedAt || "") || 0) - (Date.parse(a.filedAt || "") || 0));

  const readyCount = visibleMilestones.filter((m) => m.state === "ready").length;
  const doneChecklist = checklist.filter((c) => c.completed).length;
  const checklistPct = Math.round((doneChecklist / Math.max(1, checklist.length)) * 100);
  const normalizedPath = params.pagePath.replace(/^\/+/, "") || "client";

  const readOnlyBanner = meta.readOnly
    ? `<div class="box danger" style="margin-bottom:1rem;"><div class="box-title">Legal Hold Active</div><p class="muted-note">Steward switched this module to read-only mode. Checklist mutations are paused while records remain preserved.</p></div>`
    : "";

  const navTabs = "";

  const kpiStrip = `
    <section class="summary-strip" style="margin-bottom:1rem;">
      <div class="summary-title">
        <h1>Client Onboarding Portal</h1>
        <p>Scoped via Steward <code>listClientShares</code> &amp; <code>getFirstNames</code> — external sponsors see only shared hiring programs.</p>
      </div>
      <div class="metrics-grid">
        <div class="metric-card"><span class="metric-label">Shared Programs</span><span class="metric-number">${projects.length}</span></div>
        <div class="metric-card"><span class="metric-label">Live Milestones</span><span class="metric-number">${visibleMilestones.length}</span></div>
        <div class="metric-card"><span class="metric-label">Day-1 Ready</span><span class="metric-number">${readyCount}</span></div>
        <div class="metric-card"><span class="metric-label">Checklist</span><span class="metric-number">${checklistPct}%</span></div>
      </div>
    </section>`;

  let mainSection = "";
  if (normalizedPath === "documents") {
    const docCards = visibleDocs.length
      ? visibleDocs
          .map(
            (d) => `
          <article class="work-card">
            <div class="card-header">
              <div>
                <div class="title-row"><h2>${esc(d.title)}</h2><span class="tag mono">${esc(d.recordId)}</span></div>
                <div class="sub-line">Filed ${esc(d.filedAt)}${d.filedBy ? ` · By ${esc(d.filedBy)}` : ""}</div>
              </div>
              <span class="status-chip good"><span class="status-dot"></span>Tamper-Evident ✓</span>
            </div>
            ${d.sha256 ? `<p class="muted-note">SHA-256: <code>${esc(d.sha256)}</code></p>` : ""}
          </article>`,
          )
          .join("")
      : `<div class="empty-state"><h3>No Compliance Documents Filed Yet</h3><p>When IT completes equipment handover in POC 4, sealed Custody Certificate PDFs appear here automatically.</p></div>`;
    mainSection = `<h2 style="margin:0 0 0.75rem;">Shared Onboarding Documents</h2><div class="cards-stack">${docCards}</div>`;
  } else if (normalizedPath === "status") {
    const statusCards = visibleMilestones.length
      ? visibleMilestones
          .map((m) => {
            const st = stateTone(m.state);
            return `
            <article class="work-card">
              <div class="card-header">
                <div>
                  <div class="title-row"><h2>Request ${esc(m.requestId)}</h2><span class="tag mono">${esc(m.onboardingId)}</span></div>
                  <div class="sub-line">${esc(m.packageLabel || "Standard Kit")} · Updated ${esc(m.updatedAt)}</div>
                </div>
                <span class="status-chip ${st.tone}"><span class="status-dot"></span>${esc(st.label)}</span>
              </div>
              ${renderStepper(m.state)}
            </article>`;
          })
          .join("")
      : `<div class="empty-state"><h3>No Active Equipment Milestones</h3><p>Milestones appear automatically when POC 4 publishes <code>equipment-provisioning-poc.request.changed</code>.</p></div>`;
    mainSection = `<h2 style="margin:0 0 0.75rem;">Contractor Onboarding Status</h2><div class="cards-stack">${statusCards}</div>`;
  } else {
    let poc3Cases: Array<{
      id: string;
      caseKey?: string;
      projectId?: string;
      state: string;
      completed?: boolean;
      neededOn?: string;
      complianceDocs?: { offerSigned?: boolean; ndaSigned?: boolean; securityPolicySigned?: boolean };
    }> = [];
    try {
      const p3Path = resolve(process.cwd(), "../poc3-onboarding-coordinator/.poc-data/onboarding-cases.json");
      if (existsSync(p3Path)) {
        const raw = JSON.parse(readFileSync(p3Path, "utf8")) as Record<string, unknown>;
        if (Array.isArray(raw[params.business])) {
          poc3Cases = raw[params.business] as typeof poc3Cases;
        }
      }
    } catch {
      // Optional cross-POC cohort read; ignore in isolated test runs.
    }

    const projectCards = projects.length
      ? projects
          .map((p) => {
            const ownerFirst = p.owner ? names[p.owner] || p.owner : "Coordinator";
            const cohort = poc3Cases.filter((c) => c.projectId === p.id);
            const cohortReady = cohort.filter((c) => c.state === "ready" || c.completed).length;
            const cohortHtml = cohort.length
              ? `<ul class="side-list" style="margin-top:0.65rem;border-top:1px solid var(--line);padding-top:0.55rem;">
                  ${cohort
                    .slice(0, 6)
                    .map((c) => {
                      const d = c.complianceDocs ?? {};
                      const docsOk = [d.offerSigned && "Offer ✓", d.ndaSigned && "NDA ✓", d.securityPolicySigned && "Security ✓"].filter(Boolean).join(" · ");
                      return `<li style="display:flex;justify-content:space-between;gap:0.5rem;">
                        <span><strong>${esc(c.caseKey || c.id)}</strong> · ${esc(c.completed ? "Completed" : c.state.replace(/_/g, " "))}${c.neededOn ? ` (Start ${esc(c.neededOn)})` : ""}</span>
                        <span class="tag">${esc(docsOk || "Docs Pending")}</span>
                      </li>`;
                    })
                    .join("")}
                </ul>`
              : `<p class="muted-note" style="margin-top:0.5rem;">No onboarding hires linked to this Hiring Program yet.</p>`;
            return `
            <article class="work-card">
              <div class="card-header">
                <div>
                  <div class="title-row"><h2>${esc(p.title || p.id)}</h2>${p.key ? `<span class="tag mono">${esc(p.key)}</span>` : ""}<span class="tag accent">Client Shared</span></div>
                  <div class="sub-line">Primary Contact: <strong>${esc(ownerFirst)}</strong> · Cohort: <strong>${cohort.length} hires (${cohortReady} Day-1 ready)</strong></div>
                </div>
                <span class="status-chip progress"><span class="status-dot"></span>Active Program</span>
              </div>
              ${cohortHtml}
            </article>`;
          })
          .join("")
      : `<div class="empty-state"><h3>No Client-Shared Projects Found</h3><p>Share a Hiring Program project with a client in Steward to surface contractor progress here.</p></div>`;

    const checklistHtml = `
      <div class="box" style="margin-top:1rem;">
        <div class="box-head">
          <span class="eyebrow">Client Readiness Checklist (${doneChecklist}/${checklist.length} · ${checklistPct}%)</span>
          <span class="tag">${checklistPct === 100 ? "All Complete ✓" : "In Progress"}</span>
        </div>
        <ul class="side-list">
          ${checklist
            .map(
              (c) => `
            <li style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
              <span>${c.completed ? "☑" : "☐"} ${esc(c.label)}</span>
              <strong>${c.completed ? "Done" : "Pending"}</strong>
            </li>`,
            )
            .join("")}
        </ul>
      </div>`;

    const activityHtml = activity.length
      ? `<details class="timeline-details" style="margin-top:1rem;" open>
          <summary><span>Portal Event Feed (${activity.length})</span><span>▾</span></summary>
          <ul class="timeline-list">
            ${activity
              .slice(-6)
              .reverse()
              .map((a) => `<li><span>${esc(a.label)}</span><time>${esc(new Date(a.at).toLocaleString())}</time></li>`)
              .join("")}
          </ul>
        </details>`
      : "";

    mainSection = `<h2 style="margin:0 0 0.75rem;">Shared Hiring Programs</h2><div class="cards-stack">${projectCards}</div>${checklistHtml}${activityHtml}`;
  }

  const fragmentBody = `<section class="container" style="padding:1rem 0;">${readOnlyBanner}${navTabs}${kpiStrip}${mainSection}</section>`;
  return `<style>${buildSharedStyles("#7c3aed", "#6d28d9", "#f5f3ff", "#ddd6fe")}</style>${fragmentBody}`;
}

/**
 * Handles Steward lifecycle, client-share, and equipment-status events for POC 5.
 */
export async function handlePortalEvent(
  core: PortalCoreLike,
  store: ClientPortalStore,
  event: { id: string; type: string; business: string; data: Record<string, unknown> },
): Promise<void> {
  if (event.type === "module.read_only") {
    await store.patchMeta(event.business, { readOnly: true });
    return;
  }

  if (event.type === "equipment-provisioning-poc.request.changed") {
    const reqId = String(event.data.request || "");
    const onboardingId = String(event.data.onboarding || "");
    const state = String(event.data.state || "requested");
    if (reqId) {
      await store.upsertMilestone(event.business, {
        requestId: reqId,
        onboardingId,
        state,
        updatedAt: String(event.data.at || new Date().toISOString()),
      });
    }
    return;
  }

  if (event.type === "business.purged" || event.type === "records.erased" || (event.type === "module.disabled" && event.data.mode === "delete")) {
    const deleted = await store.deleteBusiness(event.business);
    await core.deletionReceipt(event.business, event.id, { deleted }).catch(() => undefined);
  }
}
