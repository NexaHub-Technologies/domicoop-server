/**
 * Loan term bounds — the server's single source of truth.
 *
 * These used to be written out at each call site, which let them drift: the
 * apply schema said 1–36, `/process` bounded nothing at all, and the app
 * offered 1–12. An admin could approve a tenure no member could have asked
 * for, and a member's application could be accepted at a length the
 * cooperative no longer lends over.
 *
 * The cooperative's rule: one month of grace after disbursement, repaid within
 * one year. Mirrored client-side in domicoop-mobile `constants/loans.ts`
 * (`loanConfig`) and domicoop-admin `lib/types/loans.ts` — change all three
 * together, and see docs/loan-terms.md.
 */
/** Two, because the first month is grace: one month would leave nothing to pay. */
export const MIN_TENURE_MONTHS = 2;
export const MAX_TENURE_MONTHS = 12;

// The interest rate and the loan limits are in money_settings, so the
// cooperative can change them without new code.

export function isTenureInRange(months: number): boolean {
  return (
    Number.isInteger(months) && months >= MIN_TENURE_MONTHS && months <= MAX_TENURE_MONTHS
  );
}
