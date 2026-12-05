/**
 * Messages from Paystack (webhooks). Each is saved before it is acted on, so
 * a crash or a database fault never loses one: Paystack retries what we did
 * not accept, and the nightly job retries what we accepted but did not finish.
 */

import { sql, type Tx } from "@/lib/db";
import type { PaystackTransferState } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";
import { audit, openCase, showNaira, type Actor } from "@/services/money/core";
import { acct, credit, debit, post } from "@/services/money/ledger";
import { applyTransfer } from "@/services/money/payouts";
import { settleCharge, toCharge } from "@/services/money/settle";
import { refundArrived, refundFailed } from "@/services/money/unmatched";

const WEBHOOK: Actor = { kind: "webhook" };

interface StoredEvent {
  id: string;
  event_type: string;
  payload: { event: string; data: Record<string, any> };
  processed_at: string | null;
}

/** Something in the message that stays the same when Paystack sends it again. */
function providerId(type: string, data: Record<string, any>): string {
  const id = data.id ?? data.refund_reference ?? data.transaction_reference ?? data.reference;
  // One refund or dispute has several messages as its status changes.
  return [id ?? crypto.randomUUID(), type.startsWith("charge.dispute") ? data.status : null]
    .filter(Boolean)
    .join(":");
}

/** Save a message. Returns its id. The same message saves once. */
export async function saveEvent(payload: {
  event: string;
  data: Record<string, any>;
}): Promise<string> {
  const data = payload.data ?? {};
  const reference =
    data.reference ?? data.transaction_reference ?? data.transaction?.reference ?? null;
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO payment_events (event_type, provider_id, reference, payload)
    VALUES (${payload.event}, ${providerId(payload.event, data)}, ${reference}, ${sql.json(payload as never)})
    ON CONFLICT (event_type, provider_id) DO UPDATE SET reference = payment_events.reference
    RETURNING id
  `;
  return row.id;
}

/** Act on a saved message. True when it is finished. */
export async function processEvent(id: string): Promise<boolean> {
  const [event] = await sql<StoredEvent[]>`
    SELECT id, event_type, payload, processed_at FROM payment_events WHERE id = ${id}
  `;
  if (!event || event.processed_at) return true;
  try {
    await handle(event.event_type, event.payload.data ?? {});
    await sql`
      UPDATE payment_events SET processed_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = ${id}
    `;
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Webhook] ${event.event_type} ${id} failed:`, message);
    await sql`
      UPDATE payment_events SET attempts = attempts + 1, last_error = ${message} WHERE id = ${id}
    `.catch(() => {});
    return false;
  }
}

async function handle(type: string, data: Record<string, any>): Promise<void> {
  if (type === "charge.success") {
    await settleCharge(toCharge(data), WEBHOOK);
  } else if (type.startsWith("transfer.")) {
    await transferEvent(data);
  } else if (type.startsWith("refund.")) {
    await refundEvent(type, data);
  } else if (type.startsWith("charge.dispute.")) {
    await disputeEvent(type, data);
  }
  // Anything else is kept, and needs nothing.
}

async function transferEvent(data: Record<string, any>): Promise<void> {
  const reference = String(data.reference ?? "");
  const payout = await applyTransfer(
    reference,
    data as Partial<PaystackTransferState>,
    WEBHOOK,
  );
  if (payout) return;
  // Money left our Paystack account and we did not send it.
  await openCase(sql, {
    key: `unknown-transfer:${reference || data.id}`,
    kind: "payout_problem",
    reason: "Paystack reported a transfer that this system did not make.",
    reference,
    amountKobo: Number(data.amount) || null,
    details: { status: data.status, transfer_code: data.transfer_code },
  });
  await tellAdmins(
    "Unknown transfer",
    `Paystack reported a transfer of ${showNaira(Number(data.amount) || 0)} that this system did not make.`,
  );
}

/** Where a payment stands with us: whose it is and whether it was credited. */
async function paymentOf(tx: Tx, reference: string) {
  const [credited] = await tx<{ member_id: string; loan_id: string | null; status: string }[]>`
    SELECT member_id, loan_id, status FROM transactions WHERE paystack_ref = ${reference}
  `;
  return credited ?? null;
}

