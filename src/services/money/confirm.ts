/**
 * "Enter your password again" before an action that moves money or power.
 *
 * POST /auth/confirm-password checks the password and returns a pass. The
 * client sends it in the x-money-confirm header for the next five minutes.
 */

import crypto from "crypto";
import { checkPassword } from "@/lib/auth";
import { sql } from "@/lib/db";

const MINUTES = 5;
export const CONFIRM_HEADER = "x-money-confirm";

const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

export async function issueConfirmation(user: {
  id: string;
  email: string;
  password: string;
}): Promise<{ confirm_token: string; expires_at: string }> {
  await checkPassword(user.email, user.password);
  const token = crypto.randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + MINUTES * 60_000).toISOString();
  await sql`DELETE FROM money_confirmations WHERE expires_at < now()`;
  await sql`
    INSERT INTO money_confirmations (token_hash, user_id, expires_at)
    VALUES (${hash(token)}, ${user.id}, ${expires})
  `;
  return { confirm_token: token, expires_at: expires };
}

export async function isConfirmed(
  userId: string,
  token: string | undefined | null,
): Promise<boolean> {
  if (!token) return false;
  const rows = await sql`
    SELECT 1 FROM money_confirmations
     WHERE token_hash = ${hash(token)} AND user_id = ${userId} AND expires_at > now()
  `;
  return rows.length > 0;
}

export const CONFIRM_REQUIRED = {
  error: "Enter your password again to continue.",
  reason: "confirm_password",
};

/** beforeHandle hook: the caller must have entered their password in the last few minutes. */
export async function requireConfirm({ set, headers, ...ctx }: any): Promise<unknown> {
  if (await isConfirmed(ctx.userId, headers[CONFIRM_HEADER])) return undefined;
  // 403, not 401: the session is fine, and clients sign people out on 401.
  set.status = 403;
  return CONFIRM_REQUIRED;
}

/** beforeHandle hook: super admins only. */
export function requireSuperAdmin({ set, ...ctx }: any): unknown {
  if (ctx.isSuperAdmin) return undefined;
  set.status = 403;
  return { error: "Only a super admin can do this.", reason: "super_admin_only" };
}
