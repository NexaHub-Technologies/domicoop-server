import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fake } from "./fakePaystack";
import {
  bal,
  call,
  contribute,
  count,
  ledgerSum,
  newMember,
  owner,
  paidLoan,
  payContribution,
  payLoanBack,
  settings,
  team,
  thisMonth,
  twoPeople,
  webhook,
  type Team,
} from "./helpers";

let t: Team;
beforeAll(async () => {
  t = await team();
});
beforeEach(() => fake.reset());

const ask = (body: Record<string, unknown>, as = t.secretary) =>
  call("POST", "/money/requests", { as, body });
const ok = (body: Record<string, unknown>) => twoPeople(t.secretary, t.president, body);
const today = new Date().toISOString().slice(0, 10);
const deposit = (member_id: string, over: Record<string, unknown> = {}) => ({
  kind: "manual_payment",
  member_id,
  amount: 20_000,
  purpose: "contribution",
  month: thisMonth(),
  received_in: "bank",
  received_on: today,
  proof: "Bank slip 123",
  reason: "Paid into our bank",
  ...over,
});

describe("two people", () => {
  test("nobody approves their own request, or one about themselves", async () => {
    const member = await newMember();
    const asked = await ask(deposit(member.id));
    expect(asked.status).toBe(201);
    const approve = (as: any) =>
      call("POST", `/money/requests/${asked.body.id}/approve`, { as, confirm: true });
    expect((await approve(t.secretary)).body.reason).toBe("same_person");
    expect((await approve(t.payer)).body.reason).toBe("not_allowed"); // no office
    expect(
      (await call("POST", `/money/requests/${asked.body.id}/approve`, { as: t.president }))
        .body.reason,
    ).toBe("confirm_password");
    const both = await Promise.all([approve(t.president), approve(t.president)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await count(owner`SELECT count(*) FROM contributions WHERE member_id = ${member.id}`),
    ).toBe(1);

    await owner`INSERT INTO admin_profiles (id, full_name, email, is_super_admin) VALUES (${member.id}, 'Member Admin', ${member.email}, true)`;
    expect((await ask(deposit(member.id), member)).body.reason).toBe("own_money");
    const other = await ask(deposit(member.id));
    expect(
      (
        await call("POST", `/money/requests/${other.body.id}/approve`, {
          as: member,
          confirm: true,
        })
      ).body.reason,
    ).toBe("own_money");
  });

  test("an approved or rejected request cannot be changed in the database", async () => {
    const asked = await ask(deposit((await newMember()).id));
    await call("POST", `/money/requests/${asked.body.id}/reject`, {
      as: t.president,
      body: { note: "No slip attached" },
    });
    await expect(
      (async () =>
        owner`UPDATE money_requests SET status = 'approved' WHERE id = ${asked.body.id}`)(),
    ).rejects.toThrow();
    await expect(
      (async () =>
        owner`UPDATE money_requests SET amount_kobo = 1 WHERE id = ${asked.body.id}`)(),
    ).rejects.toThrow();
  });

  test("members cannot reach any of it", async () => {
    const member = await newMember();
    for (const [m, p] of [
      ["GET", "/money/payouts"],
      ["GET", "/money/settings"],
      ["POST", "/money/requests"],
      ["GET", "/money/ledger/trial-balance"],
      ["POST", "/money/checks"],
    ] as const) {
      expect(
        (await call(m, p, { as: member, body: m === "POST" ? {} : undefined })).status,
      ).toBe(403);
    }
  });
});

describe("L4: cash and bank transfers", () => {
  test("a bank deposit is split like any other, and lands in the bank account", async () => {
    const member = await newMember();
    const before = await bal("1010");
    expect((await ok(deposit(member.id))).status).toBe(200);
    expect((await bal("1010")) - before).toBe(2_000_000);
    expect(await bal(`3000:${member.id}`)).toBe(400_000);
  });

  test("a cash loan repayment lowers the loan", async () => {
    const member = await newMember();
    const loan = await paidLoan(t, member, 100_000);
    const res = await ok(
      deposit(member.id, {
        purpose: "loan_repayment",
        loan_id: loan,
        amount: 10_000,
        received_in: "cash",
      }),
    );
    expect(res.status).toBe(200);
    expect(await bal(`1100:${loan}`)).toBe(10_000_000);
  });

  test("future dates, missing proof and other people's loans are refused", async () => {
    const member = await newMember();
    expect((await ask(deposit(member.id, { received_on: "2099-01-01" }))).status).toBe(422);
    expect((await ask(deposit(member.id, { proof: undefined }))).status).toBe(422);
    const loan = await paidLoan(t, await newMember(), 100_000);
    expect(
      (await ask(deposit(member.id, { purpose: "loan_repayment", loan_id: loan }))).status,
    ).toBe(422);
  });
});

describe("unmatched money", () => {
  const stray = async (kobo = 2_000_000) => {
    const charge = fake.pay(
      `T${crypto.randomUUID().replaceAll("-", "")}`,
      kobo,
      "walk-in@example.com",
    );
    await webhook("charge.success", charge);
    return charge.reference;
  };

  test("is placed on a member once, and the case closes", async () => {
    const reference = await stray();
    const member = await newMember();
    const body = {
      kind: "place_payment",
      reference,
      member_id: member.id,
      purpose: "contribution",
      month: thisMonth(),
      reason: "Payer showed the receipt",
    };
    const [a, b] = [await ask(body), await ask(body)];
    const approve = (id: string) =>
      call("POST", `/money/requests/${id}/approve`, { as: t.president, confirm: true });
    expect((await approve(a.body.id)).status).toBe(200);
    expect((await approve(b.body.id)).body.reason).toBe("already_handled");
    expect(await bal(`2000:${member.id}`)).toBe(1_500_000);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${reference} AND status = 'closed'`,
      ),
    ).toBe(1);
  });

  test("too small for a contribution is refused when asked, not at the end", async () => {
    const reference = await stray(400_000);
    const member = await newMember();
    const res = await ask({
      kind: "place_payment",
      reference,
      member_id: member.id,
      purpose: "contribution",
      month: thisMonth(),
      reason: "Payer showed the receipt",
    });
    expect(res.status).toBe(422);
    expect(res.body.reason).toBe("below_minimum");
  });

  test("its case cannot simply be closed", async () => {
    const reference = await stray();
    const [c] = await owner`SELECT id FROM payment_cases WHERE reference = ${reference}`;
    expect(
      (
        await call("POST", `/money/cases/${c.id}/close`, {
          as: t.payer,
          body: { resolution: "Never mind this" },
        })
      ).body.reason,
    ).toBe("money_still_held");
  });

  test("is sent back to the payer once, and Paystack's message clears it", async () => {
    const reference = await stray();
    const [held, aside] = [await bal("2100"), await bal("1300")];
    expect(
      (await ok({ kind: "refund_payer", reference, reason: "Not one of our members" })).status,
    ).toBe(200);
    expect(fake.refunds.length).toBe(1);
    expect(
      (await ask({ kind: "refund_payer", reference, reason: "Again please" })).status,
    ).toBeGreaterThanOrEqual(400);
    const event = {
      id: 77,
      transaction_reference: reference,
      refund_reference: `R-${reference}`,
      amount: 2_000_000,
      status: "processed",
    };
    await webhook("refund.processed", event);
    await webhook("refund.processed", event);
    expect((await bal("2100")) - held).toBe(-2_000_000);
    expect((await bal("1300")) - aside).toBe(0);
  });

  test("a refund Paystack refuses can be tried again, or placed on a member", async () => {
    const reference = await stray();
    const openCases = () =>
      count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${reference} AND kind = 'unmatched_payment' AND status = 'open'`,
      );
    const [held, aside] = [await bal("2100"), await bal("1300")];
    fake.refundMode = "refuse";
    for (let i = 0; i < 2; i++) {
      expect(
        (await ok({ kind: "refund_payer", reference, reason: "Not one of our members" })).body
          .reason,
      ).toBe("refund_refused");
      expect(await bal("2100")).toBe(held);
      expect(await openCases()).toBe(1);
    }
    // A late "failed" message about the same refund changes nothing.
    await webhook("refund.failed", {
      id: 81,
      transaction_reference: reference,
      refund_reference: `R9-${reference}`,
      amount: 2_000_000,
      status: "failed",
    });
    expect(await bal("2100")).toBe(held);
    fake.refundMode = "ok";
    expect(
      (await ok({ kind: "refund_payer", reference, reason: "Third time lucky" })).status,
    ).toBe(200);
    expect(await openCases()).toBe(0);
    // Paystack accepted it, then could not finish it.
    await webhook("refund.failed", {
      id: 82,
      transaction_reference: reference,
      refund_reference: `R10-${reference}`,
      amount: 2_000_000,
      status: "failed",
    });
    expect(await bal("2100")).toBe(held);
    expect(await openCases()).toBe(1);
    const member = await newMember();
    expect(
      (
        await ok({
          kind: "place_payment",
          reference,
          member_id: member.id,
          purpose: "contribution",
          month: thisMonth(),
          reason: "Found the payer",
        })
      ).status,
    ).toBe(200);
    expect(await openCases()).toBe(0);
    expect([(await bal("2100")) - held, (await bal("1300")) - aside]).toEqual([-2_000_000, 0]);
  });

  test("a part-refund on Paystack's site leaves the rest waiting", async () => {
    const reference = await stray();
    const [held, aside] = [await bal("2100"), await bal("1300")];
    const part = (n: number, amount: number) =>
      webhook("refund.processed", {
        id: `p${n}-${reference}`,
        transaction_reference: reference,
        refund_reference: `p${n}-${reference}`,
        amount,
        status: "processed",
      });
    await part(1, 500_000);
    const [c] =
      await owner`SELECT status, amount_kobo FROM payment_cases WHERE case_key = ${"unmatched:" + reference}`;
    expect(c).toEqual({ status: "open", amount_kobo: 1_500_000 });
    await part(2, 1_500_000);
    expect([(await bal("2100")) - held, (await bal("1300")) - aside]).toEqual([-2_000_000, 0]);
    expect(
      (
        await owner`SELECT status FROM payment_cases WHERE case_key = ${"unmatched:" + reference}`
      )[0].status,
    ).toBe("closed");
  });

  test("a refund made on Paystack's own site is recorded too", async () => {
    const reference = await stray();
    const held = await bal("2100");
    await webhook("refund.processed", {
      id: 78,
      transaction_reference: reference,
      refund_reference: `R2-${reference}`,
      amount: 2_000_000,
      status: "processed",
    });
    expect((await bal("2100")) - held).toBe(-2_000_000);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${reference} AND kind = 'unmatched_payment' AND status = 'open'`,
      ),
    ).toBe(0);
  });
});

describe("H6: refunds and disputes", () => {
  test("a refunded contribution asks for a reversal, and reversing takes the credit back", async () => {
    const member = await newMember();
    const { reference, charge } = await payContribution(member, 20_000);
    await webhook("charge.success", charge);
    await webhook("refund.processed", {
      id: 90,
      transaction_reference: reference,
      refund_reference: `R3-${reference}`,
      amount: 2_000_000,
      status: "processed",
    });
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE case_key = ${"refund-credited:" + reference} AND status = 'open'`,
      ),
    ).toBe(1);
    expect(
      (await ok({ kind: "reverse_payment", reference, reason: "Paystack sent it back" }))
        .status,
    ).toBe(200);
    for (const p of ["2000", "2010", "3000"]) expect(await bal(`${p}:${member.id}`)).toBe(0);
    const [c] =
      await owner`SELECT payment_status FROM contributions WHERE transaction_ref = ${reference}`;
    expect(c.payment_status).toBe("reversed");
    const mine = await call("GET", "/contributions/me", { as: member });
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ total_balance: 0, total_savings: 0, total_shares: 0 });
    expect(
      (await ask({ kind: "reverse_payment", reference, reason: "Again please" })).status,
    ).toBe(409);
    expect(await ledgerSum()).toBe(0);
  });

  test("a reversed repayment is owed again, and a closed loan opens again", async () => {
    const member = await newMember();
    const loan = await paidLoan(t, member, 100_000);
    const { reference } = await payLoanBack(member, loan, 110_000);
    expect(
      (await ok({ kind: "reverse_payment", reference, reason: "Card dispute lost" })).status,
    ).toBe(200);
    const [row] = await owner`SELECT status, balance FROM loans WHERE id = ${loan}`;
    expect(row).toEqual({ status: "repaying", balance: 110_000 });
    expect(await bal(`1100:${loan}`)).toBe(11_000_000);
    const [{ paid }] =
      await owner`SELECT sum(paid_amount) AS paid FROM loan_installments WHERE loan_id = ${loan}`;
    expect(paid).toBe(0);
  });

  test("a dispute opens a case and blocks money going out", async () => {
    await settings({ ledger_reads: true });
    const member = await newMember();
    const { reference, charge } = await payContribution(member, 20_000);
    await webhook("charge.success", charge);
    await webhook("charge.dispute.create", {
      id: 5,
      status: "awaiting-merchant-feedback",
      transaction: { reference, amount: 2_000_000 },
      refund_amount: 2_000_000,
    });
    expect(
      (
        await ask({
          kind: "withdrawal",
          member_id: member.id,
          savings: 100,
          reason: "School fees",
        })
      ).body.reason,
    ).toBe("dispute_open");
    await settings({ ledger_reads: false });
  });
});

