/**
 * Money actions that take two people: one asks, a different one approves.
 *
 * Everything is checked when it is asked for and again when it is approved,
 * because things can change in between. Approving carries the action out in
 * the same transaction, so a request can never be approved but not done.
 */

import { sql, type Row, type Tx } from "@/lib/db";
import { paystack, PaystackError } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";
import {
  audit,
  closeCase,
  getSettings,
  MoneyError,
  openCase,
  showNaira,
  toKobo,
  toNaira,
  type Actor,
} from "@/services/money/core";
import {
  assertContribution,
  creditContribution,
  creditRegistration,
  creditRepayment,
  ensureLoanInLedger,
  undoOnSchedule,
  type Received,
} from "@/services/money/credit";
import { assertMonth } from "@/services/money/intents";
import {
  acct,
  balanceOf,
  credit,
  debit,
  flip,
  linesOf,
  post,
  requireBalance,
  type Line,
} from "@/services/money/ledger";
import {
  assertFunds,
  createPayout,
  memberBankAccount,
  sendPayout,
} from "@/services/money/payouts";
import { announceLoanClosed } from "@/services/money/settle";
import { refundFailed, startRefund, syncCase } from "@/services/money/unmatched";

export const REQUEST_KINDS = [
  "manual_payment",
  "place_payment",
  "refund",
  "refund_payer",
  "withdrawal",
  "bank_override",
  "fee_waiver",
  "reverse_payment",
  "write_off",
  "correction",
  "close_year",
] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

export interface RequestInput {
  member_id?: string;
  loan_id?: string;
  /** Naira. */
  amount?: number;
  reference?: string;
  purpose?: "contribution" | "loan_repayment" | "registration";
  month?: string;
  /** Where cash or a bank transfer is kept. */
  received_in?: "bank" | "cash";
  received_on?: string;
  proof?: string;
  bank_name?: string;
  bank_account?: string;
  bank_code?: string;
  savings?: number;
  deposit?: number;
  shares?: number;
  year?: number;
  lines?: { account: string; debit?: number; credit?: number }[];
}

export interface MoneyRequest {
  id: string;
  kind: RequestKind;
  member_id: string | null;
  loan_id: string | null;
  amount_kobo: number | null;
  payload: Record<string, unknown>;
  reason: string;
  status: "pending" | "approved" | "rejected";
  requested_by: string;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  result: Record<string, unknown> | null;
}

/** What a kind of request needs, and what approving it does. */
interface Kind {
  /** Check it and return what will be saved. Throws when it cannot be done. */
  check(
    tx: Tx,
    input: RequestInput,
  ): Promise<{
    memberId?: string | null;
    loanId?: string | null;
    amountKobo?: number | null;
    payload?: Record<string, unknown>;
  }>;
  /** Do it. Runs inside the approval's transaction. */
  apply(tx: Tx, request: MoneyRequest, approver: string): Promise<Record<string, unknown>>;
  /** Anything that must wait until the approval is saved, like telling Paystack. */
  after?(
    request: MoneyRequest,
    result: Record<string, unknown>,
    approver: string,
  ): Promise<void>;
}

const need = <T>(value: T | null | undefined, what: string): T => {
  if (value === undefined || value === null || value === "") {
    throw new MoneyError(422, "missing_field", `Please give ${what}.`);
  }
  return value;
};

const user = (id: string): Actor => ({ kind: "user", id });

async function requireMember(tx: Tx, id: string): Promise<Row<"profiles">> {
  const [member] = await tx<
    Row<"profiles">[]
  >`SELECT * FROM profiles WHERE id = ${id} FOR UPDATE`;
  if (!member) throw new MoneyError(404, "member_not_found", "Member not found.");
  return member;
}

async function requireLoan(tx: Tx, id: string): Promise<Row<"loans">> {
  const [loan] = await tx<Row<"loans">[]>`SELECT * FROM loans WHERE id = ${id} FOR UPDATE`;
  if (!loan) throw new MoneyError(404, "loan_not_found", "Loan not found.");
  return loan;
}

