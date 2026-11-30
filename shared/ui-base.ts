import { getPackageSpec } from "./packages.ts";

export function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
}

export interface ActivityView {
  at: string;
  label: string;
  tone: "info" | "warning" | "success";
}

export interface PersonView {
  id: string;
  name: string;
}

export interface BusinessView {
  id: string;
  name: string;
}

export interface HireProfile {
  name: string;
  role: string;
  department: string;
  hardware: string;
  avatar: string;
}

export const HIRE_PROFILES: Record<string, HireProfile> = {
  cnt_01m7ss2acmeg98s0a08xbw6hgy: {
    name: "Alice Johnson",
    role: "Senior Software Engineer",
    department: "Platform Engineering",
    hardware: '16" MacBook Pro M3 Max, 36GB RAM · 27" 4K Monitor',
    avatar: "AJ",
  },
  cnt_01m7ssbv1nekfsdmk9kemz5ce9: {
    name: "David Miller",
    role: "Lead Product Designer",
    department: "Design & UX",
    hardware: '16" MacBook Pro M3 Pro, 32GB RAM · Dual 27" Displays',
    avatar: "DM",
  },
  cnt_01m7ssp581ezx99fcg4efy84ts: {
    name: "Sarah Connor",
    role: "DevOps Engineer",
    department: "Cloud Infrastructure",
    hardware: "ThinkPad X1 Carbon Gen 12, 32GB RAM · YubiKey 5C NFC",
    avatar: "SC",
  },
  cnt_01m7sfhsvcee49195wzqwa21z5: {
    name: "Michael Chen",
    role: "Frontend Developer",
    department: "Web Experience",
    hardware: '14" MacBook Pro M3, 18GB RAM · Dell UltraSharp 32"',
    avatar: "MC",
  },
  cnt_01m7sgtbwfee4aw91zwmnf16m5: {
    name: "Elena Rostova",
    role: "Senior Data Analyst",
    department: "Business Intelligence",
    hardware: '16" MacBook Pro M3, 36GB RAM · Dual Monitor Dock',
    avatar: "ER",
  },
  cnt_bob_joining_today: {
    name: "Bob Martinez",
    role: "Senior Backend Engineer",
    department: "Core Systems",
    hardware: '16" MacBook Pro M3, 36GB RAM · Ergonomic Mechanical Keyboard',
    avatar: "BM",
  },
};

export function registerHireProfile(contactId: string, profile: HireProfile): void {
  HIRE_PROFILES[contactId] = profile;
  try {
    const fs = require("node:fs");
    const path = require("node:path");
    const p1 = path.join(process.cwd(), ".poc-data", "hire-profiles.json");
    const p2 = path.join(process.cwd(), "..", "poc4-equipment-provisioning", ".poc-data", "hire-profiles.json");
    const p3 = path.join(process.cwd(), "..", "poc3-onboarding-coordinator", ".poc-data", "hire-profiles.json");
    const payload = JSON.stringify(HIRE_PROFILES, null, 2);
    for (const p of [p1, p2, p3]) {
      try {
        fs.writeFileSync(p, payload, "utf8");
      } catch {}
    }
  } catch {}
}

export function getHireProfile(contactId?: string, packageKey?: string): HireProfile {
  let profile: HireProfile | undefined = contactId ? HIRE_PROFILES[contactId] : undefined;
  if (!profile && contactId) {
    try {
      const fs = require("node:fs");
      const path = require("node:path");
      const file = path.join(process.cwd(), ".poc-data", "hire-profiles.json");
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (data[contactId]) {
          HIRE_PROFILES[contactId] = data[contactId];
          profile = data[contactId];
        }
      }
    } catch {}
  }
  if (!profile && contactId && contactId.toLowerCase().includes("bob")) {
    profile = HIRE_PROFILES.cnt_bob_joining_today;
  }
  const spec = getPackageSpec(packageKey);
  if (profile) {
    return packageKey ? { ...profile, hardware: spec.hardware } : profile;
  }
  return {
    name: "New Hire",
    role: "New Team Member",
    department: "Operations",
    hardware: spec.hardware,
    avatar: "NH",
  };
}

export function deadline(neededOn: string): { label: string; tone: "normal" | "soon" | "bad"; days: number } {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(`${neededOn}T00:00:00`);
  const days = Math.round((due.getTime() - today.getTime()) / 86_400_000);
  if (Number.isNaN(days)) return { label: `Needed by ${neededOn}`, tone: "normal", days: 0 };
  if (days < 0) return { label: `Overdue ${Math.abs(days)}d`, tone: "bad", days };
  if (days === 0) return { label: "Due today", tone: "bad", days };
  if (days <= 2) return { label: `Due in ${days}d`, tone: "soon", days };
  return { label: `${days}d left (${neededOn})`, tone: "normal", days };
}

