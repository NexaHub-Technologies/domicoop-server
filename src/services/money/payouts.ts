/**
 * Sending money out. Every payout follows the same steps:
 *
 *   1. save it, with its own reference (created)
 *   2. claim it, so only one caller can send it (sending)
 *   3. tell Paystack
 *   4. record what Paystack says
 *
 * If step 3 gets no clear answer the payout is "unknown". The only next move
 * is to ask Paystack about that reference. It is never sent again.
 */

import { isUniqueViolation, sql, type Db, type Row, type Tx } from "@/lib/db";
import { paystack, PaystackError, type PaystackTransferState } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";
import { buildSchedule } from "@/services/loanSchedule";
import {
  audit,
  getSettings,
  MoneyError,
  newReference,
  openCase,
  payoutsStopped,
  showNaira,
  toKobo,
  toNaira,
  type Actor,
} from "@/services/money/core";
import {
  acct,
  balanceOf,
  credit,
  debit,
  flip,
  linesOf,
  post,
  type Line,
} from "@/services/money/ledger";

export type PayoutStatus =
  "created" | "sending" | "otp" | "sent" | "unknown" | "done" | "failed" | "reversed";

export interface Payout {
  id: string;
  reference: string;
  purpose: "loan" | "dividend" | "refund" | "withdrawal";
  member_id: string;
  loan_id: string | null;
  dividend_item_id: string | null;
  request_id: string | null;
  amount_kobo: number;
  account_name: string;
  bank_name: string | null;
  bank_account: string;
  bank_code: string;
  status: PayoutStatus;
  recipient_code: string | null;
  transfer_code: string | null;
  fee_kobo: number;
  requested_by: string;
  approved_by: string | null;
  error: string | null;
  created_at: string;
  sending_at: string | null;
  done_at: string | null;
  updated_at: string;
}

export interface BankAccount {
  account_name: string;
  bank_name: string | null;
  bank_account: string;
  bank_code: string;
}

// ---- Bank account checks -------------------------------------------------------

const nameWords = (name: string) =>
  new Set(
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z\s-]/g, "")
      .split(/[\s-]+/)
      .filter((w) => w.length > 1),
  );

/** Two names are the same person if at least two words match (or the only word, if there is one). */
export function namesMatch(a: string, b: string): boolean {
  const left = nameWords(a);
  const right = nameWords(b);
  const same = [...left].filter((w) => right.has(w)).length;
  return same >= Math.min(2, left.size, right.size) && same > 0;
}

/** A member's own account, if it may be paid to now. */
export async function memberBankAccount(memberId: string, db: Db = sql): Promise<BankAccount> {
  const [member] = await db<
    (Pick<
      Row<"profiles">,
      "full_name" | "status" | "bank_name" | "bank_account" | "bank_code"
    > & {
      waiting: boolean;
    })[]
  >`
    SELECT full_name, status, bank_name, bank_account, bank_code,
           coalesce(bank_usable_from > now(), false) AS waiting
      FROM profiles WHERE id = ${memberId}
  `;
  if (!member) throw new MoneyError(404, "member_not_found", "Member not found.");
  if (member.status === "suspended") {
    throw new MoneyError(409, "member_suspended", "This member is suspended.");
  }
  if (member.status === "closed") {
    throw new MoneyError(409, "account_closed", "This member's account is closed.");
  }
  if (!member.bank_account || !member.bank_code) {
    throw new MoneyError(422, "no_bank_account", "The member has no bank account on file.");
  }
  if (member.waiting) {
    throw new MoneyError(
      409,
      "bank_account_waiting",
      "The member's bank account was changed recently. Payouts to it must wait.",
    );
  }
  return {
    account_name: member.full_name,
    bank_name: member.bank_name,
    bank_account: member.bank_account,
    bank_code: member.bank_code,
  };
}