async function assertNoDispute(tx: Tx, memberId: string): Promise<void> {
  const [open] = await tx`
    SELECT 1 FROM payment_cases WHERE member_id = ${memberId} AND kind = 'dispute' AND status = 'open' LIMIT 1
  `;
  if (open) {
    throw new MoneyError(
      409,
      "dispute_open",
      "This member has an open dispute. Sort it out first.",
    );
  }
}

/** Where a payment should go, checked. Used by manual and unmatched payments. */
async function checkTarget(tx: Tx, input: RequestInput, amountKobo: number) {
  const purpose = need(input.purpose, "what the payment is for");
  const memberId = need(input.member_id, "the member");
  const member = await requireMember(tx, memberId);
  // A loan can come back after closing (a payment bounces), and can still be repaid.
  if (member.status === "closed" && purpose !== "loan_repayment") {
    throw new MoneyError(
      409,
      "account_closed",
      "This account is closed. Send the money back to whoever paid it.",
    );
  }
  if (purpose === "contribution") {
    assertMonth(need(input.month, "the month"));
    assertContribution(amountKobo);
  }
  if (purpose === "loan_repayment") {
    const loan = await requireLoan(tx, need(input.loan_id, "the loan"));
    if (loan.member_id !== memberId) {
      throw new MoneyError(422, "wrong_member", "That loan belongs to another member.");
    }
  }
  return {
    memberId,
    loanId: purpose === "loan_repayment" ? input.loan_id! : null,
    purpose,
    month: purpose === "contribution" ? input.month! : null,
  };
}

async function creditTarget(tx: Tx, request: MoneyRequest, received: Received) {
  const p = request.payload as { purpose: string; month: string | null };
  if (p.purpose === "contribution") {
    const row = await creditContribution(tx, received, {
      memberId: request.member_id!,
      month: p.month!,
      notes: request.reason,
    });
    return { contribution_id: row.id };
  }
  if (p.purpose === "loan_repayment") {
    const r = await creditRepayment(tx, received, { loanId: request.loan_id! });
    return { loan_id: r.loanId, loan_status: r.status, balance: r.balance };
  }
  const [window] = await tx<{ social_fee: number }[]>`
    SELECT w.social_fee FROM profiles p JOIN registration_windows w ON w.id = p.registration_window_id
     WHERE p.id = ${request.member_id}
  `;
  const social = window ? Math.min(toKobo(Number(window.social_fee)), received.amountKobo) : 0;
  await creditRegistration(tx, received, { memberId: request.member_id!, socialKobo: social });
  return { member_id: request.member_id };
}

/** An unmatched naira payment that still sits in the ledger, locked. */
async function requireUnmatched(tx: Tx, reference: string) {
  const [found] = await tx<
    { amount_kobo: number; details: Record<string, unknown>; status: string }[]
  >`
    SELECT amount_kobo, details, status FROM payment_cases
     WHERE case_key = ${`unmatched:${reference}`} FOR UPDATE
  `;
  if (found) {
    if (found.status !== "open") {
      throw new MoneyError(
        409,
        "already_handled",
        "This payment has already been dealt with.",
      );
    }
    if (found.details.currency !== "NGN") {
      throw new MoneyError(
        422,
        "not_naira",
        "This payment was not in naira. Handle it in Paystack.",
      );
    }
    return { amountKobo: Number(found.amount_kobo), paidAt: String(found.details.paid_at) };
  }
  // A registration payment nobody has used yet.
  const [intent] = await tx<{ amount_kobo: number; paid_at: string }[]>`
    SELECT amount_kobo, paid_at FROM payment_intents
     WHERE reference = ${reference} AND purpose = 'registration' AND status = 'paid' FOR UPDATE
  `;
  if (!intent)
    throw new MoneyError(404, "payment_not_found", "No unmatched payment has that reference.");
  return { amountKobo: Number(intent.amount_kobo), paidAt: intent.paid_at };
}

