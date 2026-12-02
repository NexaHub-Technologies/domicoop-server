import { waitUntil } from "@vercel/functions";
import { AuthError, createUser, deleteUser, provisionAccount } from "@/lib/auth";
import { defined, sql } from "@/lib/db";
import { MoneyError, REFERENCE } from "@/services/money/core";
import { creditRegistration } from "@/services/money/credit";
import { type Intent } from "@/services/money/intents";
import { acct, debit } from "@/services/money/ledger";
import { verifyAndSettle } from "@/services/money/settle";
import { NotificationService } from "@/services/notificationService";
import {
  assertRegistrationOpen,
  type RegistrationWindowRow,
} from "@/services/registrationWindow";
import { uploadSignature, signedDocumentUrl } from "@/services/signatures";

/**
 * The MEM form, as the wire sees it. Field names mirror the paper
 * "MEMBERSHIP REGISTRATION FORM" one-for-one so the two can be diffed by eye.
 */
export interface MembershipApplication {
  email: string;
  password: string;
  full_name: string;
  sex?: string;
  date_of_birth?: string;
  phone: string;
  whatsapp_number?: string;
  marital_status?: string;
  address: string;
  id_card_number?: string;
  next_of_kin?: string;
  place_of_work?: string;
  type_of_business?: string;
  bank_name: string;
  bank_account: string;
  bank_code: string;
  referred_by?: string;
  monthly_subscription?: number;
  avatar_url?: string;
  /** Base64-encoded PNG from the on-screen signature pad, with or without a data: prefix. */
  signature?: string;
  /** Paystack reference for the registration + social fee charge. */
  payment_reference: string;
}

export interface RegistrationResult {
  message: string;
  user_id: string;
  email: string;
  member_status: "pending";
}

/** A problem the applicant can act on. Carries the HTTP status the route should return. */
export class RegistrationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "RegistrationError";
    this.status = status;
    this.code = code;
  }
}

/** Two applications tried to spend one payment; the other was first. */
class ReferenceUsed extends Error {}

/** Total payable in whole Naira for a window. Kept in one place — the client renders the same breakdown. */
export function registrationTotal(window: RegistrationWindowRow): number {
  return Number(window.registration_fee) + Number(window.social_fee);
}

const badReference = (reference: string) =>
  new RegistrationError(
    402,
    "verification_failed",
    `We could not find that payment. Reference: ${reference}`,
  );

/**
 * The applicant's own paid fee. The reference was made by
 * POST /registration/intent for this email, so nobody else's payment fits, and
 * the price is the one that was shown then.
 */
async function paidIntent(reference: string, email: string): Promise<Intent> {
  if (!REFERENCE.test(reference)) throw badReference(reference);
  const find = async () => {
    const [row] = await sql<Intent[]>`
      SELECT * FROM payment_intents
       WHERE reference = ${reference} AND purpose = 'registration' AND email = ${email}
    `;
    return row;
  };
  let intent = await find();
  if (!intent) throw badReference(reference);

  if (intent.status === "open") {
    try {
      await verifyAndSettle(intent, { kind: "system" });
    } catch (err) {
      if (!(err instanceof MoneyError)) throw err;
      throw new RegistrationError(
        err.status === 503 ? 503 : 402,
        err.reason === "payment_not_successful" ? err.reason : "verification_failed",
        `${err.message} Reference: ${reference}`,
      );
    }
    intent = await find();
  }
  if (intent.status === "used") {
    throw new RegistrationError(
      409,
      "reference_already_used",
      "This payment reference has already been used for a registration.",
    );
  }
  if (intent.status !== "paid") {
    throw new RegistrationError(
      422,
      "amount_mismatch",
      `We received your payment but it needs to be checked by the office. Your money is safe. Reference: ${reference}`,
    );
  }
  return intent;
}

/**
 * Everything the server can check about an application BEFORE money moves.
 *
 * Why this exists: registerMember() takes payment first so that no unpaid
 * account can ever exist. The cost of that ordering is that a rejection after
 * checkout has already charged the applicant ₦21,000 — for something as
 * ordinary as an email they already used. This runs the same rejections
 * against an unpaid draft so the common ones surface before the charge.
 *
 * It does reveal whether an email is registered, which the rest of this API
 * deliberately avoids (see /auth/reset-password). The trade was made
 * knowingly: the endpoint is rate limited to 10/min per IP, and the
 * alternative is charging people for a form they cannot complete. It reports
 * nothing beyond "in use" — no name, status, or member number.
 */
export async function precheckApplication(input: {
  email: string;
  monthly_subscription?: number;
}): Promise<RegistrationWindowRow> {
  const window = await assertRegistrationOpen();

  if (input.monthly_subscription !== undefined) {
    assertSubscriptionInRange(input.monthly_subscription, window);
  }

  const email = input.email.trim().toLowerCase();

  const [inUse] = await sql`
    SELECT 1 FROM profiles WHERE lower(email) = ${email}
    UNION ALL
    SELECT 1 FROM admin_profiles WHERE lower(email) = ${email}
    LIMIT 1
  `;

  if (inUse) {
    throw new RegistrationError(
      409,
      "email_in_use",
      "An account already exists for that email address. Sign in instead, or use a different email.",
    );
  }
  return window;
}

/** Shared by the precheck and the real registration so the two cannot drift apart. */
function assertSubscriptionInRange(subscription: number, window: RegistrationWindowRow): void {
  const min = Number(window.min_monthly_subscription);
  const max = Number(window.max_monthly_subscription);
  if (subscription < min || subscription > max) {
    throw new RegistrationError(
      422,
      "subscription_out_of_range",
      `Monthly subscription must be between ₦${min.toLocaleString()} and ₦${max.toLocaleString()}.`,
    );
  }
}

