/**
 * Dividends. The server works out the list, freezes it, and makes it add up
 * to the kobo. The secretary and the president sign it, and it is paid
 * through payouts like everything else. Nothing here trusts a list from a
 * browser.
 */

import { isUniqueViolation, sql, type Db, type Tx } from "@/lib/db";
import {
  audit,
  getSettings,
  lockKey,
  MoneyError,
  toKobo,
  toNaira,
  type Actor,
} from "@/services/money/core";
import { acct, balanceOf, credit, debit, post } from "@/services/money/ledger";
import {
  assertFunds,
  createPayout,
  memberBankAccount,
  sendPayout,
  type Payout,
} from "@/services/money/payouts";

export interface DividendRun {
  id: string;
  year: number;
  pool_kobo: number;
  base_kobo: number;
  status: "draft" | "approved" | "cancelled";
  created_by: string;
  created_at: string;
  secretary_id: string | null;
  president_id: string | null;
  approved_at: string | null;
}

interface Share {
  member_id: string;
  full_name: string;
  member_no: string | null;
  base_kobo: number;
  amount_kobo: number;
}

/**
 * Divide whole kobo by weight. Everyone gets the rounded-down amount, then the
 * kobo left over go one each to those who lost most in the rounding.
 */
export function divide<T extends { weight: number }>(
  pool: number,
  items: T[],
): (T & { part: number })[] {
  const total = items.reduce((sum, i) => sum + BigInt(i.weight), 0n);
  if (total <= 0n) return [];
  const parts = items.map((item, index) => {
    const exact = BigInt(pool) * BigInt(item.weight);
    return { item, index, part: Number(exact / total), rest: exact % total };
  });
  let left = pool - parts.reduce((sum, p) => sum + p.part, 0);
  for (const p of [...parts].sort((a, b) =>
    a.rest === b.rest ? a.index - b.index : a.rest < b.rest ? 1 : -1,
  )) {
    if (left <= 0) break;
    p.part += 1;
    left -= 1;
  }
  return parts.map((p) => ({ ...p.item, part: p.part }));
}

/** Who gets what: active members, by the shares and savings they held when the year ended. */
async function shares(
  db: Db,
  year: number,
  pool: number,
): Promise<{ base: number; list: Share[] }> {
  const end = new Date(Date.UTC(year, 11, 31, 23, 0, 0)).toISOString();
  const held = await db<
    { member_id: string; full_name: string; member_no: string | null; base: number }[]
  >`
    SELECT p.id AS member_id, p.full_name, p.member_no,
           sum(l.credit_kobo - l.debit_kobo)::bigint AS base
      FROM profiles p
      JOIN ledger_accounts a ON a.member_id = p.id AND (a.code LIKE '2000:%' OR a.code LIKE '3000:%')
      JOIN ledger_lines l ON l.account_id = a.id
      JOIN ledger_entries e ON e.id = l.entry_id AND e.happened_at < ${end}
     WHERE p.status = 'active'
     GROUP BY p.id HAVING sum(l.credit_kobo - l.debit_kobo) > 0
     ORDER BY p.member_no, p.id
  `;
  const list = divide(
    pool,
    held.map((h) => ({ ...h, weight: Number(h.base) })),
  )
    .map((h) => ({
      member_id: h.member_id,
      full_name: h.full_name,
      member_no: h.member_no,
      base_kobo: h.weight,
      amount_kobo: h.part,
    }))
    .filter((h) => h.amount_kobo > 0);
  return { base: held.reduce((sum, h) => sum + Number(h.base), 0), list };
}

async function assertYear(db: Db, year: number): Promise<void> {
  if (year >= new Date().getUTCFullYear()) {
    throw new MoneyError(422, "year_not_over", "Dividends are for a year that has ended.");
  }
  const [closed] =
    await db`SELECT 1 FROM ledger_entries WHERE event_key = ${`close-year:${year}`}`;
  if (!closed) {
    throw new MoneyError(
      409,
      "year_not_closed",
      `Close ${year} first, so its surplus is known.`,
    );
  }
}

export async function previewDividends(year: number, totalNaira: number) {
  const pool = toKobo(totalNaira);
  const surplus = await balanceOf(acct.surplus);
  const { base, list } = await shares(sql, year, pool);
  return {
    year,
    total_amount: toNaira(pool),
    available_surplus: toNaira(surplus),
    total_members: list.length,
    grand_total_contributions: toNaira(base),
    preview: list.map((s) => ({
      member_id: s.member_id,
      full_name: s.full_name,
      member_no: s.member_no,
      contribution_amount: toNaira(s.base_kobo),
      dividend_amount: toNaira(s.amount_kobo),
    })),
  };
}