const KINDS: Record<RequestKind, Kind> = {
  // ---- Cash or a bank transfer that did not come through Paystack
  manual_payment: {
    async check(tx, input) {
      const amountKobo = toKobo(need(input.amount, "the amount"));
      const target = await checkTarget(tx, input, amountKobo);
      const receivedOn = need(input.received_on, "the date the money was received");
      if (Number.isNaN(Date.parse(receivedOn)) || Date.parse(receivedOn) > Date.now()) {
        throw new MoneyError(422, "bad_date", "The date must be today or earlier.");
      }
      return {
        memberId: target.memberId,
        loanId: target.loanId,
        amountKobo,
        payload: {
          purpose: target.purpose,
          month: target.month,
          received_in: need(input.received_in, "where the money is kept"),
          received_on: receivedOn,
          proof: need(input.proof, "the proof (receipt or bank reference)"),
        },
      };
    },
    async apply(tx, request, approver) {
      const p = request.payload as {
        received_in: "bank" | "cash";
        received_on: string;
        proof: string;
      };
      const amountKobo = Number(request.amount_kobo);
      return creditTarget(tx, request, {
        reference: `manual-${request.id}`,
        key: `manual:${request.id}`,
        amountKobo,
        from: [debit(p.received_in === "cash" ? acct.cash : acct.bank, amountKobo)],
        paidAt: new Date(p.received_on).toISOString(),
        channel: p.received_in,
        actor: user(request.requested_by),
        approvedBy: approver,
        metadata: { source: "manual", request_id: request.id, proof: p.proof },
      });
    },
    after: announceRepaid,
  },

  // ---- A Paystack payment we could not place by ourselves
  place_payment: {
    async check(tx, input) {
      const reference = need(input.reference, "the payment reference");
      const payment = await requireUnmatched(tx, reference);
      const target = await checkTarget(tx, input, payment.amountKobo);
      return {
        memberId: target.memberId,
        loanId: target.loanId,
        amountKobo: payment.amountKobo,
        payload: { reference, purpose: target.purpose, month: target.month },
      };
    },
    async apply(tx, request, approver) {
      const { reference } = request.payload as { reference: string };
      const payment = await requireUnmatched(tx, reference);
      const result = await creditTarget(tx, request, {
        reference,
        key: `match:${reference}`,
        amountKobo: payment.amountKobo,
        from: [debit(acct.unmatched, payment.amountKobo)],
        paidAt: payment.paidAt,
        channel: "paystack",
        actor: user(request.requested_by),
        approvedBy: approver,
        metadata: { source: "placed", request_id: request.id },
      });
      await syncCase(tx, reference, approver, `Placed as ${request.payload.purpose}`);
      return result;
    },
    after: announceRepaid,
  },

  // ---- Give a member back what we owe them
  refund: {
    async check(tx, input) {
      const member = await requireMember(tx, need(input.member_id, "the member"));
      const amountKobo = toKobo(need(input.amount, "the amount"));
      await assertNoDispute(tx, member.id);
      await requireFree(
        tx,
        acct.owedBack(member.id),
        amountKobo,
        "the money owed back to this member",
      );
      return {
        memberId: member.id,
        amountKobo,
        payload: { from: [{ account: acct.owedBack(member.id), kobo: amountKobo }] },
      };
    },
    apply: (tx, request, approver) => payFromAccounts(tx, request, approver, "refund"),
    after: sendAfter,
  },

  // ---- Send an unmatched payment back to whoever paid it
  refund_payer: {
    async check(tx, input) {
      const reference = need(input.reference, "the payment reference");
      const payment = await requireUnmatched(tx, reference);
      return { amountKobo: payment.amountKobo, payload: { reference } };
    },
    async apply(tx, request, approver) {
      const { reference } = request.payload as { reference: string };
      const payment = await requireUnmatched(tx, reference);
      await startRefund(tx, {
        reference,
        amountKobo: payment.amountKobo,
        actor: user(request.requested_by),
        approvedBy: approver,
      });
      return { reference };
    },
    async after(request, _result, approver) {
      const { reference } = request.payload as { reference: string };
      const amountKobo = Number(request.amount_kobo);
      try {
        await paystack.refund(reference, amountKobo);
      } catch (err) {
        const refused = err instanceof PaystackError && err.definite;
        const message = err instanceof Error ? err.message : "No answer";
        await sql.begin(async (tx) => {
          if (refused) {
            await refundFailed(tx, {
              id: request.id,
              reference,
              amountKobo,
              actor: user(approver),
            });
          }
          await openCase(tx, {
            key: `refund:${request.id}`,
            kind: "refund",
            reason: refused
              ? `Paystack refused the refund: ${message}. The money is unmatched again.`
              : "Paystack did not confirm the refund. Check it in Paystack before doing anything else.",
            reference,
            amountKobo,
          });
        });
        throw new MoneyError(
          502,
          refused ? "refund_refused" : "refund_unknown",
          refused
            ? `Paystack refused the refund: ${message}`
            : "Paystack did not confirm the refund. A case was opened.",
        );
      }
    },
  },

  // ---- A member takes money out
  withdrawal: {
    async check(tx, input) {
      const settings = await getSettings(tx);
      if (!settings.ledger_reads) {
        throw new MoneyError(
          409,
          "ledger_not_official",
          "Withdrawals need the ledger to be the official balance. Turn on 'ledger reads' first.",
        );
      }
      const member = await requireMember(tx, need(input.member_id, "the member"));
      await assertNoDispute(tx, member.id);
      const [loan] = await tx`
        SELECT 1 FROM loans WHERE member_id = ${member.id}
           AND status IN ('approved', 'disbursed', 'repaying', 'disbursement_failed') LIMIT 1
      `;
      if (loan) throw new MoneyError(409, "open_loan", "This member has an open loan.");

      const parts = [
        {
          account: acct.savings(member.id),
          kobo: toKobo(input.savings ?? 0),
          what: "savings",
        },
        {
          account: acct.deposit(member.id),
          kobo: toKobo(input.deposit ?? 0),
          what: "the deposit",
        },
        { account: acct.shares(member.id), kobo: toKobo(input.shares ?? 0), what: "shares" },
      ].filter((p) => p.kobo !== 0);
      if (!parts.length || parts.some((p) => p.kobo < 0)) {
        throw new MoneyError(422, "bad_amount", "Give an amount to take out.");
      }
      for (const p of parts) await requireBalance(tx, p.account, p.kobo, p.what);
      return {
        memberId: member.id,
        amountKobo: parts.reduce((sum, p) => sum + p.kobo, 0),
        payload: { from: parts.map(({ account, kobo }) => ({ account, kobo })) },
      };
    },
    apply: (tx, request, approver) => payFromAccounts(tx, request, approver, "withdrawal"),
    after: sendAfter,
  },

  // ---- Pay a loan into an account that is not the one on the signed form
  bank_override: {
    async check(tx, input) {
      const loan = await requireLoan(tx, need(input.loan_id, "the loan"));
      if (!["approved", "disbursement_failed"].includes(loan.status)) {
        throw new MoneyError(
          409,
          "wrong_status",
          "Only a loan waiting to be paid can change account.",
        );
      }
      const account = need(input.bank_account, "the account number");
      if (!/^\d{10}$/.test(account)) {
        throw new MoneyError(422, "bad_account", "A bank account number has 10 digits.");
      }
      const code = need(input.bank_code, "the bank");
      const resolved = await paystack.resolveAccount(account, code).catch(() => null);
      return {
        memberId: loan.member_id,
        loanId: loan.id,
        amountKobo: toKobo(Number(loan.amount_approved)),
        payload: {
          bank_name: need(input.bank_name, "the bank name"),
          bank_account: account,
          bank_code: code,
          // What the approver must look at before agreeing.
          account_name_at_bank: resolved?.account_name ?? null,
        },
      };
    },
    async apply(tx, request) {
      await requireLoan(tx, request.loan_id!);
      await tx`UPDATE loans SET bank_override_by = ${request.id} WHERE id = ${request.loan_id}`;
      return { loan_id: request.loan_id };
    },
  },

  // ---- Let someone join without paying
  fee_waiver: {
    async check(tx, input) {
      const member = await requireMember(tx, need(input.member_id, "the member"));
      if (member.registration_fee_paid) {
        throw new MoneyError(409, "already_paid", "This member has already paid.");
      }
      return { memberId: member.id };
    },
    async apply(tx, request) {
      await tx`UPDATE profiles SET registration_fee_waived_at = now() WHERE id = ${request.member_id}`;
      return { member_id: request.member_id };
    },
  },

  // ---- Take back credit for money that was returned, or was recorded by mistake
  reverse_payment: {
    async check(tx, input) {
      const reference = need(input.reference, "the payment reference");
      const payment = await requireReversible(tx, reference);
      return {
        memberId: payment.row.member_id,
        loanId: payment.row.loan_id,
        amountKobo: Number(payment.row.amount),
        payload: { reference },
      };
    },
    async apply(tx, request, approver) {
      const { reference } = request.payload as { reference: string };
      const { row, entry, lines } = await requireReversible(tx, reference);
      const actor = user(request.requested_by);

      // The sides where the money sat when it came in.
      const came = new Set<string>([
        acct.paystack,
        acct.paystackFees,
        acct.bank,
        acct.cash,
        acct.unmatched,
      ]);
      const undo = flip(lines.filter((l) => !came.has(l.account)));
      const viaPaystack = !reference.startsWith("manual-");
      // Cash and bank transfers were recorded by mistake, so they go back out
      // the way they came. Paystack money waits for Paystack's refund.
      const out: Line[] = viaPaystack
        ? [credit(acct.toSortOut, Number(row.amount))]
        : flip(lines.filter((l) => came.has(l.account)));
      const owedBack = undo.find((l) => l.account.startsWith("2110:"));
      if (owedBack?.debit) {
        await requireFree(
          tx,
          owedBack.account,
          owedBack.debit,
          "the money owed back to this member",
        );
      }
      await post(tx, {
        key: `reverse:${reference}`,
        kind: "payment_reversed",
        at: new Date(),
        actor,
        approvedBy: approver,
        reverses: entry,
        note: request.reason,
        details: { reference },
        lines: [...undo, ...out],
      });

      await tx`UPDATE transactions SET status = 'reversed' WHERE paystack_ref = ${reference}`;
      if (row.type === "contribution") {
        await tx`
          UPDATE contributions SET payment_status = 'reversed', updated_at = now()
           WHERE transaction_ref = ${reference}
        `;
      } else if (row.type === "loan_repayment") {
        const back = undo.find((l) => l.account.startsWith("1100:"))?.debit ?? 0;
        if (back > 0) {
          const loan = await requireLoan(tx, row.loan_id!);
          await tx`
            UPDATE loans
               SET balance = ${(toKobo(Number(loan.balance)) + back) / 100}, status = 'repaying',
                   bond_cancelled_at = NULL, updated_at = now()
             WHERE id = ${loan.id}
          `;
          await undoOnSchedule(tx, loan.id, back);
        }
      } else {
        await tx`
          UPDATE profiles SET registration_fee_paid = false, registration_paid_at = NULL
           WHERE id = ${row.member_id}
        `;
      }
      await closeCase(tx, `owed-back:${reference}`, approver, "The payment was reversed");
      await closeCase(
        tx,
        `refund-credited:${reference}`,
        approver,
        "The payment was reversed",
      );
      return { reference };
    },
  },

  // ---- Give up on a loan
  write_off: {
    async check(tx, input) {
      const loan = await requireLoan(tx, need(input.loan_id, "the loan"));
      if (!["disbursed", "repaying"].includes(loan.status)) {
        throw new MoneyError(
          409,
          "wrong_status",
          "Only a loan being repaid can be written off.",
        );
      }
      return {
        memberId: loan.member_id,
        loanId: loan.id,
        amountKobo: toKobo(Number(loan.balance)),
      };
    },
    async apply(tx, request, approver) {
      const loan = await requireLoan(tx, request.loan_id!);
      const owed = toKobo(Number(loan.balance));
      if (owed !== Number(request.amount_kobo)) {
        throw new MoneyError(
          409,
          "changed",
          "The balance has changed since this was asked for. Ask again.",
        );
      }
      const actor = user(request.requested_by);
      await ensureLoanInLedger(tx, loan as never, actor);
      const unearned = await balanceOf(acct.unearned(loan.id), tx);
      await post(tx, {
        key: `writeoff:${loan.id}`,
        kind: "write_off",
        at: new Date(),
        actor,
        approvedBy: approver,
        note: request.reason,
        lines: [
          debit(acct.writtenOff, owed - unearned),
          debit(acct.unearned(loan.id), unearned),
          credit(acct.loan(loan.id), owed),
        ],
      });
      await tx`
        UPDATE loans SET balance = 0, status = 'closed', updated_at = now(),
               admin_notes = concat_ws(E'\n', admin_notes, ${`Written off: ${showNaira(owed)}. ${request.reason}`}::text)
         WHERE id = ${loan.id}
      `;
      return { loan_id: loan.id, written_off: toNaira(owed) };
    },
  },

  // ---- Anything else, by hand
  correction: {
    async check(tx, input) {
      const lines = need(input.lines, "the lines").map((l) => ({
        account: l.account,
        debit: toKobo(l.debit ?? 0),
        credit: toKobo(l.credit ?? 0),
      }));
      const total = (side: "debit" | "credit") => lines.reduce((sum, l) => sum + l[side], 0);
      if (lines.length < 2 || total("debit") !== total("credit") || total("debit") === 0) {
        throw new MoneyError(422, "not_balanced", "Both sides of a correction must be equal.");
      }
      const codes = lines.map((l) => l.account);
      const known = await tx<{ code: string }[]>`
        SELECT code FROM ledger_accounts WHERE code = ANY(${codes}::text[])
      `;
      const missing = codes.find((c) => !known.some((k) => k.code === c));
      if (missing) throw new MoneyError(422, "no_account", `There is no account ${missing}.`);
      return { amountKobo: total("debit"), payload: { lines } };
    },
    async apply(tx, request, approver) {
      await post(tx, {
        key: `fix:${request.id}`,
        kind: "correction",
        at: new Date(),
        actor: user(request.requested_by),
        approvedBy: approver,
        note: request.reason,
        lines: request.payload.lines as Line[],
      });
      return {};
    },
  },

  // ---- Move a year's income and costs into surplus
  close_year: {
    async check(tx, input) {
      const year = need(input.year, "the year");
      await yearResult(tx, year);
      return { payload: { year } };
    },
    async apply(tx, request, approver) {
      const year = request.payload.year as number;
      const { lines, surplus } = await yearResult(tx, year);
      await post(tx, {
        key: `close-year:${year}`,
        kind: "close_year",
        at: new Date(Date.UTC(year, 11, 31, 22, 59, 59)),
        actor: user(request.requested_by),
        approvedBy: approver,
        note: request.reason,
        lines,
      });
      return { year, surplus: toNaira(surplus) };
    },
  },
};

