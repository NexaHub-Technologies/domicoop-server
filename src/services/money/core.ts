import { sql, type Db, type Tx } from "@/lib/db";

/** A money action that was refused. Carries the HTTP status and a short reason code. */
export class MoneyError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "MoneyError";
  }
}

// ---- Amounts ---------------------------------------------------------------

/** Naira (what people type) to whole kobo (what we store). Refuses fractions of a kobo. */
export function toKobo(naira: number): number {
  const kobo = Math.round(naira * 100);
  if (!Number.isSafeInteger(kobo) || Math.abs(naira * 100 - kobo) > 1e-4) {
    throw new MoneyError(422, "bad_amount", "The amount must be in naira and whole kobo.");
  }
  return kobo;
}

/**
 * The same, for amounts people choose: whole naira only. The app's checkout
 * multiplies naira by 100 itself and can get odd kobo slightly wrong.
 */
export function wholeNairaToKobo(naira: number): number {
  const kobo = toKobo(naira);
  if (kobo % 100 !== 0) {
    throw new MoneyError(422, "whole_naira", "Use a whole number of naira, with no kobo.");
  }
  return kobo;
}

export const toNaira = (kobo: number): number => kobo / 100;

/** For messages people read: ₦20,000 or ₦47,727.27 */
export function showNaira(kobo: number): string {
  const whole = kobo % 100 === 0;
  return `₦${(kobo / 100).toLocaleString("en-NG", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

// ---- References ------------------------------------------------------------

/** The only shape of reference we accept or send. Nothing here can change a web address. */
export const REFERENCE = /^[A-Za-z0-9_.=-]{8,64}$/;

/** A new reference nobody can guess. Lowercase, so it is also valid for transfers. */
export function newReference(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replaceAll("-", "")}`;
}

// ---- Settings --------------------------------------------------------------

export interface MoneySettings {
  loan_interest_rate: number;
  loan_min_amount: number;
  loan_max_amount: number;
  loan_savings_multiple: number | null;
  loan_min_months: number;
  split_basis: "month" | "payment";
  allow_pending_contributions: boolean;
  payer_must_not_sign: boolean;
  bank_wait_hours: number;
  office_wait_hours: number;
  payouts_enabled: boolean;
  payouts_stopped_reason: string | null;
  dividends_enabled: boolean;
  manual_settlement: boolean;
  ledger_reads: boolean;
  updated_by: string | null;
  updated_at: string;
}

export async function getSettings(db: Db = sql): Promise<MoneySettings> {
  const [row] = await db<MoneySettings[]>`SELECT * FROM money_settings`;
  return row;
}

/** Why payouts are off, or null when they are on. The env switch always wins. */
export async function payoutsStopped(db: Db = sql): Promise<string | null> {
  if (process.env.PAYOUTS_ENABLED === "false")
    return "Payouts are switched off on the server.";
  const settings = await getSettings(db);
  if (settings.payouts_enabled) return null;
  return settings.payouts_stopped_reason ?? "Payouts are switched off.";
}

/** Every payout stops until a person clears it. Used when the daily check finds money missing. */
export async function stopPayouts(reason: string, db: Db = sql): Promise<void> {
  await db`
    UPDATE money_settings
       SET payouts_enabled = false, payouts_stopped_reason = ${reason}, updated_by = NULL, updated_at = now()
     WHERE payouts_enabled
  `;
}

// ---- Who did it ------------------------------------------------------------

/** A person (their id), Paystack, or the nightly job. */
export type Actor =
  { kind: "user"; id: string } | { kind: "webhook" } | { kind: "job" } | { kind: "system" };

export const actorLabel = (actor: Actor): string =>
  actor.kind === "user" ? actor.id : actor.kind;

/**
 * Write to the audit log as part of the action itself. If this fails, the
 * action fails too: a money action that is not logged does not happen.
 */
export async function audit(
  tx: Db,
  actor: Actor,
  action: string,
  entity: string,
  entityId: string | null,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await tx`
    INSERT INTO audit_log (actor_id, actor_kind, action, entity, entity_id, metadata)
    VALUES (${actor.kind === "user" ? actor.id : null}, ${actor.kind}, ${action}, ${entity},
            ${entityId}, ${tx.json(metadata as never)})
  `;
}

// ---- Cases: things a person has to look at ---------------------------------

export type CaseKind =
  "unmatched_payment" | "owed_back" | "dispute" | "refund" | "payout_problem" | "daily_check";

/** Open a case. The same key never opens twice. True when it is new. */
export async function openCase(
  db: Db,
  input: {
    key: string;
    kind: CaseKind;
    reason: string;
    reference?: string | null;
    memberId?: string | null;
    loanId?: string | null;
    amountKobo?: number | null;
    details?: Record<string, unknown>;
  },
): Promise<boolean> {
  const rows = await db`
    INSERT INTO payment_cases (case_key, kind, reason, reference, member_id, loan_id, amount_kobo, details)
    VALUES (${input.key}, ${input.kind}, ${input.reason}, ${input.reference ?? null},
            ${input.memberId ?? null}, ${input.loanId ?? null}, ${input.amountKobo ?? null},
            ${db.json((input.details ?? {}) as never)})
    ON CONFLICT (case_key) DO NOTHING
    RETURNING id
  `;
  return rows.length > 0;
}

/** Close a case by its key, if it is open. */
export async function closeCase(
  db: Db,
  key: string,
  by: string,
  resolution: string,
): Promise<void> {
  await db`
    UPDATE payment_cases SET status = 'closed', closed_at = now(), closed_by = ${by}, resolution = ${resolution}
     WHERE case_key = ${key} AND status = 'open'
  `;
}

/** One at a time for this key, until the transaction ends. */
export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
