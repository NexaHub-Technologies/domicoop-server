/**
 * Settling a payment: the one place where money from Paystack becomes a
 * contribution, a loan repayment or a registration fee.
 *
 * The app, the webhook and the nightly check all end up here. Calling it
 * twice for one payment is harmless. Money that cannot be placed is never
 * dropped and never guessed at: it is recorded as unmatched, for a person.
 */

import { sql, type Row, type Tx } from "@/lib/db";
import { paystack, PaystackError, type PaystackVerifyResponse } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";
import {
  audit,
  lockKey,
  MoneyError,
  openCase,
  REFERENCE,
  showNaira,
  toNaira,
  type Actor,
} from "@/services/money/core";
import { creditContribution, creditRepayment, type Received } from "@/services/money/credit";
import { type Intent } from "@/services/money/intents";
import { acct, credit, debit, findEntry, post, type Line } from "@/services/money/ledger";

/** A successful payment, as reported by Paystack. */
export interface Charge {
  reference: string;
  status: string;
  currency: string;
  amount: number;
  fees: number;
  channel: string | null;
  paidAt: string;
  email: string | null;
}

export function toCharge(data: Partial<PaystackVerifyResponse["data"]>): Charge {
  return {
    reference: String(data.reference ?? ""),
    status: String(data.status ?? ""),
    currency: String(data.currency ?? ""),
    amount: Number(data.amount),
    fees: Number(data.fees ?? 0),
    channel: data.channel ?? null,
    paidAt: data.paid_at ?? new Date().toISOString(),
    email: data.customer?.email?.trim().toLowerCase() ?? null,
  };
}

/** The money side of a charge: what reached Paystack, and what Paystack kept. */
export function received(charge: Charge): Line[] {
  const fees = Math.min(Math.max(0, charge.fees), charge.amount);
  return [debit(acct.paystack, charge.amount - fees), debit(acct.paystackFees, fees)];
}

const keyOf = (reference: string) => `charge:${reference}`;

type Outcome =
  | { kind: "already" }
  | { kind: "ignored" }
  | { kind: "contribution"; row: Row<"contributions"> }
  | {
      kind: "repayment";
      memberId: string;
      loanId: string;
      applied: number;
      owedBack: number;
      closed: boolean;
    }
  | { kind: "registration" }
  | { kind: "unmatched"; reason: string; memberId: string | null };

/** Keep money we cannot place, and ask a person to look. */
async function keepUnmatched(
  tx: Tx,
  charge: Charge,
  actor: Actor,
  reason: string,
  intent?: Intent,
): Promise<Outcome> {
  if (intent)
    await tx`UPDATE payment_intents SET status = 'mismatch', paid_at = now() WHERE id = ${intent.id}`;
  if (charge.currency === "NGN") {
    await post(tx, {
      key: keyOf(charge.reference),
      kind: "unmatched",
      at: charge.paidAt,
      actor,
      note: reason,
      details: { reference: charge.reference, email: charge.email },
      lines: [...received(charge), credit(acct.unmatched, charge.amount)],
    });
  }
  await openCase(tx, {
    key: `unmatched:${charge.reference}`,
    kind: "unmatched_payment",
    reason,
    reference: charge.reference,
    memberId: intent?.member_id,
    loanId: intent?.loan_id,
    amountKobo: charge.amount,
    details: {
      email: charge.email,
      currency: charge.currency,
      fees_kobo: charge.fees,
      channel: charge.channel,
      paid_at: charge.paidAt,
      ...(intent && { expected_kobo: Number(intent.amount_kobo), purpose: intent.purpose }),
    },
  });
  await audit(tx, actor, "payment_unmatched", "payment_cases", null, {
    reference: charge.reference,
    amount: toNaira(charge.amount),
    reason,
  });
  return { kind: "unmatched", reason, memberId: intent?.member_id ?? null };
}

