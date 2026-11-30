import { SignInRefused, type Envelope, type SignedIn } from "@pente-ai-inc/module-sdk";
import { appendActivity } from "../../../shared/store.ts";
import type { OnboardingContext } from "./onboarding.ts";

export const ASK_CRITERIA = [
  { id: "crit_equip", label: "IT equipment kit configured, verified ready, and allocated for start date" },
  { id: "crit_access", label: "Hiring manager, team assignment, and Day-1 role expectations confirmed" },
  { id: "crit_accounts", label: "Core workspace accounts, SSO, and department permissions scoped" },
  { id: "crit_welcome", label: "Day-1 welcome instructions and Pre-Day-1 arrival details prepared" },
  { id: "crit_checkin", label: "First-day manager check-in and first-week onboarding review scheduled" },
] as const;

/** Attaches a genuine Steward Hiring Wave Project (`tsk_...`) to an onboarding case. */
export async function linkCaseToProject(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  projectId: string,
): Promise<{ projectKey: string }> {
  const cleanProjectId = projectId.trim();
  if (!cleanProjectId) {
    throw new SignInRefused("Select a Steward project", "invalid_project");
  }

  const project = await ctx.core.project(business, cleanProjectId);
  const projectKey = project.key_prefix || project.id.slice(-4).toUpperCase();
  const updated = await ctx.store.updateBusiness(business, (cases) => {
    const item = cases.get(caseId);
    if (!item) return null;
    item.projectId = project.id;
    item.projectKey = projectKey;
    item.projectTitle = project.name;
    appendActivity(item, `Linked to project ${projectKey} (${project.name})`);
    return item;
  });

  if (!updated) {
    throw new SignInRefused("Onboarding case not found", "not_found");
  }

  void ctx.core
    .audit(business, { action: "onboarding_project_linked", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  return { projectKey };
}

/**
 * Sends a structured `onboarding_verify` Day-1 sign-off ask to the assigned manager/reviewer,
 * automatically linking the business's active Hiring Program project if not yet linked on the case.
 */
export async function sendReadinessAsk(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  fallbackProjectId?: string,
): Promise<{ askId: string }> {
  let item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item) {
    throw new SignInRefused("Onboarding case not found", "not_found");
  }

  let projectId = item.projectId;
  let projectKey = item.projectKey;

  if (!projectId) {
    const candidateProject =
      fallbackProjectId ||
      (await ctx.store.getMeta(business)).defaultProjectId ||
      (await ctx.core.projects(business).catch(() => ({ projects: [] }))).projects[0]?.id;
    if (!candidateProject) {
      throw new SignInRefused("Create a Hiring Program project in Steward first to enable Day-1 sign-offs", "project_required");
    }
    const linked = await linkCaseToProject(ctx, session, business, caseId, candidateProject);
    projectId = candidateProject;
    projectKey = linked.projectKey;
    item = (await ctx.store.casesFor(business)).get(caseId)!;
  }

  const to = item.reviewer || item.handoffOwner || session.check.person;
  if (!to) {
    throw new SignInRefused("Select a Hiring Manager before requesting Day-1 sign-off", "reviewer_required");
  }

  if (item.askId && item.askStatus === "open") {
    await ctx.core.withdrawAsk(business, item.askId).catch(() => undefined);
  }

  const prefix = projectKey && /^[A-Z][A-Z0-9]{1,9}$/.test(projectKey) ? projectKey : "ONB";
  const numMatch = item.requestKey?.match(/\d+$/);
  const num = numMatch
    ? numMatch[0]
    : String((Array.from(item.id).reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 899, 100)) + 100);

  const ask = await ctx.core.askPerson(business, {
    kind: "onboarding_verify",
    to,
    project: projectId,
    key: `${prefix}-${num}`,
    items: ASK_CRITERIA.map((c) => c.id),
    page: `ask-fragment/${item.id}`,
  });

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.askId = ask.id;
    target.askStatus = ask.status;
    delete target.askChoice;
    delete target.askNote;
    appendActivity(target, `Sent Day-1 readiness ask (${ask.id}) to reviewer`);
  });

  void ctx.core
    .audit(business, { action: "readiness_ask_sent", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);

  return { askId: ask.id };
}

/** Withdraws an open Day-1 readiness ask when cancelled or reviewer changes. */
export async function withdrawReadinessAsk(
  ctx: OnboardingContext,
  business: string,
  caseId: string,
): Promise<void> {
  const item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item?.askId) return;

  await ctx.core.withdrawAsk(business, item.askId).catch(() => undefined);

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.askStatus = "withdrawn";
    appendActivity(target, "Withdrew pending Day-1 readiness ask", "warning");
  });
}

/** Processes `ask.answered` webhook by fetching the full ask via `getAsk`. */
export async function handleAskAnswered(ctx: OnboardingContext, event: Envelope): Promise<void> {
  const askId = typeof event.data?.ask === "string" ? event.data.ask : null;
  if (!askId) return;

  const fullAsk = await ctx.core.getAsk(event.business, askId).catch(() => null);
  const choice = fullAsk?.choice || (typeof event.data?.choice === "string" ? event.data.choice : undefined);
  const note = fullAsk?.note;
  const ticks = fullAsk?.ticks;

  await ctx.store.updateBusiness(event.business, (cases) => {
    const item = [...cases.values()].find((c) => c.askId === askId);
    if (!item) return;
    item.askStatus = "answered";
    item.askChoice = choice;
    item.askNote = note;
    item.askTicks = ticks;
    if (choice !== "ready" && note) item.revisionReason = note;
    const tone = choice === "ready" ? "success" : "warning";
    appendActivity(
      item,
      choice === "ready"
        ? "Reviewer verified Day-1 readiness (Ready)"
        : `Reviewer flagged Day-1 readiness issue${note ? `: ${note.slice(0, 80)}` : ""} — ready to amend IT request`,
      tone,
    );
  });
}

/** Processes `ask.withdrawn` webhook when an ask is cancelled externally. */
export async function handleAskWithdrawn(ctx: OnboardingContext, event: Envelope): Promise<void> {
  const askId = typeof event.data?.ask === "string" ? event.data.ask : null;
  if (!askId) return;

  await ctx.store.updateBusiness(event.business, (cases) => {
    const item = [...cases.values()].find((c) => c.askId === askId);
    if (!item) return;
    item.askStatus = "withdrawn";
    appendActivity(item, "Day-1 readiness ask withdrawn in Steward", "warning");
  });
}