export function addDays(dateStr: string, count: number): string {
  try {
    const d = new Date(`${dateStr}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return dateStr;
    d.setUTCDate(d.getUTCDate() + count);
    return d.toISOString().slice(0, 10);
  } catch {
    return dateStr;
  }
}

export function initials(name?: string): string {
  if (!name) return "?";
  return (
    name
      .trim()
      .split(/\s+/)
      .map((p) => p[0])
      .slice(0, 2)
      .join("")
      .toUpperCase() || "?"
  );
}

export function renderRefusedPage(title: string, code: string, message: string, accentHex: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Access Refused · ${esc(title)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 2.25rem; max-width: 460px; width: 100%; box-shadow: 0 10px 25px -5px rgb(0 0 0 / 0.06); text-align: center; }
    .icon { width: 52px; height: 52px; border-radius: 50%; background: #fef2f2; color: #dc2626; display: inline-grid; place-items: center; margin-bottom: 1rem; font-weight: 800; font-size: 1.25rem; }
    h1 { font-size: 1.35rem; margin-bottom: 0.5rem; }
    p { color: #64748b; font-size: 0.92rem; line-height: 1.5; margin-bottom: 1.5rem; }
    .btn { display: inline-block; background: ${accentHex}; color: #fff; padding: 0.65rem 1.4rem; border-radius: 9999px; text-decoration: none; font-weight: 600; font-size: 0.9rem; }
    .code { font-family: ui-monospace, monospace; font-size: 0.74rem; color: #94a3b8; margin-top: 1.1rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">!</div>
    <h1>Access Refused</h1>
    <p data-steward-refused="${esc(code)}">${esc(message)}</p>
    <a href="/steward/signin" class="btn">Sign in with Steward</a>
    <div class="code">Reason code: ${esc(code)}</div>
  </div>
</body>
</html>`;
}

export function buildSharedStyles(accent: string, accentHover: string, accentLight: string, accentBorder: string): string {
  return `
    :root {
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --ink: #0f172a;
      --ink-2: #334155;
      --muted: #64748b;
      --line: #e2e8f0;
      --line-strong: #cbd5e1;
      --panel: #ffffff;
      --panel-alt: #f8fafc;
      --bg: #f1f5f9;
      --accent: ${accent};
      --accent-hover: ${accentHover};
      --accent-light: ${accentLight};
      --accent-border: ${accentBorder};
      --radius: 12px;
      --radius-sm: 8px;
      --shadow-sm: 0 1px 2px rgb(0 0 0 / 0.05);
      --shadow: 0 1px 3px rgb(0 0 0 / 0.08), 0 1px 2px -1px rgb(0 0 0 / 0.06);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--font-sans); background: var(--bg); color: var(--ink); line-height: 1.5; -webkit-font-smoothing: antialiased; }
    a { color: var(--accent); }
    .top-bar { background: #0f172a; color: #fff; border-bottom: 1px solid rgb(255 255 255 / 0.08); position: sticky; top: 0; z-index: 40; }
    .top-inner { max-width: 1120px; margin: 0 auto; padding: 0.7rem 1.25rem; display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
    .brand-group { display: flex; align-items: center; gap: 0.65rem; }
    .brand-icon { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); display: grid; place-items: center; color: #fff; font-weight: 800; font-size: 0.9rem; }
    .brand-name { font-size: 1rem; font-weight: 700; letter-spacing: -0.01em; }
    .business-pill { font-size: 0.76rem; background: rgb(255 255 255 / 0.12); color: #e2e8f0; padding: 0.15rem 0.55rem; border-radius: 9999px; margin-left: 0.4rem; }
    .top-actions { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
    .role-badge { font-size: 0.74rem; font-weight: 600; background: rgb(255 255 255 / 0.12); color: #e2e8f0; border: 1px solid rgb(255 255 255 / 0.2); padding: 0.2rem 0.6rem; border-radius: 9999px; }
    .nav-pill { font-size: 0.78rem; font-weight: 600; color: #fff; background: rgb(255 255 255 / 0.14); padding: 0.3rem 0.75rem; border-radius: 9999px; text-decoration: none; border: 1px solid rgb(255 255 255 / 0.18); }
    .nav-pill:hover { background: rgb(255 255 255 / 0.22); }
    .user-greeting { font-size: 0.82rem; color: #cbd5e1; }
    .signout-link { font-size: 0.78rem; color: #94a3b8; text-decoration: none; padding: 0.25rem 0.5rem; }
    .signout-link:hover { color: #fff; }
    .container { max-width: 1120px; margin: 0 auto; padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem; }
    .toolbar-row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
    .toolbar-group { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
    .switcher-form { display: inline-flex; align-items: center; gap: 0.45rem; background: var(--panel); padding: 0.35rem 0.65rem; border-radius: 9999px; border: 1px solid var(--line); box-shadow: var(--shadow-sm); }
    .switcher-form label { font-size: 0.74rem; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
    .switcher-form select { font-size: 0.84rem; font-weight: 600; color: var(--ink); border: none; background: transparent; cursor: pointer; outline: none; }
    .btn-ghost-sm { font-size: 0.76rem; font-weight: 600; padding: 0.2rem 0.55rem; border-radius: 9999px; border: 1px solid var(--line-strong); background: var(--panel-alt); color: var(--ink-2); cursor: pointer; text-decoration: none; }
    .summary-strip { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 1rem 1.25rem; box-shadow: var(--shadow-sm); display: flex; align-items: center; justify-content: space-between; gap: 1.25rem; flex-wrap: wrap; }
    .summary-title h1 { font-size: 1.35rem; font-weight: 800; letter-spacing: -0.02em; }
    .summary-title p { font-size: 0.86rem; color: var(--muted); margin-top: 0.15rem; }
    .metrics-grid { display: flex; gap: 0.55rem; flex-wrap: wrap; }
    .metric-card { background: var(--panel-alt); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 0.55rem 0.85rem; min-width: 96px; text-decoration: none; color: var(--ink); display: flex; flex-direction: column; transition: border-color 0.12s; }
    .metric-card:hover { border-color: var(--accent); }
    .metric-card.is-active { background: var(--accent-light); border-color: var(--accent); }
    .metric-label { font-size: 0.7rem; font-weight: 700; text-transform: uppercase; color: var(--muted); letter-spacing: 0.03em; }
    .metric-number { font-size: 1.25rem; font-weight: 800; line-height: 1.2; margin-top: 0.1rem; }
    .notice-bar { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; padding: 0.7rem 1rem; border-radius: var(--radius-sm); font-size: 0.88rem; font-weight: 600; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
    .attention-banner { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; padding: 0.7rem 1rem; border-radius: var(--radius-sm); font-size: 0.86rem; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
    .filter-bar { display: flex; gap: 0.45rem; flex-wrap: wrap; }
    .filter-tab { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.4rem 0.8rem; border-radius: 9999px; background: var(--panel); border: 1px solid var(--line); color: var(--ink-2); text-decoration: none; font-size: 0.82rem; font-weight: 600; }
    .filter-tab.active { background: var(--ink); border-color: var(--ink); color: #fff; }
    .count-pill { font-size: 0.72rem; padding: 0.05rem 0.45rem; border-radius: 9999px; background: rgb(15 23 42 / 0.08); }
    .filter-tab.active .count-pill { background: rgb(255 255 255 / 0.2); color: #fff; }
    .cards-stack { display: flex; flex-direction: column; gap: 1rem; }
    .work-card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
    .work-card.is-blocked { border-color: #fca5a5; }
    .card-header { padding: 1rem 1.25rem; display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
    .person-block { display: flex; gap: 0.85rem; align-items: flex-start; }
    .avatar { width: 42px; height: 42px; border-radius: 10px; background: var(--accent-light); color: var(--accent); border: 1px solid var(--accent-border); font-weight: 800; font-size: 0.9rem; display: grid; place-items: center; flex-shrink: 0; }
    .title-row { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; }
    .title-row h2 { font-size: 1.08rem; font-weight: 800; }
    .tag { font-size: 0.72rem; font-weight: 600; padding: 0.14rem 0.5rem; border-radius: 9999px; background: var(--panel-alt); border: 1px solid var(--line); color: var(--ink-2); }
    .tag.accent { background: var(--accent-light); border-color: var(--accent-border); color: var(--accent); }
    .tag.mono { font-family: ui-monospace, monospace; background: #f1f5f9; }
    .sub-line { font-size: 0.83rem; color: var(--ink-2); margin-top: 0.2rem; }
    .meta-line { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; font-size: 0.79rem; color: var(--muted); margin-top: 0.3rem; }
    .deadline.soon { color: #b45309; font-weight: 700; }
    .deadline.bad { color: #b91c1c; font-weight: 700; }
    .status-chip { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.28rem 0.7rem; border-radius: 9999px; font-size: 0.78rem; font-weight: 700; border: 1px solid var(--line); background: var(--panel-alt); white-space: nowrap; }
    .status-chip.good { background: #dcfce7; border-color: #bbf7d0; color: #166534; }
    .status-chip.bad { background: #fee2e2; border-color: #fecaca; color: #991b1b; }
    .status-chip.waiting { background: #fef3c7; border-color: #fde68a; color: #92400e; }
    .status-chip.progress { background: var(--accent-light); border-color: var(--accent-border); color: var(--accent); }
    .status-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .stepper { padding: 0.7rem 1.25rem; background: var(--panel-alt); border-bottom: 1px solid var(--line); display: flex; align-items: center; gap: 0.5rem; overflow-x: auto; }
    .step-pill { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.76rem; font-weight: 600; color: var(--muted); white-space: nowrap; }
    .step-pill .dot { width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; font-size: 0.68rem; border: 1px solid var(--line-strong); background: #fff; }
    .step-pill.done { color: #166534; }
    .step-pill.done .dot { background: #16a34a; border-color: #16a34a; color: #fff; }
    .step-pill.current { color: var(--accent); font-weight: 700; }
    .step-pill.current .dot { background: var(--accent); border-color: var(--accent); color: #fff; }
    .step-pill.blocked { color: #b91c1c; font-weight: 700; }
    .step-pill.blocked .dot { background: #dc2626; border-color: #dc2626; color: #fff; }
    .step-sep { color: var(--line-strong); font-size: 0.85rem; }
    .card-body { padding: 1rem 1.25rem; display: grid; grid-template-columns: 1fr 270px; gap: 1rem; align-items: start; }
    .main-col { display: flex; flex-direction: column; gap: 0.75rem; min-width: 0; }
    .side-col { display: flex; flex-direction: column; gap: 0.75rem; }
    .box { background: var(--panel-alt); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 0.85rem 1rem; }
    .box.highlight { background: var(--accent-light); border-color: var(--accent-border); }
    .box.success { background: #f0fdf4; border-color: #bbf7d0; }
    .box.warning { background: #fffbeb; border-color: #fde68a; }
    .box.danger { background: #fef2f2; border-color: #fecaca; color: #991b1b; }
    .box-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.45rem; flex-wrap: wrap; }
    .eyebrow { font-size: 0.7rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .box-title { font-size: 0.92rem; font-weight: 700; color: var(--ink); }
    .muted-note { font-size: 0.82rem; color: var(--muted); }
    .btn { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.82rem; font-weight: 600; padding: 0.45rem 0.9rem; border-radius: var(--radius-sm); border: 1px solid transparent; cursor: pointer; text-decoration: none; transition: background 0.12s; }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary { background: #fff; color: var(--ink); border-color: var(--line-strong); }
    .btn-secondary:hover { background: var(--panel-alt); }
    .btn-danger-outline { background: #fff; color: #b91c1c; border-color: #fca5a5; }
    .input, select.input { font-size: 0.84rem; padding: 0.42rem 0.65rem; border: 1px solid var(--line-strong); border-radius: var(--radius-sm); background: #fff; color: var(--ink); }
    .inline-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
    .side-list { list-style: none; display: flex; flex-direction: column; gap: 0.5rem; font-size: 0.8rem; }
    .side-list li { display: flex; justify-content: space-between; gap: 0.5rem; color: var(--ink-2); }
    .timeline-details { border-top: 1px solid var(--line); background: var(--panel-alt); }
    .timeline-details summary { padding: 0.6rem 1.25rem; font-size: 0.8rem; font-weight: 600; color: var(--muted); cursor: pointer; list-style: none; display: flex; justify-content: space-between; }
    .timeline-list { list-style: none; padding: 0 1.25rem 0.85rem; display: flex; flex-direction: column; gap: 0.4rem; }
    .timeline-list li { font-size: 0.79rem; display: flex; justify-content: space-between; gap: 0.75rem; color: var(--ink-2); }
    .timeline-list time { color: var(--muted); font-size: 0.74rem; white-space: nowrap; }
    .empty-state { background: var(--panel); border: 1px dashed var(--line-strong); border-radius: var(--radius); padding: 2.5rem 1.5rem; text-align: center; }
    .empty-state h2 { font-size: 1.15rem; margin-bottom: 0.4rem; }
    .empty-state p { color: var(--muted); font-size: 0.88rem; max-width: 520px; margin: 0 auto 1rem; }
    @media (max-width: 860px) { .card-body { grid-template-columns: 1fr; } }
  `;
}