/** Record a successful charge. Safe to call any number of times. */
export async function settleCharge(charge: Charge, actor: Actor): Promise<Outcome> {
  if (charge.status !== "success" || !charge.reference) return { kind: "ignored" };
  if (!Number.isSafeInteger(charge.amount) || charge.amount <= 0) return { kind: "ignored" };

  const outcome = await sql.begin(async (tx): Promise<Outcome> => {
    await lockKey(tx, keyOf(charge.reference));

    const [intent] = await tx<Intent[]>`
      SELECT * FROM payment_intents WHERE reference = ${charge.reference} FOR UPDATE
    `;
    if (intent && intent.status !== "open") return { kind: "already" };

    const [known] =
      await tx`SELECT 1 FROM transactions WHERE paystack_ref = ${charge.reference}`;
    if (known || (await findEntry(tx, keyOf(charge.reference)))) return { kind: "already" };
    const [seen] = await tx`
      SELECT 1 FROM payment_cases WHERE case_key = ${`unmatched:${charge.reference}`}
    `;
    if (seen) return { kind: "already" };

    if (charge.currency !== "NGN") {
      return keepUnmatched(
        tx,
        charge,
        actor,
        `Paid in ${charge.currency}, not naira.`,
        intent,
      );
    }
    if (!intent) {
      return keepUnmatched(tx, charge, actor, "We were not expecting this payment.");
    }
    if (charge.amount !== Number(intent.amount_kobo)) {
      return keepUnmatched(
        tx,
        charge,
        actor,
        `Paid ${showNaira(charge.amount)}, but ${showNaira(Number(intent.amount_kobo))} was expected.`,
        intent,
      );
    }
    if (charge.email && charge.email !== intent.email.toLowerCase()) {
      return keepUnmatched(tx, charge, actor, "Paid from a different email address.", intent);
    }
    if (intent.member_id) {
      // Locked, so the account cannot close between this check and the credit.
      const [member] = await tx<{ status: string }[]>`
        SELECT status FROM profiles WHERE id = ${intent.member_id} FOR NO KEY UPDATE
      `;
      if (member.status === "suspended" && intent.purpose === "contribution") {
        return keepUnmatched(tx, charge, actor, "The member is suspended.", intent);
      }
      if (member.status === "closed") {
        return keepUnmatched(tx, charge, actor, "The member's account is closed.", intent);
      }
    }

    const common: Received = {
      reference: charge.reference,
      key: keyOf(charge.reference),
      amountKobo: charge.amount,
      from: received(charge),
      paidAt: charge.paidAt,
      channel: charge.channel,
      actor,
      metadata: { source: actor.kind, fees_kobo: charge.fees, intent_id: intent.id },
    };
    await tx`UPDATE payment_intents SET status = 'paid', paid_at = now() WHERE id = ${intent.id}`;

    if (intent.purpose === "contribution") {
      const row = await creditContribution(tx, common, {
        memberId: intent.member_id!,
        month: intent.month!,
        notes: (intent.details.notes as string | undefined) ?? null,
      });
      return { kind: "contribution", row };
    }
    if (intent.purpose === "loan_repayment") {
      const r = await creditRepayment(tx, common, { loanId: intent.loan_id! });
      return {
        kind: "repayment",
        memberId: r.memberId,
        loanId: r.loanId,
        applied: r.appliedKobo,
        owedBack: r.owedBackKobo,
        closed: r.appliedKobo > 0 && r.status === "closed",
      };
    }
    // Registration: there is no account yet. Hold the money until there is.
    await post(tx, {
      key: common.key,
      kind: "registration_received",
      at: charge.paidAt,
      actor,
      details: { reference: charge.reference, email: charge.email },
      lines: [...common.from, credit(acct.unmatched, charge.amount)],
    });
    await audit(tx, actor, "registration_payment_received", "payment_intents", intent.id, {
      reference: charge.reference,
      amount: toNaira(charge.amount),
    });
    return { kind: "registration" };
  });

  await announce(charge, outcome).catch((err) =>
    console.error(`[Payments] ${charge.reference} settled, but a notification failed:`, err),
  );
  return outcome;
}

async function announce(charge: Charge, outcome: Outcome): Promise<void> {
  const notify = NotificationService.getInstance();
  const amount = showNaira(charge.amount);

  if (outcome.kind === "contribution") {
    await notify.notify({
      userIds: [outcome.row.member_id],
      type: "contribution",
      title: "Contribution Received",
      body: `Your contribution of ${amount} for ${outcome.row.month} has been recorded.`,
      data: {
        event: "contribution_recorded",
        contribution_id: outcome.row.id,
        amount: toNaira(charge.amount),
        month: outcome.row.month,
      },
      action: { label: "View Contributions", url: "/contributions" },
      notifyAdmins: true,
    });
  } else if (outcome.kind === "repayment") {
    await notify.notify({
      userIds: [outcome.memberId],
      type: "loan",
      title: "Loan Repayment Successful",
      body:
        outcome.owedBack > 0
          ? `${amount} received. ${showNaira(outcome.applied)} went to your loan and ${showNaira(outcome.owedBack)} is owed back to you.`
          : `${amount} has been processed successfully.`,
      data: {
        event: "loan_repayment",
        loan_id: outcome.loanId,
        reference: charge.reference,
        amount: toNaira(charge.amount),
      },
      action: { label: "View Details", url: `/loans/${outcome.loanId}` },
      notifyAdmins: true,
    });
    if (outcome.closed) await announceLoanClosed(outcome.loanId);
  } else if (outcome.kind === "unmatched") {
    await notify.notify({
      userIds: outcome.memberId ? [outcome.memberId] : [],
      type: "contribution",
      title: "Payment needs checking",
      body: outcome.memberId
        ? `We received ${amount} and are checking it. Your money is safe.`
        : `A payment of ${amount} could not be matched. ${outcome.reason}`,
      data: { event: "payment_unmatched", reference: charge.reference },
      notifyAdmins: true,
      pushAdmins: true,
    });
  }
}

