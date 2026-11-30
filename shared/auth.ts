import { randomBytes } from "node:crypto";
import { TtlCache } from "./cache.ts";

export interface BusinessMembership {
  business: string;
  name?: string | null;
  role?: string;
  roles?: string[];
  partner?: { business: string; grant_id: string };
}

/** Returns true when the signed-in viewer is an external Partner collaborating in this business. */
export function isPartnerMember(member?: BusinessMembership | null): boolean {
  return member?.role === "partner" || Boolean(member?.partner);
}

export interface SignedInLike {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  refreshExpiresAt?: number | null;
  check: {
    person: string;
    businesses: BusinessMembership[];
  };
}

export interface BusinessOption {
  id: string;
  name: string;
}

export interface PendingSignIn {
  state: string;
  verifier: string;
  at: number;
  returnTo?: string;
}

export interface AuthConfig<S extends SignedInLike = SignedInLike> {
  signIn: {
    start(): { url: string; state: string; verifier: string };
    finish(url: string, pending: { state: string; verifier: string }): Promise<S>;
  };
  sessions: {
    create(session: S): Promise<string> | string;
    get(id: string | null): Promise<S | Error | null> | S | Error | null;
  };
  personRoles: (business: string, person: string, viewer: string) => Promise<string[]>;
  rolesIn: (session: S, business: string) => string[];
  createRefusal: (message: string, code: string) => Error;
  redirectUri: string;
  defaultRedirectOrigin: string;
  rolesCacheTtlMs?: number;
}