/**
 * Re-exported so existing callers (and the members route) keep one import for
 * "give me a viewable signature", regardless of which feature stored it.
 */
export const signedSignatureUrl = signedDocumentUrl;

/**
 * Turn a paid application into a pending member account.
 *
 * Order matters. Everything that can reject the applicant runs BEFORE the
 * account exists (payment verified, reference theirs and unused).
 *
 * The profile, the registration stamp and the ledger entry are written in one
 * transaction. If any of them fails, the new login is deleted again and the
 * payment stays unused, so the applicant can retry with the same reference.
 * Marking the intent "used" is what stops two registrations from spending one
 * payment. Everything after that (notifications) is best-effort.
 */
export async function registerMember(
  application: MembershipApplication,
): Promise<RegistrationResult> {
  // A paid place stays good even if the intake closes or fills in between, so
  // nobody is charged and then turned away.
  const email = application.email.trim().toLowerCase();
  const intent = await paidIntent(application.payment_reference, email);
  const [window] = await sql<RegistrationWindowRow[]>`
    SELECT * FROM registration_windows WHERE id = ${intent.window_id}
  `;

  if (application.monthly_subscription !== undefined) {
    assertSubscriptionInRange(application.monthly_subscription, window);
  }

  let user;
  try {
    user = await createUser({
      email: application.email,
      password: application.password,
      name: application.full_name,
    });
  } catch (error) {
    throw new RegistrationError(
      400,
      "signup_failed",
      error instanceof AuthError ? error.message : "Could not create the account.",
    );
  }

  const userId = user.id;

  const signaturePath = application.signature
    ? await uploadSignature(`signatures/${userId}.png`, application.signature)
    : null;

  try {
    await sql.begin(async (tx) => {
      // The MEM form fields. provision_account() deliberately does NOT set
      // the registration_* columns from them: they are client-supplied, and
      // those columns are what say "paid".
      await provisionAccount(tx, user, "member", {
        full_name: application.full_name,
        phone: application.phone,
        address: application.address,
        bank_name: application.bank_name,
        bank_account: application.bank_account,
        bank_code: application.bank_code,
        avatar_url: application.avatar_url,
        next_of_kin: application.next_of_kin,
        sex: application.sex,
        date_of_birth: application.date_of_birth,
        whatsapp_number: application.whatsapp_number,
        marital_status: application.marital_status,
        id_card_number: application.id_card_number,
        place_of_work: application.place_of_work,
        type_of_business: application.type_of_business,
        referred_by: application.referred_by,
        monthly_subscription: application.monthly_subscription,
      });

      // Stamping the window is also what makes
      // count_registration_application() bump applications_count.
      await tx`
        UPDATE profiles SET ${tx(
          defined({
            registration_window_id: window.id,
            signature_url: signaturePath ?? undefined,
          }),
        )}
        WHERE id = ${userId}
      `;

      // The money moves from "unmatched" to the fee accounts, once.
      const [claimed] = await tx`
        UPDATE payment_intents SET status = 'used', member_id = ${userId}
         WHERE id = ${intent.id} AND status = 'paid'
        RETURNING id
      `;
      if (!claimed) throw new ReferenceUsed();
      const amountKobo = Number(intent.amount_kobo);
      await creditRegistration(
        tx,
        {
          reference: intent.reference,
          key: `match:${intent.reference}`,
          amountKobo,
          from: [debit(acct.unmatched, amountKobo)],
          paidAt: intent.paid_at ?? new Date().toISOString(),
          channel: "paystack",
          actor: { kind: "user", id: userId },
          metadata: {
            purpose: "registration",
            window_id: window.id,
            window_name: window.name,
          },
        },
        {
          memberId: userId,
          socialKobo: Number(intent.details.social_fee_kobo ?? 0),
          windowId: window.id,
          description: `Membership registration — ${window.name}`,
        },
      );
    });
  } catch (error) {
    await deleteUser(userId).catch((err) =>
      console.error(
        `[Registration] Could not remove login ${userId} after a failed registration:`,
        err,
      ),
    );
    if (error instanceof ReferenceUsed) {
      throw new RegistrationError(
        409,
        "reference_already_used",
        "This payment reference has already been used for a registration.",
      );
    }
    console.error(
      `[Registration] PAID BUT NOT REGISTERED — ref ${application.payment_reference}:`,
      error,
    );
    throw new RegistrationError(
      500,
      "registration_failed",
      `Your payment was received but we could not finish creating your account. Try again with the same payment reference, or contact support. Reference: ${application.payment_reference}`,
    );
  }

  // Not awaited, so the response isn't held up. On Vercel, waitUntil keeps
  // the instance alive until it settles. Elsewhere it is a no-op.
  waitUntil(
    NotificationService.getInstance()
      .notify({
        userIds: [],
        type: "security",
        title: "New member application",
        body: `${application.full_name} registered under ${window.name} and is awaiting approval.`,
        data: {
          event: "member_registered",
          member_id: userId,
          window_id: window.id,
        },
        notifyAdmins: true,
        pushAdmins: true,
      })
      .catch((err) => console.error("Failed to notify admins of registration:", err)),
  );

  return {
    message: "Registration successful. Your application is pending admin approval.",
    user_id: userId,
    email: user.email,
    member_status: "pending",
  };
}