describe("withdrawals", () => {
  test("need the ledger to be official, enough savings, no loan, and two people", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    const body = {
      kind: "withdrawal",
      member_id: member.id,
      savings: 10_000,
      reason: "School fees",
    };
    expect((await ask(body)).body.reason).toBe("ledger_not_official");
    await settings({ ledger_reads: true });
    expect((await ask({ ...body, savings: 15_001 })).status).toBeGreaterThanOrEqual(400);
    expect(
      (await ask({ ...body, savings: 15_000, deposit: 1 })).status,
    ).toBeGreaterThanOrEqual(400);
    const two = [await ask(body), await ask(body)];
    const done = await Promise.all(
      two.map((r) =>
        call("POST", `/money/requests/${r.body.id}/approve`, {
          as: t.president,
          confirm: true,
        }),
      ),
    );
    expect(done.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await bal(`2000:${member.id}`)).toBe(500_000);
    await settings({ ledger_reads: false });
  });

  test("a failed withdrawal leaves the savings alone", async () => {
    await settings({ ledger_reads: true });
    const member = await newMember();
    await contribute(member, 20_000);
    fake.sendMode = "refuse";
    await ok({
      kind: "withdrawal",
      member_id: member.id,
      savings: 10_000,
      reason: "School fees",
    });
    expect(await bal(`2000:${member.id}`)).toBe(1_500_000);
    await settings({ ledger_reads: false });
  });
});

describe("write-offs and corrections", () => {
  test("a write-off clears the loan and only the unpaid part is a loss", async () => {
    const member = await newMember();
    const loan = await paidLoan(t, member, 100_000);
    await payLoanBack(member, loan, 55_000);
    const loss = await bal("5020");
    expect(
      (await ok({ kind: "write_off", loan_id: loan, reason: "Member passed away" })).status,
    ).toBe(200);
    expect((await bal("5020")) - loss).toBe(5_000_000);
    for (const p of ["1100", "2400"]) expect(await bal(`${p}:${loan}`)).toBe(0);
  });

  test("a correction must have two equal sides", async () => {
    const lines = (d: number, c: number) => [
      { account: "1010", debit: d },
      { account: "3900", credit: c },
    ];
    expect(
      (await ask({ kind: "correction", lines: lines(100, 99), reason: "Opening balance" }))
        .body.reason,
    ).toBe("not_balanced");
    const before = await bal("1010");
    expect(
      (await ok({ kind: "correction", lines: lines(100, 100), reason: "Opening balance" }))
        .status,
    ).toBe(200);
    expect((await bal("1010")) - before).toBe(10_000);
  });
});
