/**
 * The nightly money check. First it finishes anything left half-done, then it
 * compares our records with Paystack's and with each other.
 *
 * Anything wrong opens a case and tells the admins. If money may have left
 * without us, or the ledger itself is wrong, payouts stop until a person has
 * looked.
 */

import { sql } from "@/lib/db";
import { paystack, type PaystackTransferState } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";
import {
  getSettings,
  openCase,
  showNaira,
  stopPayouts,
  type Actor,
} from "@/services/money/core";
import { acct, balanceOf, credit, debit, post } from "@/services/money/ledger";
import { retryEvents } from "@/services/money/events";
import { checkPayout } from "@/services/money/payouts";
import { settleCharge, toCharge, type Charge } from "@/services/money/settle";

const JOB: Actor = { kind: "job" };
const DAYS = 7;
const MAX_PAGES = 50;

export interface Check {
  name: string;
  ok: boolean;
  /** One plain sentence. */
  result: string;
  problems?: unknown[];
  /** A failure here stops payouts. */
  stops_payouts?: boolean;
  skipped?: boolean;
}

export interface Run {
  id: string;
  started_at: string;
  ended_at: string | null;
  ok: boolean | null;
  checks: Check[];
  error: string | null;
}

async function everyPage<T>(
  load: (page: number) => Promise<{ data: T[]; meta?: { pageCount?: number } }>,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, meta } = await load(page);
    all.push(...data);
    if (data.length < 100 || page >= (meta?.pageCount ?? MAX_PAGES)) return all;
  }
  throw new Error("Too many pages from Paystack to check in one go");
}

const passed = (name: string, result: string): Check => ({ name, ok: true, result });
const skipped = (name: string, result: string): Check => ({
  name,
  ok: true,
  result,
  skipped: true,
});

function report(
  name: string,
  problems: unknown[],
  good: string,
  bad: (n: number) => string,
  stops = false,
): Check {
  if (!problems.length) return passed(name, good);
  return {
    name,
    ok: false,
    result: bad(problems.length),
    problems: problems.slice(0, 20),
    ...(stops && { stops_payouts: true }),
  };
}

