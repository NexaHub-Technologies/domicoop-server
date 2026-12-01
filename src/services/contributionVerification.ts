import { isUniqueViolation, sql, type Row } from "@/lib/db";
import { paystack } from "@/lib/paystack";
import { writeAuditLog } from "@/utils/audit";
import { allocateContribution, MIN_CONTRIBUTION } from "@/services/contributionAllocation";
import { NotificationService } from "@/services/notificationService";

const notificationService = NotificationService.getInstance();

export enum VerificationResult {
  Verified = "verified",
  AlreadyProcessed = "already_processed",
  ReferenceNotFound = "reference_not_found",
  PaymentNotSuccessful = "payment_not_successful",
  UnsupportedCurrency = "unsupported_currency",
  BelowMinimum = "below_minimum",
}

export interface VerificationInput {
  reference: string;
  year: number;
  month: string;
  member_no?: string;
  member_email?: string;
  notes?: string;
}

export interface VerificationResponse {
  result: VerificationResult;
  contribution?: unknown;
  message?: string;
  paystack_status?: string;
  currency?: string;
  amount?: number;
}

/**
 * Server-side Paystack verification for a member-initiated contribution:
 * the client sends only the transaction reference; amount and status come
 * from Paystack, never from the client.
 */
export async function verifyContributionPayment(
  userId: string,
  input: VerificationInput,
): Promise<VerificationResponse> {
  const reference = input.reference;

  // Idempotency pre-check (unique index on transaction_ref backs this up)
  const [existing] = await sql<Row<"contributions">[]>`
    SELECT * FROM contributions WHERE transaction_ref = ${reference}
  `;
  if (existing) {
    return { result: VerificationResult.AlreadyProcessed, contribution: existing };
  }

  let tx;
  try {
    tx = await paystack.verifyTransaction(reference);
  } catch (err) {
    return {
      result: VerificationResult.ReferenceNotFound,
      message: err instanceof Error ? err.message : "Verification failed",
    };
  }

  if (tx.status !== "success") {
    return { result: VerificationResult.PaymentNotSuccessful, paystack_status: tx.status };
  }
  if (tx.currency !== "NGN") {
    return { result: VerificationResult.UnsupportedCurrency, currency: tx.currency };
  }

  const amountNaira = tx.amount / 100;
  // Reject below-minimum payments before any DB write so we neither orphan a
  // transaction row nor build a broken allocation (see docs/currency-contract.md).
  if (amountNaira < MIN_CONTRIBUTION) {
    return { result: VerificationResult.BelowMinimum, amount: amountNaira };
  }

  const allocation = allocateContribution(amountNaira);

  // The ledger row, the contribution and the link between them commit
  // together, so a failure part-way leaves nothing behind and the member can
  // retry the same reference. transactions.paystack_ref is UNIQUE: a
  // concurrent or replayed verify waits on the first one's insert, then loses
  // here and returns the contribution the winner wrote.
  let contribution: Row<"contributions">;
  try {
    contribution = await sql.begin(async (db) => {
      await db`
        INSERT INTO transactions ${db({
          paystack_ref: reference,
          member_id: userId,
          amount: tx.amount,
          type: "contribution",
          status: "success",
          channel: tx.channel ?? null,
          metadata: db.json({
            gateway_response: tx.gateway_response ?? null,
            paid_at: tx.paid_at ?? null,
            verified_at: new Date().toISOString(),
          }),
        })}
      `;

      const [row] = await db<Row<"contributions">[]>`
        INSERT INTO contributions ${db({
          member_id: userId,
          amount: amountNaira,
          shares: allocation.shares,
          social: allocation.social,
          savings: allocation.savings,
          deposit: allocation.deposit,
          year: input.year,
          month: input.month,
          transaction_ref: reference,
          member_no: input.member_no ?? null,
          member_email: input.member_email ?? null,
          payment_method: tx.channel ?? null,
          payment_status: "success",
          notes: input.notes ?? null,
        })}
        RETURNING *
      `;

      await db`UPDATE transactions SET contribution_id = ${row.id} WHERE paystack_ref = ${reference}`;
      return row;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const [winner] = await sql<Row<"contributions">[]>`
        SELECT * FROM contributions WHERE transaction_ref = ${reference}
      `;
      return { result: VerificationResult.AlreadyProcessed, contribution: winner ?? null };
    }
    throw new Error(`Failed to record contribution: ${(error as Error).message}`);
  }

  await writeAuditLog({
    actor_id: userId,
    action: "contribution_verified",
    entity: "contributions",
    entity_id: contribution.id,
    metadata: { paystack_ref: reference, amount: amountNaira, channel: tx.channel },
  });

  await notificationService.notify({
    userIds: [userId],
    type: "contribution",
    title: "Contribution Received",
    body: `Your contribution of ₦${amountNaira.toLocaleString()} for ${input.month} has been recorded.`,
    data: {
      event: "contribution_recorded",
      contribution_id: contribution.id,
      amount: amountNaira,
      month: input.month,
    },
    action: { label: "View Contributions", url: "/contributions" },
    notifyAdmins: true,
  });

  return { result: VerificationResult.Verified, contribution };
}
