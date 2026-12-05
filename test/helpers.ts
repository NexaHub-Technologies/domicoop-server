import postgres from "postgres";
import { setPassword, tokenFor } from "./fakeAuth";
import { fake, sign } from "./fakePaystack";
import { connect } from "@/lib/db";

/** Connected as the owner, for setting up and looking. The server may use a weaker role. */
export const owner = connect(process.env.OWNER_DATABASE_URL!, { max: 4 });
export const { app } = await import("@/httpApp");

export interface Person {
  id: string;
  email: string;
  token: string;
  password: string;
}

export interface Reply {
  status: number;
  body: any;
}

let n = 0;
const unique = () => `${Date.now().toString(36)}${n++}`;

export async function call(
  method: string,
  path: string,
  options: {
    as?: Person;
    body?: unknown;
    confirm?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    // A new address each time, so the sign-in limit does not get in the way.
    "x-real-ip": `10.${n++ % 250}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    ...options.headers,
  };
  if (options.as) headers.authorization = `Bearer ${options.as.token}`;
  if (options.confirm && options.as) headers["x-money-confirm"] = await confirm(options.as);
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.handle(
    new Request(`http://localhost/v1${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // leave as text
  }
  return { status: res.status, body };
}

const confirmations = new Map<string, string>();
export async function confirm(person: Person): Promise<string> {
  const had = confirmations.get(person.id);
  if (had) return had;
  const res = await call("POST", "/auth/confirm-password", {
    as: person,
    body: { password: person.password },
  });
  if (res.status !== 200) throw new Error(`confirm failed: ${JSON.stringify(res.body)}`);
  confirmations.set(person.id, res.body.confirm_token);
  return res.body.confirm_token;
}

export async function webhook(event: string, data: unknown): Promise<Reply> {
  const text = JSON.stringify({ event, data });
  const res = await app.handle(
    new Request("http://localhost/v1/webhooks/paystack", {
      method: "POST",
      headers: { "x-paystack-signature": sign(text) },
      body: text,
    }),
  );
  return { status: res.status, body: await res.json() };
}

async function login(name: string): Promise<Person> {
  const id = crypto.randomUUID();
  const email = `${name}-${unique()}@example.com`;
  await owner`INSERT INTO neon_auth."user" (id, name, email) VALUES (${id}, ${name}, ${email})`;
  setPassword(email, id, "correct horse", name);
  return { id, email, token: await tokenFor(id, email), password: "correct horse" };
}

export async function newMember(
  over: Partial<{
    status: string;
    full_name: string;
    bank_account: string;
    fee: boolean;
  }> = {},
): Promise<Person> {
  const person = await login("member");
  const status = over.status ?? "active";
  await owner`
    INSERT INTO profiles ${owner({
      id: person.id,
      email: person.email,
      full_name: over.full_name ?? "Member Test",
      phone: "08000000000",
      address: "1 Test Street",
      bank_name: "Test Bank",
      bank_account: over.bank_account ?? "0123456789",
      bank_code: "058",
      status,
      member_no: status === "active" ? `T-${unique()}` : null,
      registration_fee_paid: over.fee ?? status === "active",
    })}
  `;
  return person;
}

export async function newAdmin(
  over: Partial<{ office: "secretary" | "president" | null; isSuper: boolean }> = {},
): Promise<Person> {
  const person = await login("admin");
  if (over.office) {
    await owner`UPDATE admin_profiles SET officer_role = NULL WHERE officer_role = ${over.office}`;
  }
  await owner`
    INSERT INTO admin_profiles ${owner({
      id: person.id,
      full_name: `Admin ${unique()}`,
      email: person.email,
      officer_role: over.office ?? null,
      is_super_admin: over.isSuper ?? false,
    })}
  `;
  return person;
}

/** Secretary, president and a payer: the three people a loan needs. */
export async function team() {
  return {
    secretary: await newAdmin({ office: "secretary" }),
    president: await newAdmin({ office: "president" }),
    payer: await newAdmin(),
    boss: await newAdmin({ isSuper: true }),
  };
}
export type Team = Awaited<ReturnType<typeof team>>;

