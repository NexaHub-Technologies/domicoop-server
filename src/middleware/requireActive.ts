import Elysia from "elysia";
import { ACCOUNT_CLOSED } from "../lib/auth";
import { sql } from "../lib/db";

/**
 * Middleware to require active account status
 * Blocks access to financial operations for pending/suspended/closed users
 * Must be used AFTER authenticate middleware
 */
export const requireActive = new Elysia({ name: "requireActive" }).derive(
  { as: "scoped" },
  async ({ userId, role, set }: any) => {
    // Admins have no member profile row and no "active" gate — let them pass.
    if (role === "admin") {
      return { profile: null };
    }

    const [profile] = await sql<{ status: string; role: string }[]>`
      SELECT status, role FROM profiles WHERE id = ${userId}
    `;

    if (!profile) {
      set.status = 404;
      throw new Error("Profile not found");
    }

    // Check account status
    if (profile.status === "pending") {
      set.status = 403;
      throw new Error(
        "Account pending approval. Please wait for admin verification before performing this action.",
      );
    }

    if (profile.status === "suspended") {
      set.status = 403;
      throw new Error("Account suspended. Please contact support for assistance.");
    }

    if (profile.status === "closed") {
      set.status = 403;
      throw new Error(ACCOUNT_CLOSED.error);
    }

    // Only active users can proceed
    return { profile };
  },
);
