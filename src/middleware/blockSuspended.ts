import Elysia from "elysia";
import { ACCOUNT_CLOSED } from "../lib/auth";
import { sql } from "../lib/db";

/**
 * Blocks suspended and closed members only — unlike requireActive, pending members
 * are allowed through. Must be used AFTER authenticate middleware.
 */
export const blockSuspended = new Elysia({ name: "blockSuspended" }).derive(
  { as: "scoped" },
  async ({ userId, role, set }: any) => {
    if (role === "admin") {
      return {};
    }

    const [profile] = await sql<{ status: string }[]>`
      SELECT status FROM profiles WHERE id = ${userId}
    `;

    if (!profile) {
      set.status = 404;
      throw new Error("Profile not found");
    }

    if (profile.status === "suspended") {
      set.status = 403;
      throw new Error("Account suspended. Please contact support for assistance.");
    }

    if (profile.status === "closed") {
      set.status = 403;
      throw new Error(ACCOUNT_CLOSED.error);
    }

    return {};
  },
);
