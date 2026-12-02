/**
 * Putting received money where it belongs. Three kinds: contribution, loan
 * repayment, registration fee.
 *
 * The same code runs for Paystack payments, unmatched payments placed later,
 * and cash or bank transfers recorded by two people. Only `from` differs: the
 * ledger accounts the money came through.
 */

import { type Row, type Tx } from "@/lib/db";
import { allocateContribution, MIN_CONTRIBUTION } from "@/services/contributionAllocation";
import {
  audit,
  getSettings,
  MoneyError,
  openCase,
  toKobo,
  toNaira,
  type Actor,
} from "@/services/money/core";
import { acct, balanceOf, credit, debit, post, type Line } from "@/services/money/ledger";

export interface Received {
  /** Unique name of this payment: the Paystack reference, or manual-<request>. */
  reference: string;
  /** Ledger event key. */
  key: string;
  amountKobo: number;
  /** Where the money sits: debits that add up to amountKobo. */
  from: Line[];
  paidAt: string;
  channel: string | null;
  actor: Actor;
  approvedBy?: string;
  metadata?: Record<string, unknown>;
}

const share = (amount: number, part: number, whole: number): number =>
  whole === 0
    ? 0
    : Number((BigInt(amount) * BigInt(part) * 2n + BigInt(whole)) / (BigInt(whole) * 2n));

async function recordTransaction(
  tx: Tx,
  received: Received,
  row: {
    member_id: string;
    type: "contribution" | "loan_repayment" | "registration";
    description?: string;
    contribution_id?: string;
    loan_id?: string;
  },
): Promise<void> {
  await tx`
    INSERT INTO transactions ${tx({
      paystack_ref: received.reference,
      amount: received.amountKobo,
      status: "success",
      channel: received.channel,
      metadata: tx.json({ ...received.metadata, paid_at: received.paidAt } as never),
      ...row,
    })}
  `;
}

// ---- Contributions ----------------------------------------------------------

/** Refuse an amount too small to be a contribution. */
export function assertContribution(amountKobo: number): void {
  if (toNaira(amountKobo) < MIN_CONTRIBUTION) {
    throw new MoneyError(
      422,
      "below_minimum",
      `A contribution must be at least ₦${MIN_CONTRIBUTION.toLocaleString()}.`,
    );
  }
}

export async function creditContribution(
  tx: Tx,
  received: Received,
  input: { memberId: string; month: string; notes?: string | null },
): Promise<Row<"contributions">> {
  assertContribution(received.amountKobo);
  const amount = toNaira(received.amountKobo);

  // One payment per member at a time, so two in the same month split correctly.
  const [member] = await tx<{ member_no: string | null; email: string | null }[]>`
    SELECT member_no, email FROM profiles WHERE id = ${input.memberId} FOR UPDATE
  `;
  if (!member) throw new MoneyError(404, "member_not_found", "Member not found.");

  const settings = await getSettings(tx);
  const [already] =
    settings.split_basis === "month"
      ? await tx<{ shares: number; social: number; savings: number }[]>`
          SELECT coalesce(sum(shares), 0) AS shares, coalesce(sum(social), 0) AS social,
                 coalesce(sum(savings), 0) AS savings
            FROM contributions
           WHERE member_id = ${input.memberId} AND month = ${input.month} AND payment_status = 'success'
        `
      : [undefined];
  const split = allocateContribution(amount, already);

  const [row] = await tx<Row<"contributions">[]>`
    INSERT INTO contributions ${tx({
      member_id: input.memberId,
      amount,
      ...split,
      year: Number(input.month.slice(0, 4)),
      month: input.month,
      transaction_ref: received.reference,
      member_no: member.member_no,
      member_email: member.email,
      payment_method: received.channel,
      payment_status: "success",
      notes: input.notes ?? null,
    })}
    RETURNING *
  `;

  await recordTransaction(tx, received, {
    member_id: input.memberId,
    type: "contribution",
    contribution_id: row.id,
  });
  await post(tx, {
    key: received.key,
    kind: "contribution",
    at: received.paidAt,
    actor: received.actor,
    approvedBy: received.approvedBy,
    details: { reference: received.reference, month: input.month, contribution_id: row.id },
    lines: [
      ...received.from,
      credit(acct.shares(input.memberId), toKobo(split.shares)),
      credit(acct.social, toKobo(split.social)),
      credit(acct.savings(input.memberId), toKobo(split.savings)),
      credit(acct.deposit(input.memberId), toKobo(split.deposit)),
    ],
  });
  await audit(tx, received.actor, "contribution_credited", "contributions", row.id, {
    reference: received.reference,
    amount,
    month: input.month,
    channel: received.channel,
  });
  return row;
}