/** The closing entry for a year. Throws when it cannot be closed. */
async function yearResult(tx: Tx, year: number): Promise<{ lines: Line[]; surplus: number }> {
  if (!Number.isInteger(year) || year < 2020 || year >= new Date().getUTCFullYear()) {
    throw new MoneyError(422, "year_not_over", "Only a year that has ended can be closed.");
  }
  const [done] =
    await tx`SELECT 1 FROM ledger_entries WHERE event_key = ${`close-year:${year}`}`;
  if (done) throw new MoneyError(409, "year_closed", `${year} is already closed.`);

  // Nigeria is UTC+1, so the year ends at 23:00 UTC.
  const end = new Date(Date.UTC(year, 11, 31, 23, 0, 0)).toISOString();
  const rows = await tx<{ code: string; net: number }[]>`
    SELECT a.code, sum(l.credit_kobo - l.debit_kobo)::bigint AS net
      FROM ledger_lines l
      JOIN ledger_accounts a ON a.id = l.account_id
      JOIN ledger_entries e ON e.id = l.entry_id
     WHERE a.kind IN ('income', 'expense') AND e.happened_at < ${end}
     GROUP BY a.code HAVING sum(l.credit_kobo - l.debit_kobo) <> 0
     ORDER BY a.code
  `;
  if (!rows.length)
    throw new MoneyError(409, "nothing_to_close", `There is nothing to close in ${year}.`);
  const surplus = rows.reduce((sum, r) => sum + Number(r.net), 0);
  const side = (code: string, net: number): Line =>
    net > 0 ? debit(code, net) : credit(code, -net);
  return {
    surplus,
    lines: [...rows.map((r) => side(r.code, Number(r.net))), side(acct.surplus, -surplus)],
  };
}

