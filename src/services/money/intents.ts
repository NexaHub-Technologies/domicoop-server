/**
 * Expected payments. One is made by the server before every checkout, so when
 * money arrives we already know who it is from, what for, and how much.
 */

import { sql, type Db } from "@/lib/db";
import { MIN_CONTRIBUTION } from "@/services/contributionAllocation";
import {
  getSettings,
  MoneyError,
  newReference,
  toKobo,
  toNaira,
  wholeNairaToKobo,
} from "@/services/money/core";
import { REPAYABLE } from "@/services/money/credit";

export interface Intent {
  id: string;
  reference: string;
  purpose: "contribution" | "loan_repayment" | "registration";
  member_id: string | null;
  email: string;
  amount_kobo: number;
  loan_id: string | null;
  month: string | null;
  window_id: string | null;
  details: Record<string, unknown>;
  status: "open" | "paid" | "used" | "mismatch";
  paid_at: string | null;
  expires_at: string;
  created_at: string;
}

/** What the app needs to open the Paystack checkout. */
export interface Checkout {
  reference: string;
  email: string;
  /** Naira. */
  amount: number;
  amount_kobo: number;
  currency: "NGN";
  expires_at: string;
}

const toCheckout = (intent: Intent): Checkout => ({
  reference: intent.reference,
  email: intent.email,
  amount: toNaira(Number(intent.amount_kobo)),
  amount_kobo: Number(intent.amount_kobo),
  currency: "NGN",
  expires_at: intent.expires_at,
});

async function insertIntent(
  db: Db,
  row: Pick<Intent, "purpose" | "email" | "amount_kobo"> & Partial<Intent>,
  hours: number,
): Promise<Checkout> {
  const [intent] = await db<Intent[]>`
    INSERT INTO payment_intents ${db({
      reference: newReference("dc"),
      purpose: row.purpose,
      member_id: row.member_id ?? null,
      email: row.email.trim().toLowerCase(),
      amount_kobo: row.amount_kobo,
      loan_id: row.loan_id ?? null,
      month: row.month ?? null,
      window_id: row.window_id ?? null,
      details: db.json((row.details ?? {}) as never),
      expires_at: new Date(Date.now() + hours * 3_600_000).toISOString(),
    })}
    RETURNING *
  `;
  return toCheckout(intent);
}

/** The month it is now in Nigeria (UTC+1 all year), as YYYY-MM. */
export function currentMonth(now = Date.now()): string {
  return new Date(now + 3_600_000).toISOString().slice(0, 7);
}

const monthNumber = (month: string) =>
  Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

/** Months a contribution may be for: up to a year back or a year ahead. */
export function assertMonth(month: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new MoneyError(422, "bad_month", "The month must look like 2026-12.");
  }
  if (Math.abs(monthNumber(month) - monthNumber(currentMonth())) > 12) {
    throw new MoneyError(
      422,
      "bad_month",
      "You can pay for a month up to one year back or one year ahead.",
    );
  }
}

async function payingMember(memberId: string): Promise<{ email: string; status: string }> {
  const [member] = await sql<{ email: string | null; status: string }[]>`
    SELECT coalesce(p.email, u.email) AS email, p.status
      FROM profiles p LEFT JOIN neon_auth."user" u ON u.id = p.id
     WHERE p.id = ${memberId}
  `;
  if (!member?.email) throw new MoneyError(404, "member_not_found", "Profile not found.");
  if (member.status === "suspended") {
    throw new MoneyError(
      403,
      "suspended",
      "Account suspended. Please contact support for assistance.",
    );
  }
  if (member.status === "closed") {
    throw new MoneyError(403, "account_closed", "This account is closed.");
  }
  return { email: member.email, status: member.status };
}

export async function contributionIntent(
  memberId: string,
  input: { amount: number; month: string; notes?: string },
): Promise<Checkout> {
  const member = await payingMember(memberId);
  if (member.status === "pending" && !(await getSettings()).allow_pending_contributions) {
    throw new MoneyError(
      403,
      "pending_approval",
      "Your membership is waiting for approval. You can contribute once it is approved.",
    );
  }
  assertMonth(input.month);
  const amountKobo = wholeNairaToKobo(input.amount);
  if (amountKobo < toKobo(MIN_CONTRIBUTION)) {
    throw new MoneyError(
      422,
      "below_minimum",
      `The smallest contribution is ₦${MIN_CONTRIBUTION.toLocaleString()}.`,
      { minimum: MIN_CONTRIBUTION },
    );
  }
  return insertIntent(
    sql,
    {
      purpose: "contribution",
      member_id: memberId,
      email: member.email,
      amount_kobo: amountKobo,
      month: input.month,
      details: input.notes ? { notes: input.notes } : {},
    },
    24,
  );
}