// ---- Loan repayments ---------------------------------------------------------

export const REPAYABLE = ["disbursed", "repaying"];

export interface Repaid {
  loanId: string;
  memberId: string;
  appliedKobo: number;
  owedBackKobo: number;
  balance: number;
  status: string;
}

/** A loan paid out before the ledger existed gets an opening entry the first time it is needed. */
export async function ensureLoanInLedger(
  tx: Tx,
  loan: {
    id: string;
    amount_approved: number | null;
    interest_rate: number | null;
    balance: number;
  },
  actor: Actor,
): Promise<void> {
  const [known] = await tx`
    SELECT 1 FROM ledger_lines l JOIN ledger_accounts a ON a.id = l.account_id
     WHERE a.code = ${acct.loan(loan.id)} LIMIT 1
  `;
  const owed = toKobo(Number(loan.balance));
  if (known || owed === 0) return;

  const rate = Number(loan.interest_rate ?? 0);
  const interest = share(owed, Math.round(rate * 100), 10_000 + Math.round(rate * 100));
  await post(tx, {
    key: `loan-open:${loan.id}`,
    kind: "opening",
    at: new Date(),
    actor,
    note: "Loan paid out before the ledger existed",
    lines: [
      debit(acct.loan(loan.id), owed),
      credit(acct.unearned(loan.id), interest),
      credit(acct.opening, owed - interest),
    ],
  });
}

/**
 * Apply money to a loan: balance, schedule, ledger and interest together.
 * Anything above what is owed, or paid on a loan that takes no repayments, is
 * kept for the member as "owed back".
 */
export async function creditRepayment(
  tx: Tx,
  received: Received,
  input: { loanId: string },
): Promise<Repaid> {
  const [loan] = await tx<
    Row<"loans">[]
  >`SELECT * FROM loans WHERE id = ${input.loanId} FOR UPDATE`;
  if (!loan) throw new MoneyError(404, "loan_not_found", "Loan not found.");

  const payable = REPAYABLE.includes(loan.status);
  if (payable) await ensureLoanInLedger(tx, loan as never, received.actor);

  const owed = payable ? toKobo(Number(loan.balance)) : 0;
  const applied = Math.min(received.amountKobo, owed);
  const extra = received.amountKobo - applied;
  const left = owed - applied;
  const status = payable ? (left === 0 ? "closed" : "repaying") : loan.status;

  const unearned = applied > 0 ? await balanceOf(acct.unearned(loan.id), tx) : 0;
  const earned =
    applied === owed ? unearned : Math.min(unearned, share(applied, unearned, owed));

  await recordTransaction(tx, received, {
    member_id: loan.member_id,
    type: "loan_repayment",
    loan_id: loan.id,
  });

  if (applied > 0) {
    await tx`
      UPDATE loans SET balance = ${left / 100}, status = ${status}, updated_at = now()
       WHERE id = ${loan.id}
    `;
    await applyToSchedule(tx, loan.id, applied);
  }

  await post(tx, {
    key: received.key,
    kind: "loan_repayment",
    at: received.paidAt,
    actor: received.actor,
    approvedBy: received.approvedBy,
    details: { reference: received.reference, loan_id: loan.id },
    lines: [
      ...received.from,
      credit(acct.loan(loan.id), applied),
      credit(acct.owedBack(loan.member_id), extra),
      debit(acct.unearned(loan.id), earned),
      credit(acct.interest, earned),
    ],
  });

  if (extra > 0) {
    await openCase(tx, {
      key: `owed-back:${received.reference}`,
      kind: "owed_back",
      reason: payable
        ? "The member paid more than the loan needed. The extra is owed back to them."
        : `The member paid a loan that is '${loan.status}'. The money is owed back to them.`,
      reference: received.reference,
      memberId: loan.member_id,
      loanId: loan.id,
      amountKobo: extra,
    });
  }
  await audit(tx, received.actor, "loan_repayment", "loans", loan.id, {
    reference: received.reference,
    amount: toNaira(received.amountKobo),
    applied: toNaira(applied),
    owed_back: toNaira(extra),
  });

  return {
    loanId: loan.id,
    memberId: loan.member_id,
    appliedKobo: applied,
    owedBackKobo: extra,
    balance: payable ? left / 100 : Number(loan.balance),
    status,
  };
}