/** The paper bond is cancelled by the secretary and the president. Tell them it is time. */
export async function announceLoanClosed(loanId: string): Promise<void> {
  await NotificationService.getInstance().notify({
    userIds: [],
    type: "loan",
    title: "Loan fully repaid — bond awaiting cancellation",
    body: "A loan has been repaid in full. The Secretary and President need to sign the bond cancellation.",
    data: { event: "loan_bond_awaiting_cancellation", loan_id: loanId },
    notifyAdmins: true,
    pushAdmins: true,
  });
}

// ---- Asked for by the app ----------------------------------------------------

export interface SettledPayment {
  reference: string;
  purpose: Intent["purpose"];
  /** True when an earlier call (often the webhook) had already recorded it. */
  already: boolean;
  /** False when the money arrived but has to be checked by a person. */
  credited: boolean;
  amount: number;
  contribution?: Row<"contributions">;
  loan?: { id: string; balance: number; status: string };
}

/** Ask Paystack about one of our own references, then record the answer. */
export async function verifyAndSettle(
  intent: Intent,
  actor: Actor,
): Promise<{ already: boolean }> {
  if (intent.status !== "open") return { already: true };

  let data: PaystackVerifyResponse["data"];
  try {
    data = await paystack.verifyTransaction(intent.reference);
  } catch (err) {
    if (err instanceof PaystackError && err.definite) {
      throw new MoneyError(404, "reference_not_found", "Paystack has not seen this payment.");
    }
    throw new MoneyError(
      503,
      "try_again",
      "We could not reach Paystack to check this payment. If you were charged, your money is safe. Try again in a minute.",
    );
  }

  // A reply about anything else is not proof of this payment.
  if (data?.reference !== intent.reference) {
    throw new MoneyError(404, "reference_not_found", "Paystack has not seen this payment.");
  }
  if (data.status !== "success") {
    throw new MoneyError(
      402,
      "payment_not_successful",
      "This payment has not been completed.",
      {
        status: data.status,
      },
    );
  }
  const outcome = await settleCharge(toCharge(data), actor);
  return { already: outcome.kind === "already" };
}

/**
 * Check a payment for the member who made it. A reference that is not theirs
 * looks exactly like one that does not exist.
 */
export async function verifyForMember(
  memberId: string,
  reference: string,
  expect?: { purpose: Intent["purpose"]; loanId?: string },
): Promise<SettledPayment> {
  const notFound = () =>
    new MoneyError(404, "reference_not_found", "We have no payment with that reference.");
  if (!REFERENCE.test(reference)) throw notFound();

  const [intent] = await sql<Intent[]>`
    SELECT * FROM payment_intents WHERE reference = ${reference} AND member_id = ${memberId}
  `;
  if (!intent || intent.purpose === "registration") throw notFound();
  if (expect && expect.purpose !== intent.purpose) throw notFound();
  if (expect?.loanId && expect.loanId !== intent.loan_id) throw notFound();

  const { already } = await verifyAndSettle(intent, { kind: "user", id: memberId });

  const [now] = await sql<Intent[]>`SELECT * FROM payment_intents WHERE id = ${intent.id}`;
  const [contribution] = await sql<Row<"contributions">[]>`
    SELECT * FROM contributions WHERE transaction_ref = ${reference} AND member_id = ${memberId}
  `;
  const [loan] = intent.loan_id
    ? await sql<{ id: string; balance: number; status: string }[]>`
        SELECT id, balance, status FROM loans WHERE id = ${intent.loan_id}
      `
    : [];
  return {
    reference,
    purpose: intent.purpose,
    already,
    credited: now.status === "paid" || now.status === "used",
    amount: toNaira(Number(intent.amount_kobo)),
    contribution,
    loan,
  };
}