/** A credited payment that can still be undone, with its ledger entry. */
async function requireReversible(tx: Tx, reference: string) {
  const [row] = await tx<
    {
      member_id: string;
      loan_id: string | null;
      amount: number;
      type: string;
      status: string;
    }[]
  >`
    SELECT member_id, loan_id, amount, type, status FROM transactions
     WHERE paystack_ref = ${reference} FOR UPDATE
  `;
  if (!row) throw new MoneyError(404, "payment_not_found", "No payment has that reference.");
  if (row.status !== "success") {
    throw new MoneyError(409, "already_reversed", "This payment is not a completed payment.");
  }
  const [entry] = await tx<{ id: string; event_key: string }[]>`
    SELECT id, event_key FROM ledger_entries
     WHERE details->>'reference' = ${reference}
       AND kind IN ('contribution', 'loan_repayment', 'registration')
  `;
  if (!entry) {
    throw new MoneyError(
      409,
      "not_in_ledger",
      "This payment is older than the ledger and cannot be reversed here.",
    );
  }
  if (row.type === "registration") {
    const member = await requireMember(tx, row.member_id);
    if (member.member_no) {
      throw new MoneyError(
        409,
        "already_member",
        "This person is already a member. Suspend them first and use a correction.",
      );
    }
  }
  const lines = await linesOf(tx, entry.event_key);
  return { row, entry: entry.id, lines };
}

