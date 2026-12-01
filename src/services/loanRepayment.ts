import { isUniqueViolation, sql } from "@/lib/db";
import { paystack } from "@/lib/paystack";
import { NotificationService } from "@/services/notificationService";

export enum RepaymentResult {
  Success = "success",
  AlreadyProcessed = "already_processed",
  LoanNotFound = "loan_not_found",
  ReferenceNotFound = "reference_not_found",
  PaymentNotSuccessful = "payment_not_successful",
  UnsupportedCurrency = "unsupported_currency",
}

export interface RepaymentResponse {
  result: RepaymentResult;
  loan_id?: string;
  amount_paid?: number;
  remaining_balance?: number;
  loan_status?: string;
  message?: string;
  paystack_status?: string;
  currency?: string;
}

/**
 * Verify a Paystack payment server-side and apply it to the loan. The
 * client sends only the transaction reference; amount and status come
 * from Paystack, never from the client.
 */
export async function processLoanRepayment(
  loanId: string,
  memberId: string,
  reference: string,
): Promise<RepaymentResponse> {
  const [loan] = await sql<{ id: string; member_id: string; balance: number; status: string }[]>`
    SELECT id, member_id, balance, status
      FROM loans
     WHERE id = ${loanId} AND member_id = ${memberId}
  `;

  if (!loan) {
    return { result: RepaymentResult.LoanNotFound };
  }

  let tx;
  try {
    tx = await paystack.verifyTransaction(reference);
  } catch (err) {
    return {
      result: RepaymentResult.ReferenceNotFound,
      message: err instanceof Error ? err.message : "Verification failed",
    };
  }

  if (tx.status !== "success") {
    return { result: RepaymentResult.PaymentNotSuccessful, paystack_status: tx.status };
  }
  if (tx.currency !== "NGN") {
    return { result: RepaymentResult.UnsupportedCurrency, currency: tx.currency };
  }

  const amount = tx.amount / 100;

  // The ledger row and the balance change commit together. paystack_ref is
  // UNIQUE, so a replayed reference fails on the insert and cannot
  // double-credit. The balance is decremented in SQL rather than written back
  // from the value read above, so two different payments landing at once
  // both count.
  let updated: { balance: number; status: string };
  try {
    updated = await sql.begin(async (db) => {
      await db`
        INSERT INTO transactions ${db({
          paystack_ref: tx.reference,
          member_id: memberId,
          amount: tx.amount,
          type: "loan_repayment",
          status: "success",
          channel: tx.channel ?? null,
          loan_id: loanId,
          metadata: db.json({
            gateway_response: tx.gateway_response ?? null,
            paid_at: tx.paid_at ?? null,
            verified_at: new Date().toISOString(),
          }),
        })}
      `;

      const [row] = await db<{ balance: number; status: string }[]>`
        UPDATE loans
           SET balance = GREATEST(0, balance - ${amount}),
               status = CASE WHEN balance - ${amount} <= 0 THEN 'closed' ELSE 'repaying' END,
               updated_at = now()
         WHERE id = ${loanId}
        RETURNING balance, status
      `;
      return row;
    });
  } catch (error) {
    if (isUniqueViolation(error, "transactions_paystack_ref_key")) {
      return {
        result: RepaymentResult.AlreadyProcessed,
        loan_id: loanId,
        remaining_balance: Number(loan.balance),
        loan_status: loan.status,
      };
    }
    throw new Error(`Failed to record repayment: ${(error as Error).message}`);
  }

  const newBalance = Number(updated.balance);
  const newStatus = updated.status;

  // Settle the schedule the borrower signed on Part A item 8. Applied oldest
  // first: a payment clears the earliest outstanding installment, which is what
  // "equal installments commencing [month]" means on the bond.
  //
  // Best-effort — the money is already recorded against the loan balance, which
  // is what governs closure. A schedule that drifts is a reporting problem, not
  // a financial one, so it is logged rather than allowed to fail a repayment.
  try {
    await applyToSchedule(loanId, amount);
  } catch (err) {
    console.error(`[Repayment] Could not update the schedule for loan ${loanId}:`, err);
  }

  if (newStatus === "closed") {
    // The bond is cancelled by the Secretary and the President, not
    // automatically — the paper deed has two signature lines for it. Tell them
    // there is something to sign.
    try {
      await NotificationService.getInstance().notify({
        userIds: [],
        type: "loan",
        title: "Loan fully repaid — bond awaiting cancellation",
        body: `A loan has been repaid in full. The Secretary and President need to sign the bond cancellation.`,
        data: { event: "loan_bond_awaiting_cancellation", loan_id: loanId },
        notifyAdmins: true,
        pushAdmins: true,
      });
    } catch (err) {
      console.error(`[Repayment] Could not notify officers for loan ${loanId}:`, err);
    }
  }

  await NotificationService.getInstance().notify({
    userIds: [memberId],
    type: "loan",
    title: "Loan Repayment Successful",
    body: `₦${amount.toLocaleString()} has been processed successfully.`,
    data: {
      event: "loan_repayment",
      loan_id: loanId,
      reference: tx.reference,
      amount: amount,
    },
    action: { label: "View Details", url: `/loans/${loanId}` },
    notifyAdmins: true,
  });

  return {
    result: RepaymentResult.Success,
    loan_id: loanId,
    amount_paid: amount,
    remaining_balance: newBalance,
    loan_status: newStatus,
  };
}

/**
 * Credit a payment against the outstanding installments, oldest first.
 *
 * A payment may span more than one installment (or fall short of one), so this
 * walks the schedule rather than assuming a 1:1 match between payments and
 * rows.
 */
async function applyToSchedule(loanId: string, amountNaira: number): Promise<void> {
  const rows = await sql<{ id: string; amount: number; paid_amount: number; status: string }[]>`
    SELECT id, amount, paid_amount, status
      FROM loan_installments
     WHERE loan_id = ${loanId} AND status <> 'paid'
     ORDER BY installment_no
  `;

  let remaining = amountNaira;
  for (const row of rows) {
    if (remaining <= 0) break;
    const outstanding = Number(row.amount) - Number(row.paid_amount);
    const applied = Math.min(remaining, outstanding);
    const paid = Number(row.paid_amount) + applied;
    remaining = Math.round((remaining - applied) * 100) / 100;

    await sql`
      UPDATE loan_installments
         SET paid_amount = ${Math.round(paid * 100) / 100},
             status = ${paid >= Number(row.amount) ? "paid" : row.status}
       WHERE id = ${row.id}
    `;
  }
}
