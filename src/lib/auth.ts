/**
 * Neon Auth (Managed Better Auth) for the server.
 *
 * Clients never talk to Neon Auth directly. They call /v1/auth/*, and this
 * module turns those calls into Neon Auth requests and back into the token
 * pair the API has always returned:
 *
 *   access_token   a Neon Auth JWT (EdDSA, 15 minutes). Verified locally
 *                  against the branch's JWKS on every request, so there is no
 *                  auth round trip per API call.
 *   refresh_token  the Neon Auth session cookie value. Exchanged for a fresh
 *                  JWT by POST /v1/auth/refresh. Valid until the session ends
 *                  (sign-out, or 7 days without a refresh).
 *
 * Users, sessions and credentials live in the branch's `neon_auth` schema,
 * which the server's database role can read and write. Lookups and deletes
 * use SQL. Anything involving a password goes through the Neon Auth API,
 * since only it can hash and check passwords.
 *
 * Neon Auth requires a trusted Origin on POSTs. NEON_AUTH_ORIGIN must be one
 * of the branch's trusted domains (`neon neon-auth domain add <origin>`).
 * Localhost origins are trusted by default, which is what dev uses.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { sql, type Db } from "@/lib/db";

/** Cooperative office an admin holds, if any. Both are needed to approve a loan. */
export type OfficerRole = "secretary" | "president";

/** The authenticated user, as route handlers see it. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  email_verified: boolean;
}

export interface ResolvedUser {
  user: AuthUser;
  role: "admin" | "member";
  isAdmin: boolean;
  userId: string;
  /**
   * Which office this admin holds, or null. Distinct from `isAdmin`: every
   * officer is an admin, but most admins hold no office and so cannot sign
   * Part C of a loan application.
   */
  officerRole: OfficerRole | null;
  /** May manage admins, offices and the money settings. */
  isSuperAdmin: boolean;
}

export interface AuthSession {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at: number;
  token_type: "bearer";
  user: AuthUser;
}

/** A Neon Auth failure with the HTTP status the API should answer with. */
export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const ACCOUNT_CLOSED = {
  error: "This account is closed. Contact the office if you need your records.",
  reason: "account_closed",
};

/** A good access token for an account that has since been closed. */
export class AccountClosedError extends Error {
  constructor() {
    super(ACCOUNT_CLOSED.error);
  }
}

const BASE_URL = process.env.NEON_AUTH_BASE_URL;
if (!BASE_URL) throw new Error("Missing NEON_AUTH_BASE_URL");
const ORIGIN = process.env.NEON_AUTH_ORIGIN ?? "http://localhost:3000";
const ISSUER = new URL(BASE_URL).origin;
const JWKS = createRemoteJWKSet(
  new URL(process.env.NEON_AUTH_JWKS_URL ?? `${BASE_URL}/.well-known/jwks.json`),
);

// ---------------------------------------------------------------------------
// Neon Auth HTTP
// ---------------------------------------------------------------------------

interface AuthResponse<T> {
  status: number;
  body: T;
  /** Signed session cookie value from Set-Cookie, when the response set one. */
  sessionCookie: string | null;
}

interface BetterAuthUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

function sessionCookieFrom(response: Response): string | null {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    // __Secure-neon-auth.session_token; an empty value means "cleared"
    if (name.endsWith("session_token") && value) return value;
  }
  return null;
}

function cookieHeader(sessionCookie: string): string {
  return `__Secure-neon-auth.session_token=${sessionCookie}`;
}

async function authRequest<T>(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown; session?: string } = {},
): Promise<AuthResponse<T>> {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) headers.cookie = cookieHeader(options.session);

  const response = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(10_000),
  });

  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { message: text };
  }
  return {
    status: response.status,
    body: body as T,
    sessionCookie: sessionCookieFrom(response),
  };
}

function failure(res: AuthResponse<unknown>, fallback: string, status?: number): AuthError {
  const body = (res.body ?? {}) as { message?: string; code?: string };
  return new AuthError(body.message || fallback, status ?? res.status, body.code);
}

function toAuthUser(u: BetterAuthUser): AuthUser {
  return { id: u.id, email: u.email, name: u.name, email_verified: u.emailVerified };
}

