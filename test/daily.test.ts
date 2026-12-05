import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fake } from "./fakePaystack";
import {
  app,
  bal,
  call,
  count,
  newLoan,
  newMember,
  owner,
  paidLoan,
  payContribution,
  settings,
  signLoan,
  team,
  type Team,
} from "./helpers";

let t: Team;
beforeAll(async () => {
  fake.reset();
  t = await team();
});
beforeEach(() => fake.reset());

const runCheck = async () => {
  const res = await call("GET", "/cron/daily-money-check", {
    headers: { authorization: "Bearer cron-test" },
  });
  expect(res.status).toBe(200);
  return Object.fromEntries(res.body.checks.map((c: any) => [c.name, c])) as Record<
    string,
    any
  >;
};

describe("M12: the daily check", () => {
  test("only runs with the secret, or for an admin", async () => {
    expect((await call("GET", "/cron/daily-money-check")).status).toBe(401);
    expect((await call("POST", "/money/checks", { as: t.payer })).status).toBe(200);
  });

  test("finds and credits a payment whose message never came", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    const checks = await runCheck();
    expect(checks.paystack_payments.ok).toBe(true);
    expect(
      await count(
        owner`SELECT count(*) FROM contributions WHERE transaction_ref = ${reference}`,
      ),
    ).toBe(1);
  });

  test("notices a payment whose amount differs", async () => {
    const member = await newMember();
    const { reference, charge } = await payContribution(member, 20_000);
    await runCheck();
    fake.charges.set(reference, { ...charge, amount: 5 });
    expect((await runCheck()).paystack_payments.ok).toBe(false);
  });

  test("a transfer we did not make stops payouts and tells the admins", async () => {
    fake.transfers.set("stolen-1", {
      id: 1,
      reference: "stolen-1",
      amount: 999,
      status: "success",
      transfer_code: "T",
      fee_charged: 0,
      currency: "NGN",
    });
    const checks = await runCheck();
    expect(checks.paystack_transfers.ok).toBe(false);
    const s = await call("GET", "/money/settings", { as: t.boss });
    expect(s.body.payouts_enabled).toBe(false);
    expect(s.body.payouts_stopped_now).toContain("Daily check");
    // Only a super admin, with the password, turns them on again.
    expect(
      (
        await call("PATCH", "/money/settings", {
          as: t.payer,
          confirm: true,
          body: { payouts_enabled: true },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call("PATCH", "/money/settings", { as: t.boss, body: { payouts_enabled: true } }))
        .body.reason,
    ).toBe("confirm_password");
    expect(
      (
        await call("PATCH", "/money/settings", {
          as: t.boss,
          confirm: true,
          body: { payouts_enabled: true },
        })
      ).status,
    ).toBe(200);
  });

  test("finishes a payout whose result was lost, without sending again", async () => {
    const member = await newMember();
    const id = await newLoan(member);
    await signLoan(t, id);
    fake.sendMode = "lost-reply";
    fake.verifyDown = true;
    expect(
      (await call("POST", `/loans/${id}/disburse`, { as: t.payer, confirm: true })).body
        .status,
    ).toBe("unknown");
    fake.verifyDown = false;
    await runCheck();
    const [loan] = await owner`SELECT status FROM loans WHERE id = ${id}`;
    expect(loan.status).toBe("disbursed");
    expect(fake.transfers.size).toBe(1);
  });

  test("notices a loan balance that does not match the ledger", async () => {
    const member = await newMember();
    const id = await paidLoan(t, member, 100_000);
    expect((await runCheck()).loan_balances.ok).toBe(true);
    const set = (naira: number) =>
      owner.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE loans SET balance = ${naira} WHERE id = ${id}`;
      });
    await set(1);
    expect((await runCheck()).loan_balances.ok).toBe(false);
    await set(110_000);
  });

  test("Paystack down is reported, never passed over", async () => {
    const real = process.env.PAYSTACK_BASE_URL;
    const { paystack } = await import("@/lib/paystack");
    const keep = paystack.listSuccessfulTransactions;
    (paystack as any).listSuccessfulTransactions = async () => {
      throw new Error("down");
    };
    const checks = await runCheck();
    (paystack as any).listSuccessfulTransactions = keep;
    expect(checks.paystack_payments.ok).toBe(false);
    expect(process.env.PAYSTACK_BASE_URL).toBe(real);
  });

  test("compares balances when manual settlement is on", async () => {
    await settings({ manual_settlement: true });
    fake.balance = (await bal("1000")) - 1;
    expect((await runCheck()).paystack_balance.ok).toBe(false);
    fake.balance = await bal("1000");
    expect((await runCheck()).paystack_balance.ok).toBe(true);
    fake.settlements = [
      {
        id: 9,
        status: "success",
        currency: "NGN",
        total_amount: 100,
        settlement_date: new Date().toISOString(),
      },
    ];
    fake.balance -= 100;
    const bank = await bal("1010");
    expect((await runCheck()).paystack_balance.ok).toBe(true);
    await runCheck();
    expect((await bal("1010")) - bank).toBe(100);
    await settings({
      manual_settlement: false,
      payouts_enabled: true,
      payouts_stopped_reason: null,
    });
  });
});

describe("admin screens answer", () => {
  test("every money screen loads", async () => {
    for (const path of [
      "/money/settings",
      "/money/summary",
      "/money/cases",
      "/money/cases?status=all",
      "/money/payouts",
      "/money/payouts?status=done",
      "/money/requests",
      "/money/requests?status=pending",
      "/money/ledger/trial-balance",
      "/money/ledger/accounts",
      "/money/ledger/accounts?prefix=2000",
      "/money/ledger/entries",
      "/money/ledger/entries?code=1000&from=2020-01-01&to=2099-01-01",
      "/money/checks",
      "/dividends/status",
      "/dividends/runs",
      "/dividends?year=2026",
      "/loans",
      "/contributions",
      "/members",
      "/admins",
      "/dashboard/summary",
      "/reports/summary?year=2026",
      "/loans/terms",
    ]) {
      const res = await call("GET", path, { as: t.boss });
      expect([path, res.status]).toEqual([path, 200]);
    }
  });

  test("the trial balance has two equal sides and says the same as the lines", async () => {
    const res = await call("GET", "/money/ledger/trial-balance", { as: t.boss });
    expect(res.body.total_debits).toBe(res.body.total_credits);
    const sum = (kinds: string[]) =>
      res.body.accounts
        .filter((a: any) => kinds.includes(a.kind))
        .reduce((s: number, a: any) => s + Math.round(Number(a.balance) * 100), 0);
    expect(sum(["asset", "expense"])).toBe(sum(["liability", "equity", "income"]));
  });

  test("a browser may send the password confirmation header", async () => {
    const res = await app.handle(
      new Request("http://localhost/v1/money/settings", {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-money-confirm",
        },
      }),
    );
    expect(res.headers.get("access-control-allow-headers")).toContain("x-money-confirm");
  });
});