export const thisMonth = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 7);
export const monthsAgo = (k: number) => {
  const d = new Date(Date.now() + 3_600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - k);
  return d.toISOString().slice(0, 7);
};

/** Ask to pay, then really pay at the pretend Paystack. Does not verify. */
export async function payContribution(
  member: Person,
  naira: number,
  month = thisMonth(),
): Promise<{ reference: string; charge: ReturnType<typeof fake.pay> }> {
  const res = await call("POST", "/payments/intents", {
    as: member,
    body: { purpose: "contribution", amount: naira, month },
  });
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  return {
    reference: res.body.reference,
    charge: fake.pay(res.body.reference, naira * 100, member.email),
  };
}

export async function contribute(member: Person, naira: number, month = thisMonth()) {
  const { reference } = await payContribution(member, naira, month);
  const res = await call("POST", "/contributions/verify", { as: member, body: { reference } });
  if (!res.body.verified) throw new Error(JSON.stringify(res));
  return res.body.contribution;
}

/** A loan application on file, not yet signed. */
export async function newLoan(
  member: Person,
  over: Partial<{ amount: number; tenure: number; account: string; code: string }> = {},
): Promise<string> {
  const [row] = await owner`
    INSERT INTO loans ${owner({
      member_id: member.id,
      amount_requested: over.amount ?? 500_000,
      purpose: "Testing the loan flow",
      type: "personal",
      tenure_months: over.tenure ?? 12,
      applicant_address: "1 Test Street",
      applicant_bank_name: "Test Bank",
      applicant_bank_account: over.account ?? "0123456789",
      applicant_bank_code: over.code ?? "058",
      applicant_phone: "08000000000",
    })} RETURNING id
  `;
  return row.id;
}

export async function signLoan(
  t: Team,
  loanId: string,
  amount = 500_000,
  tenure = 12,
): Promise<void> {
  for (const officer of [t.secretary, t.president]) {
    const res = await call("POST", `/loans/${loanId}/sign`, {
      as: officer,
      confirm: true,
      body: { action: "approve", amount_approved: amount, tenure_months: tenure },
    });
    if (res.status !== 200) throw new Error(JSON.stringify(res));
  }
}

/** A loan that has reached the member. */
export async function paidLoan(t: Team, member: Person, amount = 500_000): Promise<string> {
  const id = await newLoan(member, { amount });
  await signLoan(t, id, amount);
  const res = await call("POST", `/loans/${id}/disburse`, { as: t.payer, confirm: true });
  if (res.body.status !== "disbursed") throw new Error(JSON.stringify(res));
  return id;
}

export async function payLoanBack(member: Person, loanId: string, naira: number) {
  const res = await call("POST", "/payments/intents", {
    as: member,
    body: { purpose: "loan_repayment", amount: naira, loan_id: loanId },
  });
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  fake.pay(res.body.reference, Math.round(naira * 100), member.email);
  return {
    reference: res.body.reference as string,
    reply: await call("POST", `/loans/${loanId}/repayment`, {
      as: member,
      body: { reference: res.body.reference },
    }),
  };
}

/** Balance of a ledger account in kobo. */
export async function bal(code: string): Promise<number> {
  const [row] = await owner`SELECT balance_kobo FROM ledger_balances WHERE code = ${code}`;
  return row ? Number(row.balance_kobo) : 0;
}

/** Debits equal credits over the whole ledger. */
export async function ledgerSum(): Promise<number> {
  const [row] =
    await owner`SELECT coalesce(sum(debit_kobo) - sum(credit_kobo), 0)::bigint AS d FROM ledger_lines`;
  return Number(row.d);
}

export const count = async (query: postgres.PendingQuery<any>): Promise<number> =>
  Number((await query)[0].count);

export async function settings(change: Record<string, unknown>): Promise<void> {
  await owner`UPDATE money_settings SET ${owner(change)}`;
}

/** Ask for something as one admin and approve it as another. */
export async function twoPeople(
  asker: Person,
  approver: Person,
  body: Record<string, unknown>,
): Promise<Reply> {
  const asked = await call("POST", "/money/requests", { as: asker, body });
  if (asked.status !== 201) return asked;
  return call("POST", `/money/requests/${asked.body.id}/approve`, {
    as: approver,
    confirm: true,
  });
}