async function assertEnabled(db: Db): Promise<void> {
  if (!(await getSettings(db)).dividends_enabled) {
    throw new MoneyError(
      409,
      "dividends_off",
      "Dividends are switched off in the money settings.",
    );
  }
}

async function assertSurplus(tx: Tx, pool: number): Promise<void> {
  const surplus = await balanceOf(acct.surplus, tx);
  if (pool > surplus) {
    throw new MoneyError(409, "more_than_surplus", "That is more than the surplus.", {
      available: toNaira(surplus),
    });
  }
}

/** Freeze a list. */
export async function createRun(
  year: number,
  totalNaira: number,
  by: string,
): Promise<DividendRun> {
  const pool = toKobo(totalNaira);
  if (pool <= 0) throw new MoneyError(422, "bad_amount", "Give an amount to share.");
  try {
    return await sql.begin(async (tx) => {
      await assertEnabled(tx);
      await assertYear(tx, year);
      await lockKey(tx, "surplus");
      await assertSurplus(tx, pool);
      const { base, list } = await shares(tx, year, pool);
      if (!list.length)
        throw new MoneyError(409, "nobody", "No active member held shares or savings.");

      const [run] = await tx<DividendRun[]>`
        INSERT INTO dividend_runs (year, pool_kobo, base_kobo, created_by)
        VALUES (${year}, ${pool}, ${base}, ${by}) RETURNING *
      `;
      await tx`
        INSERT INTO dividend_items ${tx(
          list.map((s) => ({
            run_id: run.id,
            member_id: s.member_id,
            base_kobo: s.base_kobo,
            amount_kobo: s.amount_kobo,
          })),
        )}
      `;
      await audit(
        tx,
        { kind: "user", id: by },
        "dividend_run_created",
        "dividend_runs",
        run.id,
        {
          year,
          amount: totalNaira,
          members: list.length,
        },
      );
      return run;
    });
  } catch (error) {
    if (isUniqueViolation(error, "dividend_runs_one_per_year")) {
      throw new MoneyError(409, "run_exists", `There is already a dividend list for ${year}.`);
    }
    throw error;
  }
}

async function lockRun(tx: Tx, id: string): Promise<DividendRun> {
  const [run] = await tx<
    DividendRun[]
  >`SELECT * FROM dividend_runs WHERE id = ${id} FOR UPDATE`;
  if (!run) throw new MoneyError(404, "run_not_found", "Dividend list not found.");
  return run;
}

/** Sign as secretary or president. The second signature makes the money owed to members. */
export async function signRun(
  id: string,
  by: { id: string; role: "secretary" | "president" },
): Promise<DividendRun> {
  return await sql.begin(async (tx) => {
    await assertEnabled(tx);
    const run = await lockRun(tx, id);
    if (run.status !== "draft") {
      throw new MoneyError(409, "wrong_status", `This list is already ${run.status}.`);
    }
    const mine = by.role === "secretary" ? run.secretary_id : run.president_id;
    const other = by.role === "secretary" ? run.president_id : run.secretary_id;
    if (mine)
      throw new MoneyError(409, "already_signed", `The ${by.role} has already signed.`);
    if (other === by.id) {
      throw new MoneyError(403, "same_person", "One person cannot sign for both offices.");
    }

    const column = by.role === "secretary" ? "secretary_id" : "president_id";
    const [signed] = await tx<DividendRun[]>`
      UPDATE dividend_runs SET ${tx({ [column]: by.id })} WHERE id = ${id} RETURNING *
    `;
    await audit(tx, { kind: "user", id: by.id }, "dividend_run_signed", "dividend_runs", id, {
      office: by.role,
    });
    if (!signed.secretary_id || !signed.president_id) return signed;

    await lockKey(tx, "surplus");
    await assertSurplus(tx, Number(run.pool_kobo));
    const items = await tx<{ id: string; member_id: string; amount_kobo: number }[]>`
      SELECT id, member_id, amount_kobo FROM dividend_items WHERE run_id = ${id} ORDER BY id
    `;
    for (const item of items) {
      const [dividend] = await tx<{ id: string }[]>`
        INSERT INTO dividends (member_id, amount, year, status)
        VALUES (${item.member_id}, ${Number(item.amount_kobo) / 100}, ${run.year}, 'pending')
        RETURNING id
      `;
      await tx`UPDATE dividend_items SET dividend_id = ${dividend.id} WHERE id = ${item.id}`;
    }
    await post(tx, {
      key: `dividend:${id}`,
      kind: "dividend_approved",
      at: new Date(),
      actor: { kind: "user", id: by.id },
      approvedBy: other ?? undefined,
      details: { run_id: id, year: run.year },
      lines: [
        debit(acct.surplus, Number(run.pool_kobo)),
        ...items.map((i) => credit(acct.dividends(i.member_id), Number(i.amount_kobo))),
      ],
    });
    const [approved] = await tx<DividendRun[]>`
      UPDATE dividend_runs SET status = 'approved', approved_at = now() WHERE id = ${id} RETURNING *
    `;
    return approved;
  });
}

