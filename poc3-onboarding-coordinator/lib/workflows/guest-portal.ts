import { SignInRefused, type SignedIn } from "@pente-ai-inc/module-sdk";
import { appendActivity } from "../../../shared/store.ts";
import type { OnboardingCase } from "../store.ts";
import type { OnboardingContext } from "./onboarding.ts";

/** Issues a scoped Pre-Day-1 guest key and assigns coordinator + IT helpers. */
export async function inviteGuestForCase(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  email: string,
  name: string,
): Promise<{ guestKeyId: string }> {
  const cleanEmail = email.trim();
  const cleanName = name.trim();
  if (!cleanEmail || !cleanName) {
    throw new SignInRefused("Guest email and name are required", "invalid_guest");
  }

  const caseItem = (await ctx.store.casesFor(business)).get(caseId);
  if (!caseItem) {
    throw new SignInRefused("Onboarding case not found", "not_found");
  }

  const expiresDate = new Date(`${caseItem.neededOn}T00:00:00Z`);
  expiresDate.setUTCDate(expiresDate.getUTCDate() + 7);

  const guest = await ctx.core.requestGuestKey(business, {
    email: cleanEmail,
    name: cleanName,
    label: `Day-1 Onboarding (${caseItem.requestKey || caseItem.id})`,
    scope: caseItem.id,
    expires_at: expiresDate.toISOString(),
  });

  const helperIds = [
    ...new Set([caseItem.handoffOwner, caseItem.reviewer, session.check.person].filter((id): id is string => Boolean(id))),
  ];
  if (helperIds.length > 0) {
    const roleWords: Record<string, string> = {};
    for (const h of helperIds) {
      roleWords[h] = h === caseItem.reviewer && h !== caseItem.handoffOwner ? "Hiring Manager" : "Onboarding Coordinator";
    }
    await ctx.core
      .setScopeHelpers(business, caseItem.id, { helpers: helperIds, role_words: roleWords })
      .catch(() => undefined);
  }

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.guestKeyId = guest.id;
    target.guestScope = caseItem.id;
    target.guestStatus = guest.status;
    appendActivity(target, `Pre-Day-1 guest portal invited (${guest.id})`);
  });

  void ctx.core
    .audit(business, { action: "guest_portal_invited", record_type: "onboarding_case", record_id: caseItem.id }, session.accessToken)
    .catch(() => undefined);

  return { guestKeyId: guest.id };
}

/** Revokes an active Pre-Day-1 guest access key for an onboarding case. */
export async function revokeGuestForCase(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
): Promise<void> {
  const caseItem = (await ctx.store.casesFor(business)).get(caseId);
  if (!caseItem?.guestKeyId) {
    throw new SignInRefused("No active guest key for this onboarding case", "not_found");
  }

  await ctx.core.revokeGuestKey(business, caseItem.guestKeyId);

  await ctx.store.updateBusiness(business, (cases) => {
    const target = cases.get(caseId);
    if (!target) return;
    target.guestStatus = "revoked";
    delete target.guestKeyId;
    appendActivity(target, "Pre-Day-1 guest portal access revoked", "warning");
  });

  void ctx.core
    .audit(business, { action: "guest_portal_revoked", record_type: "onboarding_case", record_id: caseId }, session.accessToken)
    .catch(() => undefined);
}

/** Sends a guest notification when equipment is ready, if an active guest key exists. */
export async function notifyGuestIfReady(
  ctx: OnboardingContext,
  business: string,
  item: OnboardingCase,
): Promise<void> {
  if (!item.guestKeyId || item.state !== "ready") return;
  await ctx.core
    .notifyGuest(business, item.guestKeyId, {
      title: "Your Day-1 hardware kit is ready",
      body: `IT finished preparing your ${item.package} hardware (${item.requestKey || item.id}) for ${item.neededOn}.`,
      link: `/guest/${item.id}`,
      kind: "info",
      key: `guest-ready:${item.id}`,
    })
    .catch((err: unknown) => {
      console.warn("[POC3 notifyGuest skipped]:", err instanceof Error ? err.message : err);
    });
}

/**
 * Resolves a scoped guest portal view, strictly enforcing guest scope
 * isolation (`biz.guest.scope === caseId`) for guest viewers.
 */
export async function loadGuestPortalData(
  ctx: OnboardingContext,
  session: SignedIn,
  business: string,
  caseId: string,
  coordinatorRole: string,
): Promise<{
  item: OnboardingCase;
  helpers: Array<{ id: string; roleWords?: string }>;
  activeKeyStatus?: string;
}> {
  const biz = session.check.businesses.find((b) => b.business === business);
  if (!biz) {
    throw new SignInRefused("You do not have access to this business", "module_off");
  }

  const isGuest = biz.role === "guest";
  if (isGuest) {
    if (biz.guest?.scope !== caseId) {
      throw new SignInRefused("Guest access is strictly scoped to one onboarding case", "guest_forbidden");
    }
  } else if (!(biz.module_roles ?? []).includes(coordinatorRole)) {
    throw new SignInRefused("Coordinator role or scoped guest key required", "role_required");
  }

  const item = (await ctx.store.casesFor(business)).get(caseId);
  if (!item) {
    throw new SignInRefused("Onboarding case not found", "not_found");
  }

  const [helpersRes, keysRes] = await Promise.all([
    ctx.core.listScopeHelpers(business, caseId).catch(() => ({ scope: caseId, helpers: [] })),
    !isGuest ? ctx.core.listGuestKeys(business, caseId).catch(() => ({ keys: [] })) : Promise.resolve({ keys: [] }),
  ]);

  const matchedKey = keysRes.keys.find((k) => k.id === item.guestKeyId);
  return {
    item,
    helpers: helpersRes.helpers.map((h) => ({ id: h.id, roleWords: h.role_words })),
    activeKeyStatus: matchedKey?.status ?? item.guestStatus,
  };
}