/** Like requireBalance, but a payout on its way has already used its part. */
async function requireFree(tx: Tx, account: string, kobo: number, what: string) {
  const [{ moving }] = await tx<{ moving: number }[]>`
    SELECT coalesce(sum((f->>'kobo')::bigint), 0)::bigint AS moving
      FROM payouts p
      JOIN money_requests r ON r.id = p.request_id
      CROSS JOIN LATERAL jsonb_array_elements(r.payload->'from') f
     WHERE p.status NOT IN ('done', 'failed', 'reversed') AND f->>'account' = ${account}
  `;
  await requireBalance(tx, account, kobo + Number(moving), what);
}

async function payFromAccounts(
  tx: Tx,
  request: MoneyRequest,
  approver: string,
  purpose: "refund" | "withdrawal",
): Promise<Record<string, unknown>> {
  await requireMember(tx, request.member_id!);
  await assertNoDispute(tx, request.member_id!);
  const from = request.payload.from as { account: string; kobo: number }[];
  for (const f of from) await requireFree(tx, f.account, f.kobo, "this account");
  const payout = await createPayout(tx, {
    purpose,
    memberId: request.member_id!,
    requestId: request.id,
    amountKobo: Number(request.amount_kobo),
    account: await memberBankAccount(request.member_id!, tx),
    requestedBy: request.requested_by,
    approvedBy: approver,
  });
  return { payout_id: payout.id, payout_reference: payout.reference };
}