export async function cancelRun(id: string, by: string): Promise<DividendRun> {
  return await sql.begin(async (tx) => {
    const run = await lockRun(tx, id);
    if (run.status !== "draft") {
      throw new MoneyError(
        409,
        "wrong_status",
        "Only a list that is not yet approved can be cancelled.",
      );
    }
    const [row] = await tx<DividendRun[]>`
      UPDATE dividend_runs SET status = 'cancelled' WHERE id = ${id} RETURNING *
    `;
    await audit(
      tx,
      { kind: "user", id: by },
      "dividend_run_cancelled",
      "dividend_runs",
      id,
      {},
    );
    return row;
  });
}

/** Stop before the server's own time limit. Press again to carry on. */
const PAY_FOR_MS = 120_000;

/**
 * Pay everyone on an approved list who has not been paid and is not being
 * paid. Safe to press twice. One member's problem does not stop the others.
 */
export async function payRun(id: string, by: string) {
  const actor: Actor = { kind: "user", id: by };
  const [run] = await sql<DividendRun[]>`SELECT * FROM dividend_runs WHERE id = ${id}`;
  if (!run) throw new MoneyError(404, "run_not_found", "Dividend list not found.");
  if (run.status !== "approved") {
    throw new MoneyError(409, "wrong_status", "Both offices must sign this list first.");
  }
  await assertEnabled(sql);
  if (
    (await getSettings()).payer_must_not_sign &&
    [run.secretary_id, run.president_id].includes(by)
  ) {
    throw new MoneyError(
      403,
      "payer_signed",
      "You signed this list, so someone else must pay it.",
    );
  }

  const unpaid = await sql<{ id: string; member_id: string; amount_kobo: number }[]>`
    SELECT i.id, i.member_id, i.amount_kobo FROM dividend_items i
     WHERE i.run_id = ${id}
       AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.dividend_item_id = i.id
                          AND p.status NOT IN ('failed', 'reversed'))
     ORDER BY i.id
  `;
  await assertFunds(unpaid.reduce((sum, i) => sum + Number(i.amount_kobo), 0));

  const started = Date.now();
  const results: { member_id: string; status: string; error?: string }[] = [];
  for (const item of unpaid) {
    if (Date.now() - started > PAY_FOR_MS) break;
    if (item.member_id === by) {
      results.push({
        member_id: item.member_id,
        status: "skipped",
        error: "You cannot pay yourself.",
      });
      continue;
    }
    try {
      const payout: Payout = await sql.begin(async (tx) =>
        createPayout(tx, {
          purpose: "dividend",
          memberId: item.member_id,
          dividendItemId: item.id,
          amountKobo: Number(item.amount_kobo),
          account: await memberBankAccount(item.member_id, tx),
          requestedBy: by,
        }),
      );
      const sent = await sendPayout(payout.id, actor);
      await sql`
        UPDATE dividends SET paystack_transfer_ref = ${sent.reference},
               status = CASE WHEN status = 'pending' OR status = 'failed' THEN ${
                 sent.status === "failed" ? "failed" : "processing"
               } ELSE status END
         WHERE id = (SELECT dividend_id FROM dividend_items WHERE id = ${item.id})
      `;
      results.push({
        member_id: item.member_id,
        status: sent.status,
        error: sent.error ?? undefined,
      });
    } catch (err) {
      results.push({
        member_id: item.member_id,
        status: "failed",
        error: err instanceof Error ? err.message : "Unknown error",
      });
    }
  }
  return { results, remaining: unpaid.length - results.length };
}
