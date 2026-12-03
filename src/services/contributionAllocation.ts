export interface ContributionAllocation {
  shares: number;
  social: number;
  savings: number;
  deposit: number;
}

const SHARES_FIXED = 4000;
const SOCIAL_FIXED = 1000;
const SAVINGS_CAP = 46000;

/** Below this, a month's first payment goes to shares only (docs/currency-contract.md). */
const TIER1_FLOOR = 6000;

/** Minimum accepted contribution in naira (docs/currency-contract.md). */
export const MIN_CONTRIBUTION = 5000;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Split one payment (naira) into shares, social, savings and deposit.
 *
 * Shares (₦4,000), social (₦1,000) and the savings limit (₦46,000) are taken
 * once per month. `already` is what this month's earlier payments put in each,
 * so a second payment in the month only fills what is left. Leave it out to
 * split each payment on its own (the "payment" setting).
 */
export function allocateContribution(
  amount: number,
  already: Omit<ContributionAllocation, "deposit"> = { shares: 0, social: 0, savings: 0 },
): ContributionAllocation {
  if (!Number.isFinite(amount) || amount < MIN_CONTRIBUTION) {
    throw new Error(
      `Contribution amount must be at least ₦${MIN_CONTRIBUTION.toLocaleString()}`,
    );
  }

  const first = already.shares === 0 && already.social === 0 && already.savings === 0;
  if (first && amount < TIER1_FLOOR) {
    return { shares: amount, social: 0, savings: 0, deposit: 0 };
  }

  let left = amount;
  const take = (limit: number, had: number) => {
    const part = Math.min(left, Math.max(0, round2(limit - had)));
    left = round2(left - part);
    return part;
  };
  const shares = take(SHARES_FIXED, already.shares);
  const social = take(SOCIAL_FIXED, already.social);
  const savings = take(SAVINGS_CAP, already.savings);
  return { shares, social, savings, deposit: left };
}