/** ₦100, in kobo. */
const SMALLEST_REPAYMENT = 10_000;

export async function repaymentIntent(
  memberId: string,
  input: { loanId: string; amount: number },
): Promise<Checkout> {
  const member = await payingMember(memberId);
  const amountKobo = toKobo(input.amount);
  const [loan] = await sql<{ id: string; status: string; balance: number }[]>`
    SELECT id, status, balance FROM loans WHERE id = ${input.loanId} AND member_id = ${memberId}
  `;
  if (!loan) throw new MoneyError(404, "loan_not_found", "Loan not found.");
  if (!REPAYABLE.includes(loan.status)) {
    throw new MoneyError(
      409,
      "loan_not_repayable",
      `A loan that is '${loan.status}' takes no repayments.`,
    );
  }
  const owedKobo = toKobo(Number(loan.balance));
  if (amountKobo > owedKobo) {
    throw new MoneyError(422, "more_than_owed", "That is more than you owe on this loan.", {
      balance: Number(loan.balance),
    });
  }
  // Paying everything that is left is always allowed. A part payment must be
  // whole naira, and must not leave a balance too small to pay.
  const left = owedKobo - amountKobo;
  if (left > 0 && amountKobo < SMALLEST_REPAYMENT) {
    throw new MoneyError(422, "below_minimum", "The smallest repayment is ₦100.", {
      minimum: toNaira(SMALLEST_REPAYMENT),
    });
  }
  if (left > 0) wholeNairaToKobo(input.amount);
  if (left > 0 && left < SMALLEST_REPAYMENT) {
    throw new MoneyError(
      422,
      "too_little_left",
      "That would leave less than ₦100. Pay the full balance instead.",
      { balance: Number(loan.balance) },
    );
  }
  return insertIntent(
    sql,
    {
      purpose: "loan_repayment",
      member_id: memberId,
      email: member.email,
      amount_kobo: amountKobo,
      loan_id: loan.id,
    },
    24,
  );
}

/** How long an unpaid registration keeps its place in a limited window. */
const HOLD_HOURS = 1;

/**
 * Reserve a place and fix the price for a new applicant. The window row is
 * locked while places are counted, so two people cannot take the last one.
 */
export async function registrationIntent(input: {
  email: string;
  windowId: string;
  subscription?: number;
}): Promise<Checkout> {
  return await sql.begin(async (tx) => {
    const [window] = await tx<
      {
        id: string;
        state: string;
        capacity: number | null;
        applications_count: number;
        registration_fee: number;
        social_fee: number;
      }[]
    >`SELECT * FROM registration_windows WHERE id = ${input.windowId} FOR UPDATE`;
    if (!window || window.state !== "open") {
      throw new MoneyError(403, "closed_by_admin", "Membership registration is closed.");
    }
    if (window.capacity !== null) {
      const email = input.email.trim().toLowerCase();
      const [{ held }] = await tx<{ held: number }[]>`
        SELECT count(DISTINCT email)::int AS held FROM payment_intents
         WHERE window_id = ${window.id} AND email <> ${email}
           AND (status = 'paid' OR (status = 'open' AND expires_at > now()))
      `;
      if (window.applications_count + held >= window.capacity) {
        throw new MoneyError(403, "at_capacity", "This registration period is full.");
      }
    }
    const registration = toKobo(Number(window.registration_fee));
    const social = toKobo(Number(window.social_fee));
    if (registration + social === 0) {
      throw new MoneyError(409, "no_fee", "This registration window has no fee to pay.");
    }
    return insertIntent(
      tx,
      {
        purpose: "registration",
        email: input.email,
        amount_kobo: registration + social,
        window_id: window.id,
        details: {
          registration_fee_kobo: registration,
          social_fee_kobo: social,
          ...(input.subscription !== undefined && { subscription: input.subscription }),
        },
      },
      HOLD_HOURS,
    );
  });
}
