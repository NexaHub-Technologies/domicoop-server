import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { blockSuspended } from "@/middleware/blockSuspended";
import { contributionIntent, repaymentIntent } from "@/services/money/intents";
import { verifyForMember } from "@/services/money/settle";

/**
 * Paying in. The app asks for an intent first, opens Paystack with the
 * reference, email and amount it gets back, then asks us to verify.
 */
export const paymentRoutes = new Elysia({ prefix: "/payments" })
  .use(authenticate)
  .use(blockSuspended)

  /** @route POST /payments/intents */
  .post(
    "/intents",
    async ({ body, userId }) =>
      body.purpose === "contribution"
        ? contributionIntent(userId!, body)
        : repaymentIntent(userId!, { loanId: body.loan_id, amount: body.amount }),
    {
      body: t.Union([
        t.Object({
          purpose: t.Literal("contribution"),
          amount: t.Number(),
          month: t.String(),
          notes: t.Optional(t.String({ maxLength: 500 })),
        }),
        t.Object({
          purpose: t.Literal("loan_repayment"),
          amount: t.Number(),
          loan_id: t.String({ format: "uuid" }),
        }),
      ]),
    },
  )

  /**
   * Check a payment with Paystack and record it. Safe to call again. The
   * webhook usually gets there first.
   *
   * @route POST /payments/verify
   * @returns {boolean} 200.credited - False when a person has to check it
   */
  .post("/verify", async ({ body, userId }) => verifyForMember(userId!, body.reference), {
    body: t.Object({ reference: t.String({ minLength: 1, maxLength: 200 }) }),
  });
