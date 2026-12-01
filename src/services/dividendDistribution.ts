import { sql } from "@/lib/db";
import { paystack } from "@/lib/paystack";

export interface DividendInput {
  member_id: string;
  amount: number;
}

export interface DividendDistributionResult {
  member_id: string;
  status: "processing" | "failed";
  transfer_code?: string;
  error?: string;
}

/**
 * Pay out one dividend per member via Paystack transfer, recording each in
 * the `dividends` table. Failures for one member don't stop the others.
 */
export async function distributeDividends(
  dividends: DividendInput[],
  year: number,
): Promise<DividendDistributionResult[]> {
  const results: DividendDistributionResult[] = [];

  for (const dividend of dividends) {
    const [member] = await sql<
      { bank_name: string | null; bank_account: string | null; bank_code: string | null }[]
    >`SELECT bank_name, bank_account, bank_code FROM profiles WHERE id = ${dividend.member_id}`;

    if (!member?.bank_account || !member?.bank_code) {
      results.push({
        member_id: dividend.member_id,
        status: "failed",
        error: "Missing bank details",
      });
      continue;
    }

    try {
      const recipient = await paystack.createTransferRecipient({
        name: member.bank_name ?? "Member",
        account_number: member.bank_account,
        bank_code: member.bank_code,
      });

      const transfer = await paystack.initiateTransfer({
        amount: dividend.amount,
        recipient: recipient.recipient_code,
        reason: `Dividend for ${year}`,
      });

      // The transfer is already out, so a failed row must not mark the
      // member as failed (and invite a second payout). Log it for
      // reconciliation instead, as the Supabase version did implicitly.
      try {
        await sql`
          INSERT INTO dividends ${sql({
            member_id: dividend.member_id,
            amount: dividend.amount,
            year,
            paystack_transfer_ref: transfer.transfer_code,
            status: "processing",
          })}
        `;
      } catch (error) {
        console.error(
          `[Dividends] TRANSFER SENT BUT NOT RECORDED — member ${dividend.member_id}, transfer ${transfer.transfer_code}:`,
          error,
        );
      }

      results.push({
        member_id: dividend.member_id,
        status: "processing",
        transfer_code: transfer.transfer_code,
      });
    } catch (err) {
      results.push({
        member_id: dividend.member_id,
        status: "failed",
        error: err instanceof Error ? err.message : "Unknown error",
      });
    }
  }

  return results;
}
