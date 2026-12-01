/**
 * One-time script to backfill allocation columns for existing successful contributions.
 *
 * Run: bun run scripts/backfillAllocations.ts
 *
 * This iterates all payment_status = 'success' contributions where allocation
 * fields are NULL and populates shares, social, savings, deposit.
 */

import { sql } from "@/lib/db";
import { allocateContribution } from "@/services/contributionAllocation";

async function backfillAllocations() {
  console.log("Fetching contributions needing backfill...");

  const contributions = await sql<{ id: string; amount: number }[]>`
    SELECT id, amount FROM contributions WHERE payment_status = 'success' AND shares IS NULL
  `;

  if (!contributions.length) {
    console.log("No contributions need backfill.");
    return;
  }

  console.log(`Found ${contributions.length} contributions to backfill.`);

  let updated = 0;
  let failed = 0;

  for (const c of contributions) {
    const amountNaira = Number(c.amount) / 100;
    const allocation = allocateContribution(amountNaira);

    try {
      await sql`
        UPDATE contributions
           SET shares = ${allocation.shares}, social = ${allocation.social},
               savings = ${allocation.savings}, deposit = ${allocation.deposit},
               updated_at = now()
         WHERE id = ${c.id}
      `;
      updated++;
    } catch (updateError) {
      console.error(`Failed to update contribution ${c.id}:`, (updateError as Error).message);
      failed++;
    }
  }

  console.log(`Backfill complete: ${updated} updated, ${failed} failed.`);
}

backfillAllocations()
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