/** Exchange a session cookie for a fresh access JWT. */
async function mintSession(sessionCookie: string, user?: AuthUser): Promise<AuthSession> {
  const res = await authRequest<{ token?: string }>("/token", { session: sessionCookie });
  if (res.status !== 200 || !res.body?.token) {
    throw new AuthError("Invalid or expired refresh token", 401, "INVALID_REFRESH_TOKEN");
  }
  const token = res.body.token;
  const claims = await verifyJwt(token);
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: token,
    // /token can roll the session forward and re-issue the cookie
    refresh_token: res.sessionCookie ?? sessionCookie,
    expires_in: Math.max(0, (claims.exp ?? now) - now),
    expires_at: claims.exp ?? now,
    token_type: "bearer",
    user: user ?? claimsToUser(claims),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function signInWithPassword(
  email: string,
  password: string,
): Promise<AuthSession> {
  const res = await authRequest<{ user?: BetterAuthUser }>("/sign-in/email", {
    body: { email, password },
  });
  if (res.status !== 200 || !res.sessionCookie || !res.body?.user) {
    // Same message for unknown email and wrong password
    throw failure(res, "Invalid login credentials", res.status === 403 ? 403 : 401);
  }
  return mintSession(res.sessionCookie, toAuthUser(res.body.user));
}

export async function refreshSession(refreshToken: string): Promise<AuthSession> {
  return mintSession(refreshToken);
}

/** End one session (the refresh token's). Never throws. */
export async function signOutSession(refreshToken: string): Promise<void> {
  await authRequest("/sign-out", { body: {}, session: refreshToken }).catch(() => {});
}

/** The session a refresh token stands for: the part before its signature. */
export const sessionOf = (refreshToken: string): string => refreshToken.split(".")[0];

/**
 * End every session a user has, on every device, and return them. `keep` is a
 * refresh token whose session stays, if it is this user's own.
 */
export async function signOutAllSessions(
  userId: string,
  keep = "",
  db: Db = sql,
): Promise<string[]> {
  const rows = await db<{ token: string }[]>`
    DELETE FROM neon_auth.session WHERE "userId" = ${userId} AND token <> ${sessionOf(keep)}
    RETURNING token
  `;
  return rows.map((row) => row.token);
}

/** Is this the login of a closed member? An admin's own closed profile does not count. */
export async function isAccountClosed(userId: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM public.profiles p
     WHERE p.id = ${userId} AND p.status = 'closed'
       AND NOT EXISTS (SELECT 1 FROM public.admin_profiles a WHERE a.id = p.id)
  `;
  return rows.length > 0;
}

/**
 * Create an email/password user and return it, without leaving a session
 * behind. `emailVerified` marks the address confirmed, as Supabase's
 * `email_confirm: true` did for accounts created by the server.
 */
export async function createUser(input: {
  email: string;
  password: string;
  name: string;
  emailVerified?: boolean;
}): Promise<AuthUser> {
  const res = await authRequest<{ user?: BetterAuthUser; token?: string }>("/sign-up/email", {
    body: { email: input.email, password: input.password, name: input.name },
  });
  if (res.status !== 200 || !res.body?.user) {
    if (res.body && (res.body as { code?: string }).code?.startsWith("USER_ALREADY_EXISTS")) {
      throw new AuthError("A user with this email address has already been registered", 422);
    }
    throw failure(res, "Could not create user", res.status >= 500 ? 502 : 400);
  }

  const user = res.body.user;
  // Sign-up signs the new user in; the server only wanted the account.
  if (res.body.token) {
    await sql`DELETE FROM neon_auth.session WHERE token = ${res.body.token}`;
  }
  if (input.emailVerified) {
    await sql`UPDATE neon_auth."user" SET "emailVerified" = true WHERE id = ${user.id}`;
    user.emailVerified = true;
  }
  return toAuthUser(user);
}

/** Delete a user with their sessions and credentials. App rows are the caller's job. */
export async function deleteUser(userId: string): Promise<boolean> {
  const rows = await sql`DELETE FROM neon_auth."user" WHERE id = ${userId} RETURNING id`;
  return rows.length > 0;
}

/** What GET /members/me/security shows. Null when there is no such user. */
export async function getUserSecurity(userId: string): Promise<{
  email: string;
  email_verified: boolean;
  created_at: string;
  last_sign_in: string | null;
} | null> {
  const [row] = await sql<
    {
      email: string;
      email_verified: boolean;
      created_at: string;
      last_sign_in: string | null;
    }[]
  >`
    SELECT u.email,
           u."emailVerified" AS email_verified,
           u."createdAt" AS created_at,
           (SELECT max(s."createdAt") FROM neon_auth.session s WHERE s."userId" = u.id) AS last_sign_in
      FROM neon_auth."user" u
     WHERE u.id = ${userId}
  `;
  return row ?? null;
}

export async function getUserById(
  userId: string,
): Promise<(AuthUser & { created_at: string }) | null> {
  const [row] = await sql<
    { id: string; email: string; name: string; email_verified: boolean; created_at: string }[]
  >`
    SELECT id, email, name, "emailVerified" AS email_verified, "createdAt" AS created_at
      FROM neon_auth."user"
     WHERE id = ${userId}
  `;
  return row ?? null;
}

/**
 * Email a password-reset code. Silently does nothing for unknown addresses,
 * so callers can't use it to probe which emails are registered.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const res = await authRequest("/email-otp/request-password-reset", { body: { email } });
  if (res.status >= 500) throw failure(res, "Could not send reset code", 502);
}

/**
 * Set a new password with the emailed code. Also how users imported from
 * Supabase get a password at all: their old hashes could not be moved.
 */
export async function resetPassword(
  email: string,
  otp: string,
  password: string,
): Promise<void> {
  const res = await authRequest("/email-otp/reset-password", {
    body: { email, otp, password },
  });
  if (res.status !== 200) throw failure(res, "Invalid or expired reset code", 400);
}

const authUnavailable = (message: string) => new AuthError(message, 502, "auth_unavailable");

/**
 * Sign in to prove a password. Returns the session this opens, for the caller
 * to end. Only Neon Auth's own "no" (401) means the password is wrong.
 */
async function provePassword(email: string, password: string, wrong: string): Promise<string> {
  const res = await authRequest("/sign-in/email", { body: { email, password } }).catch(
    () => null,
  );
  if (res?.status === 200 && res.sessionCookie) return res.sessionCookie;
  if (res?.status === 401) throw new AuthError(wrong, 403, "wrong_password");
  throw authUnavailable("Could not check the password. Try again in a minute.");
}

/** Check a signed-in user's password. Throws AuthError 403 when it is wrong. Leaves no session behind. */
export async function checkPassword(email: string, password: string): Promise<void> {
  const session = await provePassword(email, password, "That password is not correct.");
  await signOutSession(session);
}

/** Change a signed-in user's password, checking the current one first. Every failure is an AuthError. */
export async function changePassword(
  email: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const session = await provePassword(
    email,
    currentPassword,
    "Your current password is not correct.",
  );
  try {
    if (newPassword === currentPassword) {
      throw new AuthError(
        "The new password must be different from the current one.",
        422,
        "same_password",
      );
    }
    const res = await authRequest("/change-password", {
      body: { currentPassword, newPassword, revokeOtherSessions: false },
      session,
    }).catch(() => null);
    if (res?.status === 400) {
      throw new AuthError(
        failure(res, "The new password was not accepted.").message,
        400,
        "password_not_accepted",
      );
    }
    if (res?.status !== 200) {
      throw authUnavailable(
        "We could not confirm the change. Try signing in with your new password, then with the old one.",
      );
    }
  } finally {
    await signOutSession(session);
  }
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

async function verifyJwt(token: string): Promise<JWTPayload & Record<string, unknown>> {
  const { payload } = await jwtVerify(token, JWKS, { issuer: ISSUER, audience: ISSUER });
  return payload as JWTPayload & Record<string, unknown>;
}

function claimsToUser(claims: Record<string, unknown>): AuthUser {
  return {
    id: String(claims.sub ?? claims.id),
    email: String(claims.email ?? ""),
    name: String(claims.name ?? ""),
    email_verified: claims.emailVerified === true,
  };
}

/** Verify an access token. Null when it is missing, forged, expired, or the user is banned. */
export async function verifyAccessToken(token: string): Promise<AuthUser | null> {
  try {
    const claims = await verifyJwt(token);
    if (claims.banned === true) return null;
    return claimsToUser(claims);
  } catch {
    return null;
  }
}

/**
 * Resolve an access token to a user and admin status. Shared by the REST
 * `authenticate` middleware and the WebSocket upgrade handler. Throws
 * AccountClosedError for a closed member, whose token may still have minutes
 * to run. An admin is not stopped by their own closed profile.
 */
export async function resolveUserFromToken(token: string): Promise<ResolvedUser | null> {
  const user = await verifyAccessToken(token);
  if (!user) return null;

  // Admin authorization lives in admin_profiles: a row there is what makes an
  // account an admin. A database error must not silently demote an admin,
  // so it propagates (500) instead of reading as "not an admin".
  const [row] = await sql<
    {
      is_admin: boolean;
      officer_role: string | null;
      is_super_admin: boolean | null;
      member_status: string | null;
    }[]
  >`
    SELECT a.id IS NOT NULL AS is_admin, a.officer_role, a.is_super_admin,
           p.status AS member_status
      FROM (SELECT ${user.id}::uuid AS id) u
      LEFT JOIN public.admin_profiles a ON a.id = u.id
      LEFT JOIN public.profiles p ON p.id = u.id
  `;
  if (!row.is_admin && row.member_status === "closed") throw new AccountClosedError();

  return {
    user,
    role: row.is_admin ? "admin" : "member",
    isAdmin: row.is_admin,
    userId: user.id,
    officerRole: row.officer_role as OfficerRole | null,
    isSuperAdmin: row.is_super_admin === true,
  };
}

/**
 * Create the app-side row for a new auth user: admin_profiles for admins,
 * profiles (status pending) for members. Replaces Supabase's handle_new_user
 * trigger on auth.users. `meta` carries the same fields the trigger read
 * from user_metadata.
 */
export async function provisionAccount(
  db: Db,
  user: { id: string; email: string },
  accountType: "admin" | "member",
  meta: Record<string, unknown> = {},
): Promise<void> {
  const clean = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined));
  await db`SELECT public.provision_account(${user.id}, ${user.email}, ${accountType}, ${db.json(clean as never)})`;
}