/** Are payouts on, and is the money there? Call before saving a payout. */
export async function assertFunds(kobo: number): Promise<void> {
  const stopped = await payoutsStopped();
  if (stopped) throw new MoneyError(503, "payouts_stopped", stopped);
  // If the balance cannot be read, go on: Paystack refuses a transfer it cannot fund.
  const balance = await paystack.balance().catch(() => null);
  if (balance !== null && balance < kobo) {
    throw new MoneyError(
      409,
      "not_enough_money",
      `The Paystack balance is ${showNaira(balance)}, which is less than ${showNaira(kobo)}.`,
    );
  }
}

// ---- Step 1: save -----------------------------------------------------------------

export async function createPayout(
  tx: Tx,
  input: {
    purpose: Payout["purpose"];
    memberId: string;
    loanId?: string;
    dividendItemId?: string;
    requestId?: string;
    amountKobo: number;
    account: BankAccount;
    requestedBy: string;
    approvedBy?: string;
  },
): Promise<Payout> {
  try {
    const [row] = await tx<Payout[]>`
      INSERT INTO payouts ${tx({
        reference: newReference(input.purpose),
        purpose: input.purpose,
        member_id: input.memberId,
        loan_id: input.loanId ?? null,
        dividend_item_id: input.dividendItemId ?? null,
        request_id: input.requestId ?? null,
        amount_kobo: input.amountKobo,
        account_name: input.account.account_name,
        bank_name: input.account.bank_name,
        bank_account: input.account.bank_account,
        bank_code: input.account.bank_code,
        requested_by: input.requestedBy,
        approved_by: input.approvedBy ?? null,
      })}
      RETURNING *
    `;
    await audit(
      tx,
      { kind: "user", id: input.requestedBy },
      "payout_created",
      "payouts",
      row.id,
      {
        reference: row.reference,
        purpose: row.purpose,
        amount: toNaira(input.amountKobo),
        loan_id: input.loanId,
      },
    );
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new MoneyError(
        409,
        "payout_in_progress",
        "A payout for this is already in progress.",
      );
    }
    throw error;
  }
}

// ---- Steps 2 to 4: send -------------------------------------------------------------

export async function getPayout(id: string, db: Db = sql): Promise<Payout | null> {
  const [row] = await db<Payout[]>`SELECT * FROM payouts WHERE id = ${id}`;
  return row ?? null;
}

const reason = (p: Payout) =>
  ({
    loan: "DOMICOOP loan",
    dividend: "DOMICOOP dividend",
    refund: "DOMICOOP refund",
    withdrawal: "DOMICOOP savings withdrawal",
  })[p.purpose];

/**
 * Send a saved payout. If anything goes wrong before Paystack is told, the
 * payout is marked failed and a new one can be made. After that point, only
 * Paystack's own answer can fail it.
 */