async function refundEvent(type: string, data: Record<string, any>): Promise<void> {
  const reference = String(data.transaction_reference ?? data.transaction?.reference ?? "");
  const id = String(data.refund_reference ?? data.id ?? reference);
  const amount = Number(data.amount);
  if (!reference || !Number.isSafeInteger(amount) || amount <= 0) return;

  if (type === "refund.failed") {
    await sql.begin(async (tx) => {
      await refundFailed(tx, { id, reference, amountKobo: amount, actor: WEBHOOK });
      await openCase(tx, {
        key: `refund-failed:${id}`,
        kind: "refund",
        reason: "Paystack could not complete a refund. The money is still with us.",
        reference,
        amountKobo: amount,
      });
    });
    return;
  }
  if (type !== "refund.processed") return;

  const credited = await sql.begin(async (tx) => {
    await post(tx, {
      key: `money-back:${id}`,
      kind: "refund_processed",
      at: new Date(),
      actor: WEBHOOK,
      details: { refunded: reference },
      lines: [debit(acct.toSortOut, amount), credit(acct.paystack, amount)],
    });
    await audit(tx, WEBHOOK, "refund_processed", "payment_events", null, {
      reference,
      amount: amount / 100,
    });

    const payment = await paymentOf(tx, reference);
    if (payment?.status === "success") {
      await openCase(tx, {
        key: `refund-credited:${reference}`,
        kind: "refund",
        reason:
          "Paystack sent this payment back to the payer, but the member still has credit for it. Reverse the payment.",
        reference,
        memberId: payment.member_id,
        loanId: payment.loan_id,
        amountKobo: amount,
      });
      return true;
    }
    await refundArrived(tx, reference, WEBHOOK);
    return false;
  });
  if (credited) {
    await tellAdmins(
      "A payment was refunded",
      `${showNaira(amount)} was sent back to a payer. The member's credit must be reversed.`,
    );
  }
}

async function disputeEvent(type: string, data: Record<string, any>): Promise<void> {
  const reference = String(data.transaction?.reference ?? data.transaction_reference ?? "");
  const amount = Number(data.refund_amount ?? data.transaction?.amount ?? 0) || null;
  await sql.begin(async (tx) => {
    const payment = reference ? await paymentOf(tx, reference) : null;
    await openCase(tx, {
      key: `dispute:${data.id ?? reference}`,
      kind: "dispute",
      reason:
        "The payer told their bank this payment was wrong. Answer it in Paystack before the deadline.",
      reference,
      memberId: payment?.member_id,
      loanId: payment?.loan_id,
      amountKobo: amount,
      details: { status: data.status, due_at: data.due_at ?? data.dueAt, message: type },
    });
    await tx`
      UPDATE payment_cases
         SET details = details || ${tx.json({ status: data.status ?? null, resolution: data.resolution ?? null } as never)}
       WHERE case_key = ${`dispute:${data.id ?? reference}`}
    `;
    await audit(tx, WEBHOOK, type.replaceAll(".", "_"), "payment_cases", null, {
      reference,
      status: data.status,
    });
  });
  if (type === "charge.dispute.create") {
    await tellAdmins(
      "A payment is disputed",
      "A payer has disputed a payment. Answer it in Paystack.",
    );
  }
}

async function tellAdmins(title: string, body: string): Promise<void> {
  await NotificationService.getInstance()
    .notify({
      userIds: [],
      type: "security",
      title,
      body,
      data: { event: "money_alert" },
      notifyAdmins: true,
      pushAdmins: true,
    })
    .catch((err) => console.error("[Webhook] Could not notify admins:", err));
}

/** Try unfinished messages again. Used by the nightly job and the admin screen. */
export async function retryEvents(limit = 100): Promise<{ done: number; failed: number }> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM payment_events WHERE processed_at IS NULL ORDER BY received_at LIMIT ${limit}
  `;
  let done = 0;
  for (const row of rows) if (await processEvent(row.id)) done += 1;
  return { done, failed: rows.length - done };
}