/** Extracts a named cookie value from an incoming HTTP Request. */
export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/** Builds a standardized HttpOnly SameSite=Lax Set-Cookie header value. */
export function formatSessionCookie(name: string, value: string, maxAgeSeconds: number, redirectUri: string): string {
  const secure = redirectUri.startsWith("https://") ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

/** Formats unique display labels for businesses, disambiguating identical names. */
export function normalizeBusinesses(businesses: BusinessMembership[]): BusinessOption[] {
  const nameCounts = new Map<string, number>();
  for (const item of businesses) {
    const label = item.name || item.business;
    nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
  }
  return businesses.map((item) => {
    const label = item.name || item.business;
    const duplicate = (nameCounts.get(label) ?? 0) > 1;
    return {
      id: item.business,
      name: duplicate ? `${label} (${item.business.slice(-4)})` : label,
    };
  });
}

/** Derives a short cookie namespace suffix from redirectUri so sibling localhost ports stay isolated. */
function cookieSuffix(redirectUri: string): string {
  try {
    const parsed = new URL(redirectUri);
    return parsed.port || parsed.hostname.replace(/[^A-Za-z0-9]/g, "") || "app";
  } catch {
    return "app";
  }
}

/**
 * Shared Steward OIDC sign-in, session validation, business resolution, and
 * live role resolution across linked-mode POC modules.
 */
export class StewardAuth<S extends SignedInLike = SignedInLike> {
  readonly #cfg: AuthConfig<S>;
  readonly #pending = new Map<string, PendingSignIn>();
  readonly #rolesCache = new TtlCache<string[]>();
  readonly #rolesTtlMs: number;
  readonly #signinCookie: string;
  readonly #sessionCookie: string;

  constructor(cfg: AuthConfig<S>) {
    this.#cfg = cfg;
    this.#rolesTtlMs = cfg.rolesCacheTtlMs ?? 45_000;
    const suffix = cookieSuffix(cfg.redirectUri);
    this.#signinCookie = `steward_signin_${suffix}`;
    this.#sessionCookie = `steward_session_${suffix}`;
  }

  /** Initiates OIDC PKCE authorization redirect to Steward. */
  startSignIn(request?: Request): Response {
    const url = request ? new URL(request.url) : null;
    const returnTo = url?.searchParams.get("return_to") || request?.headers.get("referer") || undefined;
    const start = this.#cfg.signIn.start();
    const id = randomBytes(18).toString("base64url");
    this.#pending.set(id, { state: start.state, verifier: start.verifier, at: Date.now(), returnTo });
    return new Response(null, {
      status: 302,
      headers: {
        location: start.url,
        "set-cookie": formatSessionCookie(this.#signinCookie, id, 600, this.#cfg.redirectUri),
      },
    });
  }

  /** Completes OIDC callback, creates a Steward session, and resolves default business. */
  async completeCallback(
    request: Request,
    pickDefaultBusiness: (businesses: S["check"]["businesses"]) => Promise<string>,
    allowedReturnPrefixes: string[] = ["/"],
  ): Promise<Response> {
    const id = readCookie(request, this.#signinCookie);
    const pending = id ? this.#pending.get(id) : undefined;
    if (id) this.#pending.delete(id);
    if (!pending) {
      throw this.#cfg.createRefusal("Missing or expired Steward sign-in state.", "state_mismatch");
    }

    const completed = await this.#cfg.signIn.finish(request.url, pending);
    const sessionId = await this.#cfg.sessions.create(completed);
    const business = await pickDefaultBusiness(completed.check.businesses);

    let location = `/?business=${encodeURIComponent(business)}`;
    if (pending.returnTo) {
      try {
        const parsed = new URL(pending.returnTo, this.#cfg.defaultRedirectOrigin);
        const permitted = allowedReturnPrefixes.some((prefix) =>
          prefix === "/" ? parsed.pathname === "/" : parsed.pathname.startsWith(prefix),
        );
        if (permitted) {
          if (!parsed.searchParams.has("business") && business) {
            parsed.searchParams.set("business", business);
          }
          location = parsed.pathname + parsed.search;
        }
      } catch {
        // Ignore malformed referer strings and use default landing page.
      }
    }

    return new Response(null, {
      status: 303,
      headers: {
        location,
        "set-cookie": formatSessionCookie(this.#sessionCookie, sessionId, 8 * 3600, this.#cfg.redirectUri),
      },
    });
  }

  /** Validates the viewer session without binding to a specific business yet. */
  async requireSession(request: Request): Promise<S> {
    const session = await this.#cfg.sessions.get(readCookie(request, this.#sessionCookie));
    if (session instanceof Error) throw session;
    if (!session) throw this.#cfg.createRefusal("Sign in with Steward to continue", "sign_on_required");
    return session;
  }

  /** Resolves an authorized session and active business ID for the request. */
  async activeSession(
    request: Request,
    pickDefaultBusiness: (businesses: S["check"]["businesses"]) => Promise<string>,
    requestedBusiness?: string,
  ): Promise<{ session: S; business: string }> {
    const session = await this.requireSession(request);
    const url = new URL(request.url);
    const fallback = await pickDefaultBusiness(session.check.businesses);
    const business = requestedBusiness || url.searchParams.get("business") || fallback;
    if (!session.check.businesses.some((item) => item.business === business)) {
      throw this.#cfg.createRefusal("This module is switched off or unavailable in this business", "module_off");
    }
    return { session, business };
  }

  /** Creates a refusal error using the module's SDK refusal class. */
  refuse(message: string, code: string): Error {
    return this.#cfg.createRefusal(message, code);
  }

  /** Reads live module roles from Steward with short-TTL caching (invalidated by role webhooks). */
  async currentRoles(business: string, session: S): Promise<string[]> {
    const signedInRoles = this.#cfg.rolesIn(session, business);
    const cacheKey = `${business}:${session.check.person}`;
    const liveRoles = await this.#rolesCache
      .getOrLoad(cacheKey, this.#rolesTtlMs, () =>
        this.#cfg.personRoles(business, session.check.person, session.accessToken),
      )
      .catch((): string[] => []);
    return liveRoles.length > 0 ? liveRoles : signedInRoles;
  }

  /** Invalidates cached module roles for a business when Steward notifies of role changes. */
  invalidateBusinessRoles(business: string): void {
    this.#rolesCache.invalidatePrefix(`${business}:`);
  }

  /** Clears the viewer's Steward session cookie and restarts sign-in. */
  logout(): Response {
    return new Response(null, {
      status: 302,
      headers: {
        location: "/steward/signin",
        "set-cookie": formatSessionCookie(this.#sessionCookie, "", 0, this.#cfg.redirectUri),
      },
    });
  }
}