export async function sendPayout(id: string, actor: Actor): Promise<Payout> {
  let payout = await getPayout(id);
  if (!payout) throw new MoneyError(404, "payout_not_found", "Payout not found.");
  if (payout.status !== "created") return payout;

  // Nothing has been sent yet, so any failure here is a plain failure.
  let recipient: string;
  try {
    const stopped = await payoutsStopped();
    if (stopped) throw new MoneyError(503, "payouts_stopped", stopped);
    ({ recipient_code: recipient } = await paystack.createTransferRecipient({
      name: payout.account_name,
      account_number: payout.bank_account,
      bank_code: payout.bank_code,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not prepare the payout";
    await applyTransfer(payout.reference, { status: "failed" }, actor, { error: message });
    if (err instanceof MoneyError) throw err;
    throw new MoneyError(502, "payout_not_sent", `Nothing was sent. ${message}`);
  }

  // Claim it. Whoever changes created → sending is the only one who sends.
  const claimed = await sql.begin(async (tx) => {
    const [row] = await tx<Payout[]>`
      UPDATE payouts SET status = 'sending', sending_at = now(), recipient_code = ${recipient}
       WHERE id = ${id} AND status = 'created'
      RETURNING *
    `;
    if (!row) return null;
    await post(tx, {
      key: `payout-sent:${row.id}`,
      kind: "payout_sent",
      at: new Date(),
      actor,
      details: { reference: row.reference, purpose: row.purpose },
      lines: [debit(acct.onTheWay, row.amount_kobo), credit(acct.paystack, row.amount_kobo)],
    });
    return row;
  });
  if (!claimed) return (await getPayout(id))!;

  let state: Partial<PaystackTransferState>;
  let note: string | null = null;
  try {
    state = await paystack.initiateTransfer({
      amountKobo: claimed.amount_kobo,
      recipient,
      reference: claimed.reference,
      reason: reason(claimed),
    });
  } catch (err) {
    note = err instanceof Error ? err.message : "No answer";
    state = await afterSendError(claimed, err);
  }
  payout = await applyTransfer(claimed.reference, state, actor, { error: note });
  return payout!;
}

/**
 * Sending ended in an error. Find out what really happened. Only a clear "no"
 * from both the send and the lookup counts as failed.
 */
async function afterSendError(
  payout: Payout,
  sendError: unknown,
): Promise<Partial<PaystackTransferState>> {
  try {
    return await paystack.verifyTransfer(payout.reference);
  } catch (err) {
    const refused = sendError instanceof PaystackError && sendError.definite;
    const unseen = err instanceof PaystackError && err.notFound;
    return { status: refused && unseen ? "failed" : "unknown" };
  }
}

/** Paystack's words for a transfer, in ours. */
function toStatus(paystackStatus: string | undefined): PayoutStatus {
  switch (paystackStatus) {
    case "success":
      return "done";
    case "otp":
      return "otp";
    case "pending":
    case "processing":
    case "received":
    case "queued":
      return "sent";
    case "reversed":
      return "reversed";
    case "failed":
    case "abandoned":
    case "blocked":
    case "rejected":
      return "failed";
    default:
      return "unknown";
  }
}

const NEXT: Record<PayoutStatus, PayoutStatus[]> = {
  created: ["failed"],
  sending: ["otp", "sent", "unknown", "done", "failed", "reversed"],
  otp: ["sent", "unknown", "done", "failed", "reversed"],
  sent: ["done", "failed", "reversed"],
  unknown: ["otp", "sent", "done", "failed", "reversed"],
  done: ["reversed"],
  failed: [],
  reversed: [],
};

/**
 * Record what Paystack says about a transfer. The app, webhooks and the
 * nightly check all come through here, in any order and any number of times.
 * A move that makes no sense (a finished payout "failing") opens a case.
 */
export async function applyTransfer(
  reference: string,
  state: Partial<PaystackTransferState>,
  actor: Actor,
  extra: { error?: string | null } = {},
): Promise<Payout | null> {
  type Change = { payout: Payout; from: PayoutStatus; changed: boolean };
  const result = await sql.begin(async (tx): Promise<Change | null> => {
    const [payout] = await tx<Payout[]>`
      SELECT * FROM payouts WHERE reference = ${reference} FOR UPDATE
    `;
    if (!payout) return null;
    const from = payout.status;
    let to = toStatus(state.status);

    if (state.amount !== undefined && Number(state.amount) !== payout.amount_kobo) {
      await openCase(tx, {
        key: `payout-amount:${payout.id}`,
        kind: "payout_problem",
        reason: `Paystack says ${showNaira(Number(state.amount))}, but this payout is ${showNaira(payout.amount_kobo)}.`,
        reference,
        memberId: payout.member_id,
        loanId: payout.loan_id,
        amountKobo: payout.amount_kobo,
      });
      return { payout, from, changed: false };
    }
    // Reversed before we ever saw it arrive: it simply failed.
    if (to === "reversed" && from !== "done") to = "failed";
    // A late message about an earlier stage, or a repeat.
    if (to === from || (to === "unknown" && from !== "sending" && from !== "otp")) {
      return { payout, from, changed: false };
    }
    const stale = (from === "done" || from === "sent") && (to === "otp" || to === "sent");
    if (stale) return { payout, from, changed: false };

    if (!NEXT[from].includes(to)) {
      await openCase(tx, {
        key: `payout-odd:${payout.id}:${to}`,
        kind: "payout_problem",
        reason: `Paystack says this payout is '${to}', but ours is already '${from}'.`,
        reference,
        memberId: payout.member_id,
        loanId: payout.loan_id,
        amountKobo: payout.amount_kobo,
      });
      return { payout, from, changed: false };
    }

    const fee = to === "done" && state.fee_charged ? Number(state.fee_charged) : 0;
    const [updated] = await tx<Payout[]>`
      UPDATE payouts
         SET status = ${to},
             transfer_code = coalesce(${state.transfer_code ?? null}, transfer_code),
             fee_kobo = CASE WHEN ${fee}::bigint > 0 THEN ${fee}::bigint ELSE fee_kobo END,
             error = ${to === "done" ? null : (extra.error ?? payout.error)},
             done_at = CASE WHEN ${to} = 'done' THEN now() ELSE done_at END
       WHERE id = ${payout.id}
      RETURNING *
    `;
    if (to === "done") await onDone(tx, updated, actor);
    if (to === "failed") await onFailed(tx, updated, from, actor);
    if (to === "reversed") await onReversed(tx, updated, actor);
    if (to !== "created" && to !== "sending") await mirrorOnLoan(tx, updated);
    await audit(tx, actor, `payout_${to}`, "payouts", payout.id, {
      reference,
      from,
      amount: toNaira(payout.amount_kobo),
      loan_id: payout.loan_id,
      error: extra.error ?? undefined,
    });
    return { payout: updated, from, changed: true };
  });

  if (result?.changed) {
    await announcePayout(result.payout).catch((err) =>
      console.error(`[Payouts] ${reference} recorded, but a notification failed:`, err),
    );
  }
  return result?.payout ?? null;
}

/** Ledger lines for money that reached the member. */
async function arrivalLines(tx: Tx, p: Payout): Promise<Line[]> {
  const out = credit(acct.onTheWay, p.amount_kobo);
  if (p.purpose === "dividend")
    return [debit(acct.dividends(p.member_id), p.amount_kobo), out];
  if (p.purpose === "loan") {
    const [loan] = await tx<Row<"loans">[]>`SELECT * FROM loans WHERE id = ${p.loan_id}`;
    const owed = toKobo(Number(loan.balance));
    return [
      debit(acct.loan(loan.id), owed),
      out,
      credit(acct.unearned(loan.id), owed - p.amount_kobo),
    ];
  }
  const [request] = await tx<{ payload: { from: { account: string; kobo: number }[] } }[]>`
    SELECT payload FROM money_requests WHERE id = ${p.request_id}
  `;
  return [...request.payload.from.map((f) => debit(f.account, f.kobo)), out];
}

async function onDone(tx: Tx, p: Payout, actor: Actor): Promise<void> {
  if (p.purpose === "loan") {
    // The clock starts when the money arrives, so the dates signed for are
    // moved to match. Amounts do not change.
    const [loan] = await tx<
      Row<"loans">[]
    >`SELECT * FROM loans WHERE id = ${p.loan_id} FOR UPDATE`;
    const schedule = buildSchedule({
      principal: Number(loan.amount_approved),
      rate: Number(loan.interest_rate),
      tenureMonths: Number(loan.tenure_months),
    });
    await tx`DELETE FROM loan_installments WHERE loan_id = ${loan.id}`;
    await tx`
      INSERT INTO loan_installments ${tx(
        schedule.rows.map((r) => ({
          loan_id: loan.id,
          installment_no: r.installment_no,
          due_on: r.due_on,
          amount: r.amount,
        })),
      )}
    `;
    await tx`
      UPDATE loans
         SET status = 'disbursed', disbursed_at = now(), balance = ${schedule.total_repayable},
             first_installment_on = ${schedule.first_installment_on},
             due_date = ${schedule.final_installment_on}, updated_at = now()
       WHERE id = ${loan.id}
    `;
  }
  if (p.purpose === "dividend") {
    await tx`
      UPDATE dividends SET status = 'success'
       WHERE id = (SELECT dividend_id FROM dividend_items WHERE id = ${p.dividend_item_id})
    `;
  }
  await post(tx, {
    key: `payout-done:${p.id}`,
    kind: "payout_done",
    at: new Date(),
    actor,
    approvedBy: p.approved_by ?? undefined,
    details: { reference: p.reference, purpose: p.purpose },
    lines: [
      ...(await arrivalLines(tx, p)),
      debit(acct.transferFees, p.fee_kobo),
      credit(acct.paystack, p.fee_kobo),
    ],
  });
  if (p.purpose === "refund" && (await balanceOf(acct.owedBack(p.member_id), tx)) === 0) {
    await tx`
      UPDATE payment_cases
         SET status = 'closed', closed_at = now(), closed_by = 'system', resolution = 'Refunded'
       WHERE member_id = ${p.member_id} AND kind = 'owed_back' AND status = 'open'
    `;
  }
}

async function onFailed(tx: Tx, p: Payout, from: PayoutStatus, actor: Actor): Promise<void> {
  // Never claimed means the ledger never saw it leave.
  if (from !== "created") {
    await post(tx, {
      key: `payout-back:${p.id}`,
      kind: "payout_failed",
      at: new Date(),
      actor,
      details: { reference: p.reference },
      lines: [debit(acct.paystack, p.amount_kobo), credit(acct.onTheWay, p.amount_kobo)],
    });
  }
  if (p.purpose === "loan") {
    await tx`
      UPDATE loans SET status = 'disbursement_failed', updated_at = now()
       WHERE id = ${p.loan_id} AND status = 'approved'
    `;
  }
  if (p.purpose === "dividend") {
    await tx`
      UPDATE dividends SET status = 'failed'
       WHERE id = (SELECT dividend_id FROM dividend_items WHERE id = ${p.dividend_item_id})
    `;
  }
}

/** The bank sent the money back after it had arrived. */
async function onReversed(tx: Tx, p: Payout, actor: Actor): Promise<void> {
  const back: Line[] = [debit(acct.paystack, p.amount_kobo)];
  if (p.purpose === "loan") {
    const [loan] = await tx<
      Row<"loans">[]
    >`SELECT * FROM loans WHERE id = ${p.loan_id} FOR UPDATE`;
    const [{ repaid }] = await tx<{ repaid: number }[]>`
      SELECT coalesce(sum(paid_amount), 0) AS repaid FROM loan_installments WHERE loan_id = ${loan.id}
    `;
    if (loan.status === "disbursed" && repaid === 0) {
      const done = await linesOf(tx, `payout-done:${p.id}`);
      const loanLines = done.filter(
        (l) => l.account.startsWith("1100") || l.account.startsWith("2400"),
      );
      await post(tx, {
        key: `payout-back:${p.id}`,
        kind: "payout_reversed",
        at: new Date(),
        actor,
        details: { reference: p.reference },
        lines: [...back, ...flip(loanLines)],
      });
      await tx`
        UPDATE loans SET status = 'approved', disbursed_at = NULL, updated_at = now() WHERE id = ${loan.id}
      `;
    } else {
      await post(tx, {
        key: `payout-back:${p.id}`,
        kind: "payout_reversed",
        at: new Date(),
        actor,
        details: { reference: p.reference },
        lines: [...back, credit(acct.toSortOut, p.amount_kobo)],
      });
    }
  } else {
    const done = await linesOf(tx, `payout-done:${p.id}`);
    const given = done.filter((l) => l.debit > 0 && l.account !== acct.transferFees);
    await post(tx, {
      key: `payout-back:${p.id}`,
      kind: "payout_reversed",
      at: new Date(),
      actor,
      details: { reference: p.reference },
      lines: [...back, ...flip(given)],
    });
    if (p.purpose === "dividend") {
      await tx`
        UPDATE dividends SET status = 'failed'
         WHERE id = (SELECT dividend_id FROM dividend_items WHERE id = ${p.dividend_item_id})
      `;
    }
  }
  await openCase(tx, {
    key: `payout-reversed:${p.id}`,
    kind: "payout_problem",
    reason: "The bank sent this payout back after it had arrived.",
    reference: p.reference,
    memberId: p.member_id,
    loanId: p.loan_id,
    amountKobo: p.amount_kobo,
  });
}

/** Older screens read the transfer from the loan itself. */
async function mirrorOnLoan(tx: Tx, p: Payout): Promise<void> {
  if (p.purpose !== "loan") return;
  await tx`
    UPDATE loans
       SET paystack_transfer_ref = ${p.reference}, transfer_code = ${p.transfer_code},
           recipient_code = ${p.recipient_code}
     WHERE id = ${p.loan_id}
  `;
}

async function announcePayout(p: Payout): Promise<void> {
  const notify = NotificationService.getInstance();
  const amount = showNaira(p.amount_kobo);
  const url = p.loan_id ? `/loans/${p.loan_id}` : "/profile";
  const type =
    p.purpose === "loan" ? "loan" : p.purpose === "dividend" ? "dividend" : "contribution";

  if (p.status === "done") {
    const tail = p.bank_account.slice(-4);
    await notify.notify({
      userIds: [p.member_id],
      type,
      title: p.purpose === "loan" ? "Loan Disbursed" : "Money sent to you",
      body: `${amount} has been sent to your account (${p.bank_name ?? "your bank"}, ending ${tail}).`,
      data: {
        event: p.purpose === "loan" ? "loan_disbursed" : `${p.purpose}_paid`,
        loan_id: p.loan_id,
        amount_approved: toNaira(p.amount_kobo),
      },
      action: { label: "View Details", url },
      notifyAdmins: true,
    });
  } else if (p.status === "failed") {
    await notify.notify({
      userIds: p.purpose === "loan" ? [p.member_id] : [],
      type,
      title: p.purpose === "loan" ? "Loan Disbursement Failed" : "Payout failed",
      body:
        p.purpose === "loan"
          ? "Your loan could not be sent. Please check your bank details with the office."
          : `A payout of ${amount} failed. Nothing was sent.`,
      data: { event: "payout_failed", payout_id: p.id, loan_id: p.loan_id },
      action: { label: "View Details", url },
      notifyAdmins: true,
      pushAdmins: true,
    });
  } else if (p.status === "unknown" || p.status === "reversed") {
    await notify.notify({
      userIds: [],
      type,
      title: p.status === "unknown" ? "Payout not confirmed" : "Payout came back",
      body:
        p.status === "unknown"
          ? `Paystack did not confirm a payout of ${amount}. Do not send it again. It will be checked.`
          : `A payout of ${amount} was sent back by the bank.`,
      data: { event: `payout_${p.status}`, payout_id: p.id, loan_id: p.loan_id },
      notifyAdmins: true,
      pushAdmins: true,
    });
  }
}

// ---- Asking Paystack --------------------------------------------------------------

/** How long a payout Paystack has never heard of is left before it counts as failed. */
const NEVER_ARRIVED_MS = 30 * 60_000;
const NEVER_CLAIMED_MS = 10 * 60_000;

/** Ask Paystack what happened to a payout, and record the answer. Never sends. */
export async function checkPayout(id: string, actor: Actor): Promise<Payout> {
  const payout = await getPayout(id);
  if (!payout) throw new MoneyError(404, "payout_not_found", "Payout not found.");
  if (["failed", "reversed"].includes(payout.status)) return payout;
  if (payout.status === "created") {
    // Saved but never claimed: the server stopped half-way. Nothing was sent.
    if (Date.now() - new Date(payout.created_at).getTime() < NEVER_CLAIMED_MS) return payout;
    return (await applyTransfer(payout.reference, { status: "failed" }, actor, {
      error: "It was never sent",
    }))!;
  }

  let state: Partial<PaystackTransferState>;
  try {
    state = await paystack.verifyTransfer(payout.reference);
  } catch (err) {
    const age = Date.now() - new Date(payout.sending_at ?? payout.created_at).getTime();
    if (err instanceof PaystackError && err.notFound) {
      if (age < NEVER_ARRIVED_MS || payout.status === "done") return payout;
      return (await applyTransfer(payout.reference, { status: "failed" }, actor, {
        error: "Paystack never received it",
      }))!;
    }
    throw new MoneyError(
      503,
      "try_again",
      "Paystack could not be reached. Nothing was changed.",
    );
  }
  return (await applyTransfer(payout.reference, state, actor))!;
}

/** Confirm a payout with the code Paystack sent to the business phone. */
export async function confirmOtp(id: string, otp: string, actor: Actor): Promise<Payout> {
  const payout = await getPayout(id);
  if (!payout) throw new MoneyError(404, "payout_not_found", "Payout not found.");
  if (payout.status !== "otp" || !payout.transfer_code) {
    throw new MoneyError(
      409,
      "no_otp_needed",
      `This payout is '${payout.status}' and needs no code.`,
    );
  }
  const stopped = await payoutsStopped();
  if (stopped) throw new MoneyError(503, "payouts_stopped", stopped);

  try {
    const state = await paystack.finalizeTransfer({
      transfer_code: payout.transfer_code,
      otp,
    });
    return (await applyTransfer(payout.reference, state, actor))!;
  } catch (err) {
    // A wrong code does not end the transfer. Ask Paystack where it stands.
    const message = err instanceof Error ? err.message : "The code was not accepted";
    const state = await paystack.verifyTransfer(payout.reference).catch(() => null);
    if (!state || toStatus(state.status) === "otp") {
      throw new MoneyError(
        422,
        "otp_not_accepted",
        `${message}. Check the code and try again.`,
      );
    }
    return (await applyTransfer(payout.reference, state, actor, { error: message }))!;
  }
}

export async function resendOtp(id: string): Promise<Payout> {
  const payout = await getPayout(id);
  if (!payout) throw new MoneyError(404, "payout_not_found", "Payout not found.");
  if (payout.status !== "otp" || !payout.transfer_code) {
    throw new MoneyError(
      409,
      "no_otp_needed",
      `This payout is '${payout.status}' and needs no code.`,
    );
  }
  await paystack.resendTransferOtp(payout.transfer_code);
  return payout;
}

// ---- Loans ---------------------------------------------------------------------------

/** Everything that must be true before a loan is paid. Returns the account to pay. */
async function assertLoanPayable(
  tx: Tx,
  loan: Row<"loans"> & { applicant_bank_code: string | null; bank_override_by: string | null },
  payerId: string,
): Promise<BankAccount> {
  if (!["approved", "disbursement_failed"].includes(loan.status)) {
    throw new MoneyError(
      409,
      "wrong_status",
      `Loan must be in 'approved' status to disburse. Current status: ${loan.status}`,
    );
  }
  if (!loan.amount_approved || !loan.tenure_months || loan.interest_rate === null) {
    throw new MoneyError(422, "no_terms", "This loan has no approved terms to pay.");
  }
  if (loan.member_id === payerId) {
    throw new MoneyError(403, "own_loan", "You cannot pay out your own loan.");
  }

  const signatures = await tx<{ officer_id: string; officer_role: string }[]>`
    SELECT officer_id, officer_role FROM loan_approvals WHERE loan_id = ${loan.id} AND action = 'approve'
  `;
  const offices = new Set(signatures.map((s) => s.officer_role));
  const people = new Set(signatures.map((s) => s.officer_id));
  if (!offices.has("secretary") || !offices.has("president") || people.size < 2) {
    throw new MoneyError(
      409,
      "not_signed",
      "This loan needs the signatures of the secretary and the president, two different people.",
    );
  }
  if ((await getSettings(tx)).payer_must_not_sign && people.has(payerId)) {
    throw new MoneyError(
      403,
      "payer_signed",
      "You signed this loan, so someone else must pay it out.",
    );
  }

  // The account on the signed form, unless two officers agreed on another.
  if (loan.bank_override_by) {
    const [request] = await tx<{ payload: Omit<BankAccount, "account_name"> }[]>`
      SELECT payload FROM money_requests WHERE id = ${loan.bank_override_by} AND status = 'approved'
    `;
    const [member] = await tx<{ full_name: string }[]>`
      SELECT full_name FROM profiles WHERE id = ${loan.member_id}
    `;
    if (request) {
      return {
        account_name: member.full_name,
        bank_name: request.payload.bank_name,
        bank_account: request.payload.bank_account,
        bank_code: request.payload.bank_code,
      };
    }
  }

  const account = await memberBankAccount(loan.member_id, tx);
  if (
    account.bank_account !== loan.applicant_bank_account ||
    (loan.applicant_bank_code && account.bank_code !== loan.applicant_bank_code)
  ) {
    throw new MoneyError(
      409,
      "account_differs",
      "The member's bank account is not the one on the signed form. Two officers must agree on the account first.",
    );
  }

  let resolved: { account_name?: string };
  try {
    resolved = await paystack.resolveAccount(account.bank_account, account.bank_code);
  } catch (err) {
    throw new MoneyError(
      502,
      "account_not_checked",
      `The bank account could not be checked, so nothing was sent. ${err instanceof Error ? err.message : ""}`.trim(),
    );
  }
  if (!resolved.account_name || !namesMatch(resolved.account_name, account.account_name)) {
    throw new MoneyError(
      409,
      "name_differs",
      `The bank says this account belongs to "${resolved.account_name ?? "nobody"}", but the member is "${account.account_name}". Two officers must agree first.`,
    );
  }
  return account;
}

/** Pay out a signed loan. Two people pressing the button at once send one transfer. */
export async function payLoan(loanId: string, payerId: string): Promise<Payout> {
  const [terms] = await sql<{ amount_approved: number | null }[]>`
    SELECT amount_approved FROM loans WHERE id = ${loanId}
  `;
  await assertFunds(toKobo(Number(terms?.amount_approved ?? 0)));

  const payout = await sql.begin(async (tx) => {
    const [loan] = await tx<
      (Row<"loans"> & {
        applicant_bank_code: string | null;
        bank_override_by: string | null;
      })[]
    >`SELECT * FROM loans WHERE id = ${loanId} FOR UPDATE`;
    if (!loan) throw new MoneyError(404, "loan_not_found", "Loan not found");

    const [live] = await tx<Payout[]>`
      SELECT * FROM payouts WHERE loan_id = ${loanId} AND status NOT IN ('failed', 'reversed')
    `;
    if (live) {
      throw new MoneyError(
        409,
        "payout_in_progress",
        "A payout for this loan is already in progress.",
        {
          payout_id: live.id,
          payout_status: live.status,
        },
      );
    }
    const account = await assertLoanPayable(tx, loan, payerId);
    await assertNoOldTransfer(tx, loan);

    return createPayout(tx, {
      purpose: "loan",
      memberId: loan.member_id,
      loanId: loan.id,
      amountKobo: toKobo(Number(loan.amount_approved)),
      account,
      requestedBy: payerId,
    });
  });

  return sendPayout(payout.id, { kind: "user", id: payerId });
}

/** A transfer started before payouts were tracked must be known to have failed. */
async function assertNoOldTransfer(tx: Tx, loan: Row<"loans">): Promise<void> {
  if (!loan.paystack_transfer_ref) return;
  const [tracked] =
    await tx`SELECT 1 FROM payouts WHERE reference = ${loan.paystack_transfer_ref}`;
  if (tracked) return;
  try {
    const old = await paystack.verifyTransfer(loan.paystack_transfer_ref);
    if (["failed", "reversed"].includes(toStatus(old.status))) return;
    throw new MoneyError(
      409,
      "old_transfer",
      `An earlier transfer for this loan is '${old.status}' at Paystack. It must be sorted out first.`,
    );
  } catch (err) {
    if (err instanceof PaystackError && err.notFound) return;
    if (err instanceof MoneyError) throw err;
    throw new MoneyError(
      503,
      "try_again",
      "An earlier transfer could not be checked. Nothing was sent.",
    );
  }
}

/** The payout that matters for a loan: the one in progress, else the newest. */
export async function loanPayout(loanId: string): Promise<Payout | null> {
  const [row] = await sql<Payout[]>`
    SELECT * FROM payouts WHERE loan_id = ${loanId}
     ORDER BY (status IN ('failed', 'reversed')), created_at DESC LIMIT 1
  `;
  return row ?? null;
}