async function sendAfter(
  _request: MoneyRequest,
  result: Record<string, unknown>,
  approver: string,
): Promise<void> {
  const payout = await sendPayout(result.payout_id as string, user(approver));
  result.payout_status = payout.status;
}

async function announceRepaid(_request: MoneyRequest, result: Record<string, unknown>) {
  if (result.loan_status === "closed" && result.loan_id) {
    await announceLoanClosed(result.loan_id as string).catch(() => {});
  }
}

// ---- Asking and deciding ------------------------------------------------------------

export async function createRequest(
  kind: RequestKind,
  reason: string,
  input: RequestInput,
  by: string,
): Promise<MoneyRequest> {
  if (reason.trim().length < 5) {
    throw new MoneyError(422, "missing_field", "Please give a reason.");
  }
  const request = await sql.begin(async (tx) => {
    const checked = await KINDS[kind].check(tx, input);
    if (checked.memberId === by) {
      throw new MoneyError(403, "own_money", "You cannot do this for yourself.");
    }
    const [row] = await tx<MoneyRequest[]>`
      INSERT INTO money_requests ${tx({
        kind,
        member_id: checked.memberId ?? null,
        loan_id: checked.loanId ?? null,
        amount_kobo: checked.amountKobo ?? null,
        payload: tx.json((checked.payload ?? {}) as never),
        reason: reason.trim(),
        requested_by: by,
      })}
      RETURNING *
    `;
    await audit(tx, user(by), `request_${kind}`, "money_requests", row.id, {
      amount: row.amount_kobo === null ? undefined : toNaira(Number(row.amount_kobo)),
      member_id: row.member_id,
      loan_id: row.loan_id,
      reason,
    });
    return row;
  });

  await NotificationService.getInstance()
    .notify({
      userIds: [],
      type: "security",
      title: "A money request needs a second person",
      body: `${kind.replaceAll("_", " ")}${request.amount_kobo ? `, ${showNaira(Number(request.amount_kobo))}` : ""}: ${reason}`,
      data: { event: "money_request", request_id: request.id },
      notifyAdmins: true,
      pushAdmins: true,
    })
    .catch((err) => console.error("[Requests] Could not notify admins:", err));
  return request;
}

