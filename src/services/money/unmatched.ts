/**
 * Money we received but could not place. It waits in account 2100, with an
 * open case, until it is placed on a member or sent back to the payer.
 *
 * The ledger knows how much of each payment is still waiting. The case always
 * follows it: open while anything is left, closed when nothing is.
 */

import type { Tx } from "@/lib/db";
import { lockKey, type Actor } from "@/services/money/core";
import { acct, credit, debit, post } from "@/services/money/ledger";

/** How much of a payment is still waiting, in kobo. */
export async function heldFor(tx: Tx, reference: string): Promise<number> {
  const [{ held }] = await tx<{ held: number }[]>`
    SELECT coalesce(sum(l.credit_kobo - l.debit_kobo), 0)::bigint AS held
      FROM ledger_entries e
      JOIN ledger_lines l ON l.entry_id = e.id
      JOIN ledger_accounts a ON a.id = l.account_id
     WHERE e.details->>'reference' = ${reference} AND a.code = ${acct.unmatched}
  `;
  return Number(held);
}

/** Make the case say what the ledger says. */
export async function syncCase(
  tx: Tx,
  reference: string,
  by: string,
  how: string,
): Promise<void> {
  const held = await heldFor(tx, reference);
  const key = `unmatched:${reference}`;
  if (held > 0) {
    const [intent] = await tx<{ email: string; paid_at: string; member_id: string | null }[]>`
      SELECT email, paid_at, member_id FROM payment_intents WHERE reference = ${reference}
    `;
    await tx`
      INSERT INTO payment_cases (case_key, kind, reason, reference, member_id, amount_kobo, details)
      VALUES (${key}, 'unmatched_payment', ${how}, ${reference}, ${intent?.member_id ?? null}, ${held},
              ${tx.json({ currency: "NGN", email: intent?.email ?? null, paid_at: intent?.paid_at ?? new Date().toISOString() })})
      ON CONFLICT (case_key) DO UPDATE
         SET status = 'open', amount_kobo = ${held}, closed_at = NULL, closed_by = NULL, resolution = NULL
    `;
  } else {
    await tx`
      UPDATE payment_cases
         SET status = 'closed', closed_at = now(), closed_by = ${by}, resolution = ${how}
       WHERE case_key = ${key} AND status = 'open'
    `;
  }
  // A registration payment dealt with by hand can no longer open an account.
  await tx`
    UPDATE payment_intents SET status = 'mismatch'
     WHERE reference = ${reference} AND purpose = 'registration' AND status = 'paid'
  `;
}

/** What we asked Paystack to send back and what it has sent back, for one payment. */
async function refundTotals(tx: Tx, reference: string) {
  const [row] = await tx<{ tries: number; waiting: number; sent: number }[]>`
    SELECT count(*) FILTER (WHERE e.kind = 'refund_started')::int AS tries,
           coalesce(sum(l.credit_kobo - l.debit_kobo)
                      FILTER (WHERE e.kind IN ('refund_started', 'refund_failed')), 0)::bigint AS waiting,
           coalesce(sum(l.debit_kobo) FILTER (WHERE e.kind = 'refund_processed'), 0)::bigint AS sent
      FROM ledger_entries e
      JOIN ledger_lines l ON l.entry_id = e.id
      JOIN ledger_accounts a ON a.id = l.account_id AND a.code = ${acct.toSortOut}
     WHERE e.details->>'reference' = ${reference}
        OR e.details->>'refunded' = ${reference}
  `;
  return { tries: row.tries, unanswered: Number(row.waiting) - Number(row.sent) };
}

/** Set money aside to go back to the payer. */
export async function startRefund(
  tx: Tx,
  input: { reference: string; amountKobo: number; actor: Actor; approvedBy?: string },
): Promise<void> {
  await lockKey(tx, `refund:${input.reference}`);
  const { tries } = await refundTotals(tx, input.reference);
  await post(tx, {
    key: `refund-start:${input.reference}:${tries + 1}`,
    kind: "refund_started",
    at: new Date(),
    actor: input.actor,
    approvedBy: input.approvedBy,
    details: { reference: input.reference },
    lines: [debit(acct.unmatched, input.amountKobo), credit(acct.toSortOut, input.amountKobo)],
  });
  await syncCase(tx, input.reference, "refund", "Sent back to the payer");
}

/** Paystack refused, or could not finish. The money waits again. */
export async function refundFailed(
  tx: Tx,
  input: { id: string; reference: string; amountKobo: number; actor: Actor },
): Promise<void> {
  await lockKey(tx, `refund:${input.reference}`);
  const { unanswered } = await refundTotals(tx, input.reference);
  if (unanswered < input.amountKobo) return;
  await post(tx, {
    key: `refund-back:${input.id}`,
    kind: "refund_failed",
    at: new Date(),
    actor: input.actor,
    details: { reference: input.reference },
    lines: [debit(acct.toSortOut, input.amountKobo), credit(acct.unmatched, input.amountKobo)],
  });
  await syncCase(tx, input.reference, "refund", "Paystack could not send this back.");
}

/**
 * Paystack sent money back. If nobody asked for it here (it was done on
 * Paystack's own website), take it out of what is waiting.
 */
export async function refundArrived(tx: Tx, reference: string, actor: Actor): Promise<void> {
  await lockKey(tx, `refund:${reference}`);
  const { unanswered } = await refundTotals(tx, reference);
  const held = await heldFor(tx, reference);
  const unasked = Math.min(-unanswered, held);
  if (unasked > 0) await startRefund(tx, { reference, amountKobo: unasked, actor });
}
