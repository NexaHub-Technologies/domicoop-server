/**
 * Writing to the ledger. Nothing else in the server may do it.
 *
 * Every entry is one real event, has at least two sides, and both sides are
 * equal. The database checks all of that again (migration 0007).
 */

import { sql, type Db, type Tx } from "@/lib/db";
import { actorLabel, MoneyError, type Actor } from "@/services/money/core";

/** Account codes. Those with an id are made the first time they are used. */
export const acct = {
  paystack: "1000",
  bank: "1010",
  cash: "1020",
  loan: (loanId: string) => `1100:${loanId}`,
  onTheWay: "1200",
  toSortOut: "1300",
  savings: (memberId: string) => `2000:${memberId}`,
  deposit: (memberId: string) => `2010:${memberId}`,
  unmatched: "2100",
  owedBack: (memberId: string) => `2110:${memberId}`,
  dividends: (memberId: string) => `2200:${memberId}`,
  social: "2300",
  unearned: (loanId: string) => `2400:${loanId}`,
  shares: (memberId: string) => `3000:${memberId}`,
  surplus: "3100",
  opening: "3900",
  interest: "4000",
  registration: "4010",
  paystackFees: "5000",
  transferFees: "5010",
  writtenOff: "5020",
};

const OWNED: Record<string, { name: string; kind: string; of: "member" | "loan" }> = {
  "1100": { name: "Loan owed", kind: "asset", of: "loan" },
  "2000": { name: "Savings", kind: "liability", of: "member" },
  "2010": { name: "Deposit", kind: "liability", of: "member" },
  "2110": { name: "Money owed back", kind: "liability", of: "member" },
  "2200": { name: "Dividends to pay", kind: "liability", of: "member" },
  "2400": { name: "Loan interest not yet earned", kind: "liability", of: "loan" },
  "3000": { name: "Shares", kind: "equity", of: "member" },
};

export interface Line {
  account: string;
  debit?: number;
  credit?: number;
}

export const debit = (account: string, kobo: number): Line => ({ account, debit: kobo });
export const credit = (account: string, kobo: number): Line => ({ account, credit: kobo });

export interface Entry {
  /** Names the real event. Posting the same event twice is harmless. */
  key: string;
  kind: string;
  at: string | Date;
  actor: Actor;
  lines: Line[];
  note?: string;
  details?: Record<string, unknown>;
  reverses?: string;
  approvedBy?: string;
}

/** Nigeria is UTC+1 all year. */
const nigerianYear = (at: Date) => new Date(at.getTime() + 3_600_000).getUTCFullYear();

async function ensureAccounts(db: Db, codes: string[]): Promise<void> {
  for (const code of new Set(codes)) {
    const [prefix, id] = code.split(":");
    const owned = id ? OWNED[prefix] : undefined;
    if (!owned) continue;
    if (owned.of === "member") {
      await db`
        INSERT INTO ledger_accounts (code, name, kind, member_id)
        VALUES (${code}, ${owned.name}, ${owned.kind}, ${id})
        ON CONFLICT (code) DO NOTHING
      `;
    } else {
      await db`
        INSERT INTO ledger_accounts (code, name, kind, loan_id, member_id)
        SELECT ${code}, ${owned.name}, ${owned.kind}, l.id, l.member_id FROM loans l WHERE l.id = ${id}
        ON CONFLICT (code) DO NOTHING
      `;
    }
  }
}

/**
 * Record one event. Call it in the same transaction as the change it records,
 * so that either both happen or neither does. Returns the entry id.
 */
export async function post(tx: Tx, entry: Entry): Promise<string> {
  const lines = entry.lines.filter((l) => (l.debit ?? 0) !== 0 || (l.credit ?? 0) !== 0);
  await ensureAccounts(
    tx,
    lines.map((l) => l.account),
  );

  // A closed year never changes. What arrives late is recorded today.
  const at = new Date(entry.at);
  const [closed] = await tx`
    SELECT 1 FROM ledger_entries WHERE event_key = ${`close-year:${nigerianYear(at)}`}
  `;
  const happenedAt = closed && entry.kind !== "close_year" ? new Date() : at;

  const [row] = await tx<{ id: string }[]>`
    SELECT ledger_post(
      ${entry.key}, ${entry.kind}, ${happenedAt.toISOString()}::timestamptz, ${actorLabel(entry.actor)},
      ${tx.json(lines as never)}, ${entry.note ?? null}, ${tx.json((entry.details ?? {}) as never)},
      ${entry.reverses ?? null}, ${entry.approvedBy ?? null}
    ) AS id
  `;
  return row.id;
}

export async function findEntry(db: Db, key: string): Promise<{ id: string } | null> {
  const [row] = await db<
    { id: string }[]
  >`SELECT id FROM ledger_entries WHERE event_key = ${key}`;
  return row ?? null;
}

/** The lines of an entry, with account codes. */
export async function linesOf(db: Db, key: string): Promise<Required<Line>[]> {
  return await db<Required<Line>[]>`
    SELECT a.code AS account, l.debit_kobo AS debit, l.credit_kobo AS credit
      FROM ledger_lines l
      JOIN ledger_entries e ON e.id = l.entry_id
      JOIN ledger_accounts a ON a.id = l.account_id
     WHERE e.event_key = ${key}
     ORDER BY l.id
  `;
}

/** The same lines the other way round. */
export const flip = (lines: Line[]): Line[] =>
  lines.map((l) => ({ account: l.account, debit: l.credit ?? 0, credit: l.debit ?? 0 }));

/** Balance of one account in kobo. 0 when it has never been used. */
export async function balanceOf(code: string, db: Db = sql): Promise<number> {
  const [row] = await db<{ balance_kobo: number }[]>`
    SELECT balance_kobo FROM ledger_balances WHERE code = ${code}
  `;
  return row ? Number(row.balance_kobo) : 0;
}

/** A member's money, from the ledger, in kobo. */
export async function memberBalances(
  memberId: string,
  db: Db = sql,
): Promise<{
  shares: number;
  savings: number;
  deposit: number;
  owed_back: number;
  dividends: number;
}> {
  const rows = await db<{ code: string; balance_kobo: number }[]>`
    SELECT code, balance_kobo FROM ledger_balances WHERE member_id = ${memberId} AND loan_id IS NULL
  `;
  const of = (prefix: string) =>
    Number(rows.find((r) => r.code.startsWith(`${prefix}:`))?.balance_kobo ?? 0);
  return {
    shares: of("3000"),
    savings: of("2000"),
    deposit: of("2010"),
    owed_back: of("2110"),
    dividends: of("2200"),
  };
}

/** Refuse if an account would go below zero. Hold a lock on its owner first. */
export async function requireBalance(
  db: Db,
  code: string,
  kobo: number,
  what: string,
): Promise<void> {
  const balance = await balanceOf(code, db);
  if (balance < kobo) {
    throw new MoneyError(409, "not_enough", `There is not enough in ${what}.`, {
      available: balance / 100,
    });
  }
}
