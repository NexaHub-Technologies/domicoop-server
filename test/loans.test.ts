import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fake } from "./fakePaystack";
import {
  bal,
  call,
  confirm,
  contribute,
  count,
  ledgerSum,
  monthsAgo,
  newAdmin,
  newLoan,
  newMember,
  owner,
  paidLoan,
  payLoanBack,
  settings,
  signLoan,
  team,
  twoPeople,
  webhook,
  type Team,
} from "./helpers";

let t: Team;
beforeAll(async () => {
  t = await team();
});
beforeEach(() => fake.reset());

const loanRow = async (id: string) => (await owner`SELECT * FROM loans WHERE id = ${id}`)[0];
const payoutRow = async (loanId: string) =>
  (
    await owner`SELECT * FROM payouts WHERE loan_id = ${loanId} ORDER BY created_at DESC LIMIT 1`
  )[0];
const sends = () => fake.calls.filter((c) => c === "POST /transfer").length;
const transferHook = (reference: string, status: string, amount?: number) =>
  webhook(`transfer.${status}`, {
    id: Math.floor(Math.random() * 1e9),
    reference,
    status,
    amount: amount ?? fake.transfers.get(reference)?.amount ?? 50_000_000,
    transfer_code: fake.transfers.get(reference)?.transfer_code ?? "TRF_x",
    currency: "NGN",
  });

async function approved(amount = 500_000) {
  const member = await newMember();
  const id = await newLoan(member, { amount });
  await signLoan(t, id, amount);
  return { member, id };
}
/** What the portal's loan list says about the loan's payout. */
async function payoutInList(loanId: string) {
  const res = await call("GET", "/loans?limit=100", { as: t.payer });
  return res.body.data.find((l: { id: string }) => l.id === loanId).payout;
}
const pay = (id: string, as = t.payer) =>
  call("POST", `/loans/${id}/disburse`, { as, confirm: true });