/** Pay off instalments, oldest first. */
async function applyToSchedule(tx: Tx, loanId: string, kobo: number): Promise<void> {
  const rows = await tx<{ id: string; amount: number; paid_amount: number; status: string }[]>`
    SELECT id, amount, paid_amount, status FROM loan_installments
     WHERE loan_id = ${loanId} AND status <> 'paid'
     ORDER BY installment_no
  `;
  let left = kobo;
  for (const row of rows) {
    if (left <= 0) break;
    const due = toKobo(Number(row.amount));
    const had = toKobo(Number(row.paid_amount));
    const part = Math.min(left, due - had);
    left -= part;
    await tx`
      UPDATE loan_installments
         SET paid_amount = ${(had + part) / 100}, status = ${had + part >= due ? "paid" : row.status}
       WHERE id = ${row.id}
    `;
  }
}

/** Undo a repayment on the schedule, newest instalment first. */
export async function undoOnSchedule(tx: Tx, loanId: string, kobo: number): Promise<void> {
  const rows = await tx<{ id: string; paid_amount: number; overdue: boolean }[]>`
    SELECT id, paid_amount, due_on < current_date AS overdue FROM loan_installments
     WHERE loan_id = ${loanId} AND paid_amount > 0
     ORDER BY installment_no DESC
  `;
  let left = kobo;
  for (const row of rows) {
    if (left <= 0) break;
    const had = toKobo(Number(row.paid_amount));
    const part = Math.min(left, had);
    left -= part;
    await tx`
      UPDATE loan_installments
         SET paid_amount = ${(had - part) / 100}, status = ${row.overdue ? "late" : "pending"}
       WHERE id = ${row.id}
    `;
  }
}

// ---- Registration fees -------------------------------------------------------

/** Stamp a member as having paid, and record the fee as income. */
export async function creditRegistration(
  tx: Tx,
  received: Received,
  input: {
    memberId: string;
    socialKobo: number;
    windowId?: string | null;
    description?: string;
  },
): Promise<void> {
  const [member] = await tx<{ registration_fee_paid: boolean }[]>`
    SELECT registration_fee_paid FROM profiles WHERE id = ${input.memberId} FOR UPDATE
  `;
  if (!member) throw new MoneyError(404, "member_not_found", "Member not found.");
  if (member.registration_fee_paid) {
    throw new MoneyError(
      409,
      "already_paid",
      "This member's registration fee is already paid.",
    );
  }
  if (input.socialKobo > received.amountKobo) {
    throw new MoneyError(422, "bad_amount", "The social part is more than the payment.");
  }

  await tx`
    UPDATE profiles
       SET registration_fee_paid = true, registration_ref = ${received.reference},
           registration_paid_at = ${received.paidAt},
           registration_window_id = coalesce(registration_window_id, ${input.windowId ?? null})
     WHERE id = ${input.memberId}
  `;
  await recordTransaction(tx, received, {
    member_id: input.memberId,
    type: "registration",
    description: input.description ?? "Membership registration",
  });
  await post(tx, {
    key: received.key,
    kind: "registration",
    at: received.paidAt,
    actor: received.actor,
    approvedBy: received.approvedBy,
    details: { reference: received.reference, member_id: input.memberId },
    lines: [
      ...received.from,
      credit(acct.registration, received.amountKobo - input.socialKobo),
      credit(acct.social, input.socialKobo),
    ],
  });
  await audit(tx, received.actor, "registration_fee_credited", "profiles", input.memberId, {
    reference: received.reference,
    amount: toNaira(received.amountKobo),
  });
}
