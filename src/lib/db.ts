/**
 * Postgres client for the Neon database (postgres.js).
 *
 * The server is the only thing that talks to the database, connected as the
 * owner role. Authorization is enforced in route handlers, not by RLS.
 *
 * Values come back in the same shapes the Supabase client (PostgREST) used to
 * return, so API responses don't change:
 *   - numeric / bigint → number (postgres.js default: string)
 *   - timestamptz      → "2026-12-01T15:55:58.499+00:00" (default: Date)
 *   - timestamp        → "2026-12-01T15:55:58.499"
 *   - date             → "2026-12-01"
 *   - json / jsonb     → parsed value (default)
 *
 * Use DATABASE_URL (Neon's pooled endpoint, PgBouncer in transaction mode)
 * for application traffic. Prepared statements stay on: Neon's PgBouncer
 * tracks protocol-level prepared statements across server connections, and
 * without them postgres.js v4 spends an extra round trip describing every
 * query that has parameters. Set DATABASE_PREPARE=false for a pooler that
 * can't do that. LISTEN needs a direct connection: see
 * src/realtime/socketHub.ts, which uses DATABASE_URL_UNPOOLED.
 */

import postgres from "postgres";
import type { Database } from "@/types/database";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Missing DATABASE_URL");

/** Postgres text timestamp → the ISO form PostgREST emitted. */
function isoTimestamp(text: string): string {
  // "2026-12-01 15:55:58.499+00" → "2026-12-01T15:55:58.499+00:00"
  const iso = text.replace(" ", "T");
  return /[+-]\d\d$/.test(iso) ? `${iso}:00` : iso;
}

const passthrough = (x: string) => x;

export const typeParsers = {
  numeric: { to: 1700, from: [1700], serialize: String, parse: Number },
  bigint: { to: 20, from: [20], serialize: String, parse: Number },
  timestamptz: { to: 1184, from: [1184], serialize: (x: unknown) => x, parse: isoTimestamp },
  timestamp: { to: 1114, from: [1114], serialize: (x: unknown) => x, parse: isoTimestamp },
  date: { to: 1082, from: [1082], serialize: (x: unknown) => x, parse: passthrough },
};

export function connect(connectionString: string, options: postgres.Options<{}> = {}) {
  return postgres(connectionString, {
    prepare: process.env.DATABASE_PREPARE !== "false",
    max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    idle_timeout: 20,
    connect_timeout: 10,
    connection: { TimeZone: "UTC", application_name: "domicoop-server" },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    types: typeParsers as any,
    onnotice: () => {},
    ...options,
  });
}

export const sql = connect(url);
export type Sql = typeof sql;
/** A transaction handle from sql.begin(); accepts the same tagged-template calls. */
export type Tx = postgres.TransactionSql<{}>;
/** Either the pool or a transaction, for helpers that work in both. */
export type Db = Sql | Tx;

/**
 * Drop keys whose value is `undefined`. Supabase's client serialized rows as
 * JSON, which silently omitted undefined fields, so `update({ a: undefined })`
 * left `a` alone. postgres.js would write NULL instead, so every dynamic
 * insert/update goes through this to keep the old behaviour.
 */
export function defined<T extends Record<string, unknown>>(row: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/**
 * The SET clause for a partial update, keyword included: the fields that are
 * defined, then `updated_at = now()`. Works when no field is defined (only
 * the timestamp changes), which is what PostgREST did for an empty patch plus
 * updated_at. The keyword has to be inside this fragment: postgres.js only
 * renders a row helper as `"col" = $1` pairs when SET precedes it in the
 * same template.
 */
export function setWithTimestamp(db: Db, fields: Record<string, unknown>) {
  const row = defined(fields);
  return Object.keys(row).length
    ? db`SET ${db(row as Record<string, postgres.ParameterOrJSON<never>>)}, updated_at = now()`
    : db`SET updated_at = now()`;
}

/** Postgres error code, if `error` came from the database (e.g. "23505"). */
export function pgCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/** Name of the constraint a database error violated, if any. */
export function pgConstraint(error: unknown): string | undefined {
  return (error as { constraint_name?: string } | null)?.constraint_name;
}

/** True for a unique violation, optionally of one named constraint or index. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  return pgCode(error) === UNIQUE_VIOLATION && (!constraint || pgConstraint(error) === constraint);
}

export const UNIQUE_VIOLATION = "23505";
export const FOREIGN_KEY_VIOLATION = "23503";

/** Row type of a public table, as generated in src/types/database.ts. */
export type Row<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Row"];