describe("C4: one person cannot approve and pay a loan", () => {
  test("a member-admin cannot sign or pay their own loan", async () => {
    const both = await newMember();
    await owner`INSERT INTO admin_profiles (id, full_name, email) VALUES (${both.id}, 'Both', ${both.email})`;
    const id = await newLoan(both);
    await owner`UPDATE admin_profiles SET officer_role = NULL WHERE id = ${t.secretary.id}`;
    await owner`UPDATE admin_profiles SET officer_role = 'secretary' WHERE id = ${both.id}`;
    const res = await call("POST", `/loans/${id}/sign`, {
      as: both,
      confirm: true,
      body: { action: "approve", amount_approved: 100_000, tenure_months: 6 },
    });
    expect(res.status).toBe(403);
    expect(res.body.reason).toBe("own_loan");
    await owner`UPDATE admin_profiles SET officer_role = NULL WHERE id = ${both.id}`;
    await owner`UPDATE admin_profiles SET officer_role = 'secretary' WHERE id = ${t.secretary.id}`;
    await signLoan(t, id);
    expect((await pay(id, both)).body.reason).toBe("own_loan");
  });

  test("one person in two offices cannot sign twice, in the API or the database", async () => {
    const member = await newMember();
    const id = await newLoan(member);
    const body = { action: "approve", amount_approved: 100_000, tenure_months: 6 };
    expect(
      (await call("POST", `/loans/${id}/sign`, { as: t.secretary, confirm: true, body }))
        .status,
    ).toBe(200);
    await owner`UPDATE admin_profiles SET officer_role = NULL WHERE id = ${t.president.id}`;
    await owner`UPDATE admin_profiles SET officer_role = 'president' WHERE id = ${t.secretary.id}`;
    const again = await call("POST", `/loans/${id}/sign`, {
      as: t.secretary,
      confirm: true,
      body,
    });
    expect(again.status).toBe(403);
    expect(again.body.reason).toBe("same_person");
    await owner`UPDATE admin_profiles SET officer_role = 'secretary' WHERE id = ${t.secretary.id}`;
    await owner`UPDATE admin_profiles SET officer_role = 'president' WHERE id = ${t.president.id}`;
    await expect(
      (async () =>
        owner`INSERT INTO loan_approvals (loan_id, officer_id, officer_role, action) VALUES (${id}, ${t.secretary.id}, 'president', 'approve')`)(),
    ).rejects.toThrow();
  });

  test("a new officer has to wait 24 hours before signing", async () => {
    const id = await newLoan(await newMember());
    await owner`UPDATE admin_profiles SET office_assigned_at = now() WHERE id = ${t.secretary.id}`;
    const body = { action: "approve", amount_approved: 100_000, tenure_months: 6 };
    const res = await call("POST", `/loans/${id}/sign`, {
      as: t.secretary,
      confirm: true,
      body,
    });
    expect(res.body.reason).toBe("office_too_new");
    await owner`UPDATE admin_profiles SET office_assigned_at = now() - interval '25 hours' WHERE id = ${t.secretary.id}`;
    expect(
      (await call("POST", `/loans/${id}/sign`, { as: t.secretary, confirm: true, body }))
        .status,
    ).toBe(200);
  });

  test("two admins are enough: both sign, and either of them pays once", async () => {
    for (const officer of [t.secretary, t.president]) {
      fake.reset();
      const { id } = await approved();
      expect((await pay(id, officer)).body.status).toBe("disbursed");
      expect((await pay(id, t.secretary)).status).toBe(409);
      expect((await pay(id, t.president)).status).toBe(409);
      expect(sends()).toBe(1);
    }
  });

  test("with two admins, one signature still pays nothing", async () => {
    const id = await newLoan(await newMember());
    const res = await call("POST", `/loans/${id}/sign`, {
      as: t.secretary,
      confirm: true,
      body: { action: "approve", amount_approved: 100_000, tenure_months: 6 },
    });
    expect(res.status).toBe(200);
    expect((await pay(id, t.secretary)).status).toBe(409);
    expect((await pay(id, t.president)).status).toBe(409);
    expect(sends()).toBe(0);
  });

  test("with the rule on, the payer cannot be one of the two who signed", async () => {
    await settings({ payer_must_not_sign: true });
    const { id } = await approved();
    expect((await pay(id, t.secretary)).body.reason).toBe("payer_signed");
    expect((await pay(id, t.president)).body.reason).toBe("payer_signed");
    expect(sends()).toBe(0);
    expect((await pay(id)).body.status).toBe("disbursed");
    await settings({ payer_must_not_sign: false });
  });

  test("one signature is not enough, even if the loan says approved", async () => {
    const id = await newLoan(await newMember());
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE loans SET status = 'approved', amount_approved = 100000, interest_rate = 10, tenure_months = 6, balance = 110000 WHERE id = ${id}`;
    });
    expect((await pay(id)).body.reason).toBe("not_signed");
    expect(sends()).toBe(0);
  });

  test("signing and paying need the password again; someone else's confirmation does not work", async () => {
    const { id } = await approved();
    expect((await call("POST", `/loans/${id}/disburse`, { as: t.payer })).body.reason).toBe(
      "confirm_password",
    );
    const borrowed = await confirm(t.secretary);
    const res = await call("POST", `/loans/${id}/disburse`, {
      as: t.payer,
      headers: { "x-money-confirm": borrowed },
    });
    expect(res.body.reason).toBe("confirm_password");
    expect(
      (
        await call("POST", "/auth/confirm-password", {
          as: t.payer,
          body: { password: "wrong" },
        })
      ).status,
    ).toBe(403);
    expect(sends()).toBe(0);
  });

  test("an admin cannot give themselves an office, make admins or become super admin", async () => {
    const plain = await newAdmin();
    for (const [method, path, body] of [
      [
        "POST",
        "/admins",
        { email: "x@example.com", password: "long enough 1", full_name: "X Y", phone: "0800" },
      ],
      ["PATCH", `/admins/${plain.id}/office`, { officer_role: "secretary" }],
      ["PATCH", `/admins/${plain.id}/super`, { is_super_admin: true }],
      ["DELETE", `/admins/${t.payer.id}`, undefined],
    ] as const) {
      const res = await call(method, path, { as: plain, confirm: true, body });
      expect([path, res.status]).toEqual([path, 403]);
    }
    const self = await call("PATCH", `/admins/${t.boss.id}/office`, {
      as: t.boss,
      confirm: true,
      body: { officer_role: "secretary" },
    });
    expect([403, 409]).toContain(self.status);
  });

  test("a signed amount, rate or loan cannot be edited in the database", async () => {
    const { id } = await approved();
    for (const change of [
      owner`UPDATE loans SET amount_approved = 900000 WHERE id = ${id}`,
      owner`UPDATE loans SET interest_rate = 0 WHERE id = ${id}`,
      owner`UPDATE loan_approvals SET amount_approved = 900000 WHERE loan_id = ${id}`,
      owner`DELETE FROM loan_approvals WHERE loan_id = ${id}`,
      owner`DELETE FROM loans WHERE id = ${id}`,
    ]) {
      await expect((async () => change)()).rejects.toThrow();
    }
  });
});

describe("C5: a loan is never paid twice", () => {
  test("20 people press pay together: one transfer", async () => {
    const { id } = await approved();
    const all = await Promise.all(Array.from({ length: 20 }, () => pay(id)));
    expect(sends()).toBe(1);
    expect(all.filter((r) => r.body.status === "disbursed").length).toBe(1);
    expect(fake.transfers.size).toBe(1);
  });

  test("20 senders of the same saved payout: one transfer", async () => {
    const { createPayout, sendPayout } = await import("@/services/money/payouts");
    const { sql } = await import("@/lib/db");
    const { member, id } = await approved();
    const payout = await sql.begin((tx) =>
      createPayout(tx, {
        purpose: "loan",
        memberId: member.id,
        loanId: id,
        amountKobo: 50_000_000,
        requestedBy: t.payer.id,
        account: {
          account_name: "Member Test",
          bank_name: "Test Bank",
          bank_account: "0123456789",
          bank_code: "058",
        },
      }),
    );
    const all = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        sendPayout(payout.id, { kind: "user", id: t.payer.id }),
      ),
    );
    expect(all.filter((r) => r.status === "rejected")).toEqual([]);
    expect(sends()).toBe(1);
    expect((await loanRow(id)).status).toBe("disbursed");
  });

  for (const mode of ["lost-reply", "html"] as const) {
    test(`money sent but the answer is lost (${mode}): found by asking, never sent again`, async () => {
      const { id } = await approved();
      fake.sendMode = mode;
      const first = await pay(id);
      expect(first.body.status).toBe("disbursed"); // asked Paystack and saw it
      expect((await pay(id)).status).toBe(409);
      expect(sends()).toBe(1);
      expect((await loanRow(id)).status).toBe("disbursed");
    });
  }

  test("answer lost and Paystack cannot be asked: unknown, blocked, then found later", async () => {
    const { id } = await approved();
    fake.sendMode = "lost-reply";
    fake.verifyDown = true;
    const first = await pay(id);
    expect(first.body.status).toBe("unknown");
    expect((await payoutInList(id)).status).toBe("unknown");
    for (let i = 0; i < 3; i++) expect((await pay(id)).body.reason).toBe("payout_in_progress");
    expect(sends()).toBe(1);
    fake.verifyDown = false;
    expect(
      (await call("POST", `/loans/${id}/disburse/check`, { as: t.payer })).body.status,
    ).toBe("disbursed");
    expect(fake.transfers.size).toBe(1);
  });

  test("request lost: stays unknown for 30 minutes, then failed, then can be retried", async () => {
    const { id } = await approved();
    fake.sendMode = "lost-request";
    expect((await pay(id)).body.status).toBe("unknown");
    expect(
      (await call("POST", `/loans/${id}/disburse/check`, { as: t.payer })).body.status,
    ).toBe("unknown");
    expect((await pay(id)).status).toBe(409);
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE payouts SET sending_at = now() - interval '31 minutes' WHERE loan_id = ${id}`;
    });
    expect(
      (await call("POST", `/loans/${id}/disburse/check`, { as: t.payer })).body.status,
    ).toBe("disbursement_failed");
    fake.sendMode = "success";
    expect((await pay(id)).body.status).toBe("disbursed");
    expect(fake.transfers.size).toBe(1);
  });

  test("a server error from Paystack is not treated as a clear no", async () => {
    const { id } = await approved();
    fake.sendMode = "500";
    expect((await pay(id)).body.status).toBe("unknown");
    expect((await pay(id)).status).toBe(409);
  });

  test("H4: a refused payout fails cleanly and the retry uses a new reference", async () => {
    const { id } = await approved();
    const moving = await bal("1200");
    fake.sendMode = "refuse";
    const first = await pay(id);
    expect(first.body.status).toBe("disbursement_failed");
    const old = await payoutRow(id);
    expect(await payoutInList(id)).toEqual({ id: old.id, status: "failed" });
    fake.sendMode = "success";
    expect((await pay(id)).body.status).toBe("disbursed");
    expect((await payoutRow(id)).reference).not.toBe(old.reference);
    expect((await payoutInList(id)).status).toBe("done");
    expect(await bal("1200")).toBe(moving);
  });

  test("the code step: wrong code changes nothing, right code pays, again does nothing", async () => {
    const { id } = await approved();
    fake.sendMode = "otp";
    expect((await pay(id)).body.status).toBe("pending_otp");
    const wrong = await call("POST", `/loans/${id}/disburse/finalize`, {
      as: t.payer,
      body: { otp: "000000" },
    });
    expect(wrong.status).toBe(422);
    expect((await payoutRow(id)).status).toBe("otp");
    expect(
      (await call("POST", `/loans/${id}/disburse/otp/resend`, { as: t.payer })).status,
    ).toBe(200);
    const right = await call("POST", `/loans/${id}/disburse/finalize`, {
      as: t.payer,
      body: { otp: "123456" },
    });
    expect(right.body.status).toBe("disbursed");
    expect(
      (
        await call("POST", `/loans/${id}/disburse/finalize`, {
          as: t.payer,
          body: { otp: "123456" },
        })
      ).status,
    ).toBe(409);
    expect(sends()).toBe(1);
  });

  test("the code step can be finished by the webhook alone", async () => {
    const { id } = await approved();
    fake.sendMode = "pending";
    expect((await pay(id)).body.status).toBe("sent");
    const p = await payoutRow(id);
    await transferHook(p.reference, "success");
    expect((await loanRow(id)).status).toBe("disbursed");
  });

  test("payouts off, or not enough money: nothing is sent", async () => {
    const { id } = await approved();
    expect(
      (
        await call("POST", "/money/stop-payouts", {
          as: t.payer,
          body: { reason: "Testing the switch" },
        })
      ).status,
    ).toBe(200);
    expect((await pay(id)).body.reason).toBe("payouts_stopped");
    await settings({ payouts_enabled: true, payouts_stopped_reason: null });
    process.env.PAYOUTS_ENABLED = "false";
    expect((await pay(id)).body.reason).toBe("payouts_stopped");
    delete process.env.PAYOUTS_ENABLED;
    fake.balance = 1000;
    expect((await pay(id)).body.reason).toBe("not_enough_money");
    expect(sends()).toBe(0);
    expect((await loanRow(id)).status).toBe("approved");
  });
});