export interface Decider {
  id: string;
  officerRole: string | null;
  isSuperAdmin: boolean;
}

async function lockPending(tx: Tx, id: string, by: Decider): Promise<MoneyRequest> {
  const [request] = await tx<
    MoneyRequest[]
  >`SELECT * FROM money_requests WHERE id = ${id} FOR UPDATE`;
  if (!request) throw new MoneyError(404, "request_not_found", "Request not found.");
  if (request.status !== "pending") {
    throw new MoneyError(
      409,
      "already_decided",
      `This request was already ${request.status}.`,
    );
  }
  if (request.member_id === by.id) {
    throw new MoneyError(403, "own_money", "You cannot decide about your own money.");
  }
  return request;
}

export async function approveRequest(id: string, by: Decider): Promise<MoneyRequest> {
  if (!by.officerRole && !by.isSuperAdmin) {
    throw new MoneyError(
      403,
      "not_allowed",
      "Only an officer or a super admin can approve this.",
    );
  }
  // Look before the transaction, so a missing balance does not hold a lock.
  const [preview] = await sql<MoneyRequest[]>`SELECT * FROM money_requests WHERE id = ${id}`;
  if (preview?.status === "pending" && ["refund", "withdrawal"].includes(preview.kind)) {
    await assertFunds(Number(preview.amount_kobo));
  }

  const done = await sql.begin(async (tx) => {
    const request = await lockPending(tx, id, by);
    if (request.requested_by === by.id) {
      throw new MoneyError(
        403,
        "same_person",
        "You asked for this, so someone else must approve it.",
      );
    }
    const result = await KINDS[request.kind].apply(tx, request, by.id);
    const [row] = await tx<MoneyRequest[]>`
      UPDATE money_requests
         SET status = 'approved', decided_by = ${by.id}, decided_at = now(), result = ${tx.json(result as never)}
       WHERE id = ${id}
      RETURNING *
    `;
    await audit(tx, user(by.id), `approve_${request.kind}`, "money_requests", id, {
      amount: request.amount_kobo === null ? undefined : toNaira(Number(request.amount_kobo)),
      member_id: request.member_id,
      loan_id: request.loan_id,
      ...result,
    });
    return row;
  });

  const result = { ...(done.result ?? {}) };
  await KINDS[done.kind].after?.(done, result, by.id);
  return { ...done, result };
}

export async function rejectRequest(
  id: string,
  by: Decider,
  note: string,
): Promise<MoneyRequest> {
  return await sql.begin(async (tx) => {
    const request = await lockPending(tx, id, by);
    // Whoever asked may take it back, but the database keeps "decided by" for someone else.
    if (request.requested_by === by.id) {
      throw new MoneyError(
        403,
        "same_person",
        "You asked for this, so someone else must decide.",
      );
    }
    const [row] = await tx<MoneyRequest[]>`
      UPDATE money_requests
         SET status = 'rejected', decided_by = ${by.id}, decided_at = now(), result = ${tx.json({ note } as never)}
       WHERE id = ${id}
      RETURNING *
    `;
    await audit(tx, user(by.id), `reject_${request.kind}`, "money_requests", id, { note });
    return row;
  });
}