/** A check that cannot run is a failed check, never a silent pass. */
async function guard(name: string, run: () => Promise<Check>): Promise<Check> {
  try {
    return await run();
  } catch (err) {
    return {
      name,
      ok: false,
      result: `Could not be checked: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---- The checks ------------------------------------------------------------------

/** Every payment at Paystack is in the ledger once, with the same amount and fee. */
async function paymentsCheck(from: Date, to: Date): Promise<Check> {
  const charges = (
    await everyPage((page) => paystack.listSuccessfulTransactions(from, to, page))
  ).map(toCharge);
  const naira = charges.filter((c: Charge) => c.currency === "NGN");

  // Anything new is settled here, through the same code as a webhook.
  const known = new Set(
    (
      await sql<{ event_key: string }[]>`
        SELECT event_key FROM ledger_entries
         WHERE event_key = ANY(${naira.map((c) => `charge:${c.reference}`)}::text[])
      `
    ).map((r) => r.event_key),
  );
  const old = new Set(
    (
      await sql<{ paystack_ref: string }[]>`
        SELECT paystack_ref FROM transactions
         WHERE paystack_ref = ANY(${naira.map((c) => c.reference)}::text[])
      `
    ).map((r) => r.paystack_ref),
  );
  const missing = charges.filter(
    (c) => !known.has(`charge:${c.reference}`) && !old.has(c.reference),
  );
  for (const charge of missing) await settleCharge(charge, JOB);

  const rows = await sql<{ event_key: string; net: number; fee: number }[]>`
    SELECT e.event_key,
           coalesce(sum(l.debit_kobo) FILTER (WHERE a.code = ${acct.paystack}), 0)::bigint AS net,
           coalesce(sum(l.debit_kobo) FILTER (WHERE a.code = ${acct.paystackFees}), 0)::bigint AS fee
      FROM ledger_entries e
      JOIN ledger_lines l ON l.entry_id = e.id
      JOIN ledger_accounts a ON a.id = l.account_id
     WHERE e.event_key = ANY(${naira.map((c) => `charge:${c.reference}`)}::text[])
     GROUP BY e.event_key
  `;
  const byKey = new Map(rows.map((r) => [r.event_key, r]));
  const problems = naira.flatMap((c) => {
    const row = byKey.get(`charge:${c.reference}`);
    if (!row)
      return old.has(c.reference)
        ? []
        : [{ reference: c.reference, problem: "not in the ledger" }];
    return Number(row.net) + Number(row.fee) === c.amount && Number(row.fee) === c.fees
      ? []
      : [
          {
            reference: c.reference,
            problem: "amount or fee differs",
            paystack: c.amount,
            fee: c.fees,
          },
        ];
  });
  return report(
    "paystack_payments",
    problems,
    `${naira.length} payments in ${DAYS} days, all recorded${missing.length ? ` (${missing.length} were missing and are recorded now)` : ""}.`,
    (n) => `${n} Paystack payments do not match our records.`,
  );
}

/** Every transfer at Paystack is one of our payouts, with the same amount and result. */
async function transfersCheck(from: Date, to: Date): Promise<Check> {
  const transfers = await everyPage<PaystackTransferState>((page) =>
    paystack.listTransfers(from, to, page),
  );
  const rows = await sql<{ reference: string; amount_kobo: number; status: string }[]>`
    SELECT reference, amount_kobo, status FROM payouts
     WHERE reference = ANY(${transfers.map((t) => t.reference)}::text[])
  `;
  const ours = new Map(rows.map((r) => [r.reference, r]));
  const old = new Set(
    (
      await sql<{ ref: string }[]>`
        SELECT paystack_transfer_ref AS ref FROM loans
         WHERE paystack_transfer_ref = ANY(${transfers.map((t) => t.reference)}::text[])
      `
    ).map((r) => r.ref),
  );
  const problems = transfers.flatMap((t) => {
    const mine = ours.get(t.reference);
    const base = { reference: t.reference, amount: t.amount, paystack: t.status };
    if (!mine) {
      return old.has(t.reference)
        ? []
        : [{ ...base, problem: "we did not make this transfer" }];
    }
    if (Number(mine.amount_kobo) !== t.amount) {
      return [{ ...base, problem: "amount differs", ours: Number(mine.amount_kobo) }];
    }
    if ((t.status === "success") !== (mine.status === "done")) {
      return [{ ...base, problem: "result differs", ours: mine.status }];
    }
    return [];
  });
  return report(
    "paystack_transfers",
    problems,
    `${transfers.length} transfers in ${DAYS} days, all ours.`,
    (n) => `${n} Paystack transfers do not match our payouts. Payouts are stopped.`,
    true,
  );
}

/** Money Paystack has moved to the cooperative's bank. */
async function recordSettlements(from: Date, to: Date): Promise<void> {
  const settlements = await everyPage((page) => paystack.listSettlements(from, to, page));
  for (const s of settlements) {
    if (s.currency !== "NGN" || s.status !== "success" || s.total_amount <= 0) continue;
    await sql.begin((tx) =>
      post(tx, {
        key: `settlement:${s.id}`,
        kind: "settlement",
        at: s.settlement_date,
        actor: JOB,
        lines: [debit(acct.bank, s.total_amount), credit(acct.paystack, s.total_amount)],
      }),
    );
  }
}

async function balanceCheck(from: Date, to: Date): Promise<Check> {
  const name = "paystack_balance";
  if (!(await getSettings()).manual_settlement) {
    return skipped(
      name,
      "Not compared: Paystack pays our bank by itself, so its balance is not all our money. Turn on 'manual settlement' when that changes.",
    );
  }
  await recordSettlements(from, to);
  const [actual, ledger, moving] = [
    await paystack.balance(),
    await balanceOf(acct.paystack),
    await balanceOf(acct.onTheWay),
  ];
  // A payout waiting for its code has left our ledger but not yet Paystack.
  const ok = actual >= ledger && actual <= ledger + moving;
  return report(
    name,
    ok ? [] : [{ paystack: actual, ledger, on_the_way: moving }],
    `Paystack and the ledger agree: ${showNaira(actual)}.`,
    () =>
      `Paystack says ${showNaira(actual)}, the ledger says ${showNaira(ledger)}. Payouts are stopped.`,
    true,
  );
}

async function debitsCheck(): Promise<Check> {
  const rows = await sql<{ entry_id: string; d: number; c: number }[]>`
    SELECT entry_id, sum(debit_kobo)::bigint AS d, sum(credit_kobo)::bigint AS c
      FROM ledger_lines GROUP BY entry_id HAVING sum(debit_kobo) <> sum(credit_kobo)
  `;
  return report(
    "ledger_balanced",
    rows,
    "Every ledger entry has two equal sides.",
    (n) => `${n} ledger entries are not equal on both sides. Payouts are stopped.`,
    true,
  );
}

async function loansCheck(): Promise<Check> {
  const rows = await sql`
    SELECT l.id AS loan_id, round(l.balance * 100)::bigint AS loan_kobo, b.balance_kobo AS ledger_kobo
      FROM loans l JOIN ledger_balances b ON b.code = '1100:' || l.id
     WHERE (l.status IN ('disbursed', 'repaying', 'closed') AND round(l.balance * 100) <> b.balance_kobo)
        OR (l.status IN ('approved', 'disbursement_failed') AND b.balance_kobo <> 0)
  `;
  return report(
    "loan_balances",
    rows,
    "Every loan balance matches the ledger.",
    (n) => `${n} loan balances do not match the ledger.`,
  );
}

async function contributionsCheck(): Promise<Check> {
  const rows = await sql`
    WITH start AS (SELECT min(created_at) AS at FROM ledger_entries),
    mine AS (
      SELECT c.id, c.member_id, c.payment_status,
             round(c.amount * 100)::bigint AS kobo, e.id AS entry_id,
             coalesce((SELECT sum(l.credit_kobo)::bigint FROM ledger_lines l
                        JOIN ledger_accounts a ON a.id = l.account_id
                       WHERE l.entry_id = e.id AND (a.code = '2300' OR a.member_id = c.member_id)), 0) AS ledger_kobo,
             EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses = e.id) AS reversed
        FROM contributions c
        LEFT JOIN ledger_entries e ON e.kind = 'contribution' AND e.details->>'contribution_id' = c.id::text
       WHERE c.payment_status IN ('success', 'reversed') AND c.created_at >= (SELECT at FROM start)
    )
    SELECT id AS contribution_id, member_id, kobo, ledger_kobo FROM mine
     WHERE entry_id IS NULL OR kobo <> ledger_kobo OR reversed <> (payment_status = 'reversed')
  `;
  return report(
    "contributions",
    rows,
    "Every contribution matches the ledger.",
    (n) => `${n} contributions do not match the ledger.`,
  );
}

async function unmatchedCheck(): Promise<Check> {
  const [row] = await sql<{ expected: number }[]>`
    SELECT (
      coalesce((SELECT sum(amount_kobo) FROM payment_cases
                 WHERE kind = 'unmatched_payment' AND status = 'open' AND details->>'currency' = 'NGN'), 0)
      + coalesce((SELECT sum(amount_kobo) FROM payment_intents
                   WHERE purpose = 'registration' AND status = 'paid'), 0)
    )::bigint AS expected
  `;
  const held = await balanceOf(acct.unmatched);
  return report(
    "unmatched_money",
    Number(row.expected) === held ? [] : [{ cases: Number(row.expected), ledger: held }],
    `Unmatched money agrees: ${showNaira(held)}.`,
    () =>
      `Open cases say ${showNaira(Number(row.expected))} is unmatched, the ledger says ${showNaira(held)}.`,
  );
}

async function waitingCheck(): Promise<Check> {
  const rows = await sql`
    SELECT 'unmatched payment older than 2 days' AS problem, reference FROM payment_cases
     WHERE kind = 'unmatched_payment' AND status = 'open' AND opened_at < now() - interval '2 days'
    UNION ALL
    SELECT 'payout not confirmed for over 1 hour', reference FROM payouts
     WHERE status IN ('sending', 'unknown') AND created_at < now() - interval '1 hour'
    UNION ALL
    SELECT 'registration fee paid but no account made for 2 days', reference FROM payment_intents
     WHERE purpose = 'registration' AND status = 'paid' AND paid_at < now() - interval '2 days'
    UNION ALL
    SELECT 'message from Paystack could not be processed', id::text FROM payment_events
     WHERE processed_at IS NULL AND received_at < now() - interval '10 minutes'
  `;
  return report(
    "waiting_too_long",
    rows,
    "Nothing has been waiting too long.",
    (n) => `${n} things have been waiting too long for a person.`,
  );
}

async function negativeCheck(): Promise<Check> {
  const rows = await sql`
    SELECT code, balance_kobo FROM ledger_balances
     WHERE balance_kobo < 0 AND (member_id IS NOT NULL OR code IN ('1010', '1020', '1200', '2100'))
  `;
  return report(
    "below_zero",
    rows,
    "No balance is below zero.",
    (n) => `${n} balances are below zero.`,
  );
}

// ---- Putting it together -------------------------------------------------------------

/** Instalments past their date that are not fully paid. */
async function markLate(): Promise<number> {
  const rows = await sql`
    UPDATE loan_installments i SET status = 'late'
      FROM loans l
     WHERE l.id = i.loan_id AND l.status IN ('disbursed', 'repaying')
       AND i.status = 'pending' AND i.due_on < current_date
    RETURNING i.id
  `;
  return rows.length;
}

export async function runDailyCheck(): Promise<Run> {
  const [{ id }] = await sql<
    { id: string }[]
  >`INSERT INTO reconciliation_runs DEFAULT VALUES RETURNING id`;
  const to = new Date();
  const from = new Date(to.getTime() - DAYS * 86_400_000);

  // Finish what was left half-done before comparing anything.
  await retryEvents().catch((err) => console.error("[DailyCheck] events:", err));
  const moving = await sql<{ id: string }[]>`
    SELECT id FROM payouts WHERE status IN ('created', 'sending', 'otp', 'sent', 'unknown')
  `;
  for (const p of moving) {
    await checkPayout(p.id, JOB).catch((err) =>
      console.error(`[DailyCheck] payout ${p.id}:`, err.message),
    );
  }
  const late = await markLate().catch(() => 0);

  const checks: Check[] = [
    await guard("paystack_payments", () => paymentsCheck(from, to)),
    await guard("paystack_transfers", () => transfersCheck(from, to)),
    await guard("paystack_balance", () => balanceCheck(from, to)),
    await guard("ledger_balanced", debitsCheck),
    await guard("loan_balances", loansCheck),
    await guard("contributions", contributionsCheck),
    await guard("unmatched_money", unmatchedCheck),
    await guard("waiting_too_long", waitingCheck),
    await guard("below_zero", negativeCheck),
    passed("late_instalments", `${late} instalments newly marked late.`),
  ];

  const bad = checks.filter((c) => !c.ok);
  const stop = bad.find((c) => c.stops_payouts);
  if (stop) await stopPayouts(`Daily check: ${stop.result}`);

  const day = to.toISOString().slice(0, 10);
  for (const check of bad) {
    await openCase(sql, {
      key: `daily:${check.name}:${day}`,
      kind: "daily_check",
      reason: check.result,
      details: { check: check.name, problems: check.problems ?? [] },
    });
  }
  const [run] = await sql<Run[]>`
    UPDATE reconciliation_runs
       SET ended_at = now(), ok = ${bad.length === 0}, checks = ${sql.json(checks as never)}
     WHERE id = ${id}
    RETURNING *
  `;
  if (bad.length) {
    await NotificationService.getInstance()
      .notify({
        userIds: [],
        type: "security",
        title: "Daily money check found a problem",
        body: bad.map((c) => c.result).join(" "),
        data: { event: "daily_check_failed", run_id: id },
        notifyAdmins: true,
        pushAdmins: true,
      })
      .catch((err) => console.error("[DailyCheck] Could not notify admins:", err));
  }
  return run;
}