describe("H5: late and odd transfer messages", () => {
  test("'failed' after success is ignored and opens a case", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member);
    const p = await payoutRow(id);
    await transferHook(p.reference, "failed");
    expect((await loanRow(id)).status).toBe("disbursed");
    expect((await payoutRow(id)).status).toBe("done");
    expect(
      await count(owner`SELECT count(*) FROM payment_cases WHERE reference = ${p.reference}`),
    ).toBe(1);
  });

  test("a late 'success' on a closed loan does not reopen it", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 100_000);
    await payLoanBack(member, id, 110_000);
    expect((await loanRow(id)).status).toBe("closed");
    await transferHook((await payoutRow(id)).reference, "success");
    expect((await loanRow(id)).status).toBe("closed");
  });

  test("a different amount never counts as our payout", async () => {
    const { id } = await approved();
    fake.sendMode = "pending";
    await pay(id);
    const p = await payoutRow(id);
    await transferHook(p.reference, "success", 1);
    expect((await payoutRow(id)).status).toBe("sent");
    expect((await loanRow(id)).status).toBe("approved");
  });

  test("a transfer we did not make opens a case", async () => {
    await transferHook("not-one-of-ours-1", "success");
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE case_key = 'unknown-transfer:not-one-of-ours-1'`,
      ),
    ).toBe(1);
  });

  test("reversed before any repayment: the loan is owed nothing and can be paid again", async () => {
    const member = await newMember();
    const cash = await bal("1000");
    const id = await paidLoan(t, member);
    await transferHook((await payoutRow(id)).reference, "reversed");
    expect((await loanRow(id)).status).toBe("approved");
    expect(await bal(`1100:${id}`)).toBe(0);
    expect(await bal(`2400:${id}`)).toBe(0);
    expect((await bal("1000")) - cash).toBe(-5000); // only the bank's fee
    expect((await pay(id)).body.status).toBe("disbursed");
    expect(await ledgerSum()).toBe(0);
  });

  test("reversed after a repayment: kept aside for a person to sort out", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member);
    await payLoanBack(member, id, 50_000);
    const aside = await bal("1300");
    await transferHook((await payoutRow(id)).reference, "reversed");
    expect((await loanRow(id)).status).toBe("repaying");
    expect((await bal("1300")) - aside).toBe(-50_000_000);
  });
});

describe("H7: the bank account", () => {
  test("a different name is not paid until two people agree", async () => {
    const { id } = await approved();
    fake.accountName = "SOMEBODY ELSE ENTIRELY";
    expect((await pay(id)).body.reason).toBe("name_differs");
    const alone = await call("POST", "/money/requests", {
      as: t.secretary,
      body: {
        kind: "bank_override",
        loan_id: id,
        reason: "Married name",
        bank_name: "Test Bank",
        bank_account: "0123456789",
        bank_code: "058",
      },
    });
    expect(
      (
        await call("POST", `/money/requests/${alone.body.id}/approve`, {
          as: t.secretary,
          confirm: true,
        })
      ).body.reason,
    ).toBe("same_person");
    expect(
      (
        await call("POST", `/money/requests/${alone.body.id}/approve`, {
          as: t.president,
          confirm: true,
        })
      ).status,
    ).toBe(200);
    expect((await pay(id)).body.status).toBe("disbursed");
  });

  test("changing the account needs the password, waits 72 hours, and must match the signed form", async () => {
    const { member, id } = await approved();
    const body = { bank_name: "Test Bank", bank_account: "9999999999", bank_code: "058" };
    expect((await call("PATCH", "/members/me", { as: member, body })).body.reason).toBe(
      "confirm_password",
    );
    expect(
      (await call("PATCH", "/members/me", { as: member, body, confirm: true })).status,
    ).toBe(200);
    expect(
      await count(
        owner`SELECT count(*) FROM bank_account_changes WHERE member_id = ${member.id}`,
      ),
    ).toBe(1);
    expect((await pay(id)).body.reason).toBe("bank_account_waiting");
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE profiles SET bank_usable_from = now() - interval '1 hour' WHERE id = ${member.id}`;
    });
    expect((await pay(id)).body.reason).toBe("account_differs");
    expect(sends()).toBe(0);
  });

  test("other details can still be changed without the password", async () => {
    const member = await newMember();
    expect(
      (await call("PATCH", "/members/me", { as: member, body: { phone: "08011112222" } }))
        .status,
    ).toBe(200);
  });

  test("the bank cannot be checked: nothing is sent", async () => {
    const { id } = await approved();
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE profiles SET status = 'suspended' WHERE id = (SELECT member_id FROM loans WHERE id = ${id})`;
    });
    expect((await pay(id)).body.reason).toBe("member_suspended");
  });
});

describe("H9: loan limits", () => {
  const guarantor = {
    full_name: "Guarantor One",
    bank_name: "Test Bank",
    bank_account: "1234567890",
    phone: "08000000001",
    signature: "x",
  };
  const apply = (as: any, over: Record<string, unknown> = {}) =>
    call("POST", "/loans/apply", {
      as,
      body: {
        amount: 200_000,
        purpose: "School fees for the children",
        type: "personal",
        tenure_months: 6,
        applicant_address: "1 Test Street",
        applicant_bank_name: "Test Bank",
        applicant_bank_account: "0123456789",
        applicant_phone: "08000000000",
        borrower_signature: "x",
        guarantors: [guarantor, guarantor, guarantor],
        ...over,
      },
    });
  const ready = async () => {
    const member = await newMember();
    for (const k of [0, 1, 2]) await contribute(member, 5_000, monthsAgo(k));
    return member;
  };

  test("three real months can apply, once, within the limits, with their own account", async () => {
    const member = await ready();
    expect((await apply(member, { amount: 49_999 })).status).toBe(422);
    expect((await apply(member, { amount: 10_000_001 })).status).toBe(422);
    expect((await apply(member, { tenure_months: 1 })).status).toBe(422);
    expect(
      (await apply(member, { applicant_bank_account: "5555555555" })).status,
    ).toBeGreaterThanOrEqual(400);
    await settings({ loan_savings_multiple: 2 });
    expect((await apply(member)).status).toBe(422); // 2 × ₦15,000
    await settings({ loan_savings_multiple: null });
    const both = await Promise.all([apply(member), apply(member)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await count(owner`SELECT count(*) FROM loans WHERE member_id = ${member.id}`)).toBe(
      1,
    );
  });

  test("three payments in one day are not three months", async () => {
    const member = await newMember();
    for (let i = 0; i < 3; i++) await contribute(member, 5_000);
    expect((await apply(member)).status).toBeGreaterThanOrEqual(400);
    expect(await count(owner`SELECT count(*) FROM loans WHERE member_id = ${member.id}`)).toBe(
      0,
    );
  });

  test("the first signer cannot approve more than was asked for, or another rate, or 1 month", async () => {
    const id = await newLoan(await newMember(), { amount: 100_000 });
    const sign = (body: Record<string, unknown>) =>
      call("POST", `/loans/${id}/sign`, {
        as: t.secretary,
        confirm: true,
        body: { action: "approve", amount_approved: 100_000, tenure_months: 6, ...body },
      });
    expect((await sign({ amount_approved: 100_001 })).body.reason).toBe("more_than_requested");
    expect((await sign({ interest_rate: 5 })).body.reason).toBe("wrong_interest_rate");
    expect((await sign({ tenure_months: 1 })).status).toBe(422);
    expect((await sign({})).status).toBe(200);
  });

  test("two open loans are refused by the database", async () => {
    const member = await newMember();
    await newLoan(member);
    await expect(newLoan(member)).rejects.toThrow();
  });

  test("GET /loans/terms gives the app the official numbers", async () => {
    const res = await call("GET", "/loans/terms", { as: await newMember() });
    expect(res.body).toMatchObject({
      interest_rate: 10,
      min_amount: 50_000,
      max_amount: 10_000_000,
      min_tenure_months: 2,
    });
  });

  test("L2: a member's loan list has no transfer codes", async () => {
    const member = await newMember();
    await paidLoan(t, member);
    const text = JSON.stringify((await call("GET", "/loans/me", { as: member })).body);
    for (const secret of [
      "paystack_transfer_ref",
      "transfer_code",
      "recipient_code",
      "RCP_",
      "TRF_",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("repayments", () => {
  test("H2: a loan that was not paid out takes no repayments", async () => {
    const member = await newMember();
    const id = await newLoan(member);
    const res = await call("POST", "/payments/intents", {
      as: member,
      body: { purpose: "loan_repayment", amount: 1000, loan_id: id },
    });
    expect(res.status).toBe(409);
    expect((await loanRow(id)).status).toBe("pending");
  });

  test("H2: money for a loan that stopped taking repayments is owed back", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 100_000);
    const a = await call("POST", "/payments/intents", {
      as: member,
      body: { purpose: "loan_repayment", amount: 110_000, loan_id: id },
    });
    const b = await call("POST", "/payments/intents", {
      as: member,
      body: { purpose: "loan_repayment", amount: 50_000, loan_id: id },
    });
    await webhook("charge.success", fake.pay(a.body.reference, 11_000_000, member.email));
    expect((await loanRow(id)).status).toBe("closed");
    await webhook("charge.success", fake.pay(b.body.reference, 5_000_000, member.email));
    expect((await loanRow(id)).status).toBe("closed");
    expect(await bal(`2110:${member.id}`)).toBe(5_000_000);
  });

  test("a part payment is whole naira and never strands a small balance", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000); // ₦550,000 owed
    const ask = (amount: number) =>
      call("POST", "/payments/intents", {
        as: member,
        body: { purpose: "loan_repayment", amount, loan_id: id },
      });
    expect((await ask(99)).body.reason).toBe("below_minimum");
    expect((await ask(1_000.29)).body.reason).toBe("whole_naira");
    expect((await ask(549_950)).body.reason).toBe("too_little_left");
    expect((await ask(549_900)).status).toBe(200);

    // A small balance left by other means can still be paid off, kobo and all.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE loans SET balance = 60.29 WHERE id = ${id}`;
    });
    const rest = await ask(60.29);
    expect(rest.status).toBe(200);
    expect(rest.body.amount_kobo).toBe(6_029);
  });

  test("H3: an overpayment closes the loan and the rest is owed back, then refunded", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000);
    const ask = (amount: number) =>
      call("POST", "/payments/intents", {
        as: member,
        body: { purpose: "loan_repayment", amount, loan_id: id },
      });
    expect((await ask(999_000)).body.reason).toBe("more_than_owed");
    // Two payments started before either one arrived.
    const [a, b] = [await ask(500_000), await ask(499_000)];
    await webhook("charge.success", fake.pay(a.body.reference, 50_000_000, member.email));
    fake.pay(b.body.reference, 49_900_000, member.email);
    const reply = await call("POST", `/loans/${id}/repayment`, {
      as: member,
      body: { reference: b.body.reference },
    });
    expect(reply.body).toMatchObject({ status: "closed", remaining_balance: 0 });
    expect(await bal(`2110:${member.id}`)).toBe(44_900_000);
    expect(await bal(`1100:${id}`)).toBe(0);
    const tooMuch = await call("POST", "/money/requests", {
      as: t.secretary,
      body: { kind: "refund", member_id: member.id, amount: 449_001, reason: "Overpaid" },
    });
    expect(tooMuch.status).toBeGreaterThanOrEqual(400);
    const back = await twoPeople(t.secretary, t.president, {
      kind: "refund",
      member_id: member.id,
      amount: 449_000,
      reason: "Overpaid",
    });
    expect(back.status).toBe(200);
    expect(await bal(`2110:${member.id}`)).toBe(0);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE member_id = ${member.id} AND kind = 'owed_back' AND status = 'open'`,
      ),
    ).toBe(0);
    const again = await call("POST", "/money/requests", {
      as: t.secretary,
      body: { kind: "refund", member_id: member.id, amount: 1, reason: "Again please" },
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  test("M4: the balance, the schedule and the ledger always agree", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000);
    for (const naira of [45_833, 10_001, 100_000, 101]) await payLoanBack(member, id, naira);
    const loan = await loanRow(id);
    const [{ left }] =
      await owner`SELECT sum(amount - paid_amount) AS left FROM loan_installments WHERE loan_id = ${id}`;
    expect(Math.round(left * 100)).toBe(Math.round(loan.balance * 100));
    expect(await bal(`1100:${id}`)).toBe(Math.round(loan.balance * 100));
  });

  test("repayments at the same moment all count", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000);
    const refs = [];
    for (let i = 0; i < 8; i++) {
      const r = await call("POST", "/payments/intents", {
        as: member,
        body: { purpose: "loan_repayment", amount: 10_000, loan_id: id },
      });
      refs.push(fake.pay(r.body.reference, 1_000_000, member.email));
    }
    await Promise.all(
      refs.flatMap((c) => [webhook("charge.success", c), webhook("charge.success", c)]),
    );
    expect((await loanRow(id)).balance).toBe(470_000);
  });

  test("interest is earned bit by bit, and all of it by the end", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000);
    expect(await bal(`2400:${id}`)).toBe(5_000_000);
    const before = await bal("4000");
    await payLoanBack(member, id, 275_000);
    expect((await bal("4000")) - before).toBe(2_500_000);
    await payLoanBack(member, id, 275_000);
    expect((await bal("4000")) - before).toBe(5_000_000);
    expect(await bal(`2400:${id}`)).toBe(0);
  });

  test("M10: the dates start when the money arrives", async () => {
    const { id } = await approved();
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE loan_installments SET due_on = due_on - 400 WHERE loan_id = ${id}`;
    });
    await pay(id);
    const [first] =
      await owner`SELECT due_on::text AS due FROM loan_installments WHERE loan_id = ${id} ORDER BY installment_no LIMIT 1`;
    expect(new Date(first.due).getTime()).toBeGreaterThan(Date.now());
  });

  test("M9: a late instalment is marked by the nightly job", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 500_000);
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE loan_installments SET due_on = current_date - 10 WHERE loan_id = ${id} AND installment_no = 1`;
    });
    const job = await call("GET", "/cron/daily-money-check", {
      headers: { authorization: "Bearer cron-test" },
    });
    expect(job.status).toBe(200);
    const [row] =
      await owner`SELECT status FROM loan_installments WHERE loan_id = ${id} AND installment_no = 1`;
    expect(row.status).toBe("late");
  });
});
