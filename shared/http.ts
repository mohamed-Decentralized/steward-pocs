import type { SignedInLike, StewardAuth } from "./auth.ts";

export type RefusalRenderer = (code: string, message: string) => string;

interface StewardLikeError {
  name?: string;
  code?: string;
  status?: number;
  message?: string;
  refusal?: { message?: string };
}

/** Renders an HTML refusal response from SignInRefused or CoreError shapes. */
export function toRefusedResponse(
  error: unknown,
  renderRefused: RefusalRenderer,
  fallbackMessage: string,
  logPrefix: string,
): Response {
  console.error(`[${logPrefix} Refusal / Error]:`, error);
  if (error instanceof Error && error.name === "SignInRefused") {
    const err = error as StewardLikeError;
    const status = err.code === "state_mismatch" ? 400 : 403;
    return htmlResponse(renderRefused(err.code ?? "access_refused", error.message), status);
  }
  const coreErr = error instanceof Error && error.name === "CoreError" ? (error as StewardLikeError) : null;
  const code = coreErr?.code || "access_refused";
  const message = coreErr?.refusal?.message || (error instanceof Error ? error.message : fallbackMessage);
  return htmlResponse(renderRefused(code, message), coreErr?.status || 403);
}

/** Returns an uncached HTML response with optional Server-Timing header. */
export function htmlResponse(html: string, status = 200, serverTiming?: string): Response {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  };
  if (serverTiming) {
    headers["server-timing"] = serverTiming;
  }
  return new Response(html, { status, headers });
}

/** Returns a 303 redirect to `/` with query parameters. */
export function redirectHome(business: string, notice?: string, extraParams?: Record<string, string>): Response {
  const params = new URLSearchParams({ business });
  if (notice) params.set("notice", notice);
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      params.set(k, v);
    }
  }
  return new Response(null, {
    status: 303,
    headers: { location: `/?${params.toString()}` },
  });
}

export interface ActionContext<S extends SignedInLike = SignedInLike> {
  form: FormData;
  session: S;
  business: string;
  roles: string[];
}

export interface ActionPolicy {
  requiredRole?: string;
  roleErrorMessage?: string;
  isReadOnly?: (business: string) => Promise<boolean>;
}

/**
 * Wraps POST form routes with uniform session validation, read-only enforcement,
 * role checks, and refusal rendering so route handlers stay focused on business logic.
 */
export async function withAuthorizedForm<S extends SignedInLike>(
  request: Request,
  auth: StewardAuth<S>,
  pickDefaultBusiness: (businesses: S["check"]["businesses"]) => Promise<string>,
  renderRefused: RefusalRenderer,
  fallbackMessage: string,
  logPrefix: string,
  policy: ActionPolicy,
  handler: (ctx: ActionContext<S>) => Promise<Response>,
): Promise<Response> {
  try {
    const form = await request.formData();
    const requestedBusiness = String(form.get("business") || "");
    const { session, business } = await auth.activeSession(request, pickDefaultBusiness, requestedBusiness);
    if (policy.isReadOnly && (await policy.isReadOnly(business))) {
      throw auth.refuse("This module is in read-only mode after switch-off.", "read_only");
    }
    const roles = await auth.currentRoles(business, session);
    if (policy.requiredRole && !roles.includes(policy.requiredRole)) {
      throw auth.refuse(policy.roleErrorMessage || "You do not have permission for this action.", "role_required");
    }
    return await handler({ form, session, business, roles });
  } catch (error) {
    return toRefusedResponse(error, renderRefused, fallbackMessage, logPrefix);
  }
}
