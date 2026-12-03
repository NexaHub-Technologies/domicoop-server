import { sql } from "@/lib/db";
import { NotificationService } from "@/services/notificationService";

/** Tell a member both offices have signed their loan. Never throws. */
export async function notifyLoanApproved(loanId: string): Promise<void> {
  try {
    const [loan] = await sql<
      {
        member_id: string;
        amount_approved: number | null;
        monthly_repayment: number | null;
        tenure_months: number | null;
        interest_rate: number | null;
      }[]
    >`
      SELECT member_id, amount_approved, monthly_repayment, tenure_months, interest_rate
        FROM loans WHERE id = ${loanId}
    `;
    if (!loan) return;

    // A vaguer message beats none, if the terms are somehow missing.
    const hasTerms =
      loan.amount_approved !== null &&
      loan.monthly_repayment !== null &&
      loan.tenure_months !== null;

    await NotificationService.getInstance().notify({
      userIds: [loan.member_id],
      type: "loan",
      title: "Loan Approved",
      body: hasTerms
        ? `Your loan of ₦${loan.amount_approved!.toLocaleString()} has been approved! Monthly repayment: ₦${loan.monthly_repayment!.toLocaleString()} for ${loan.tenure_months} months.`
        : "Your loan application has been approved. Open the app to see your repayment terms.",
      data: {
        event: "loan_approved",
        loan_id: loanId,
        amount_approved: loan.amount_approved,
        monthly_repayment: loan.monthly_repayment,
        tenure_months: loan.tenure_months,
        interest_rate: loan.interest_rate,
      },
      action: { label: "View Details", url: `/loans/${loanId}` },
    });
  } catch (error) {
    console.error(`[Loans] Approval notification failed for ${loanId}:`, error);
  }
}
