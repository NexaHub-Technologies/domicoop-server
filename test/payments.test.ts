import { beforeEach, describe, expect, test } from "bun:test";
import { fake } from "./fakePaystack";
import {
  bal,
  call,
  contribute,
  count,
  ledgerSum,
  monthsAgo,
  newMember,
  owner,
  payContribution,
  settings,
  thisMonth,
  webhook,
} from "./helpers";

beforeEach(() => fake.reset());

const credited = (member: { id: string }) =>
  owner`SELECT coalesce(sum(amount), 0) AS count FROM contributions
         WHERE member_id = ${member.id} AND payment_status = 'success'`;

describe("stealing with a payment reference", () => {
  test("C1: one payment with ? # % or / added is credited once", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    await call("POST", "/contributions/verify", { as: member, body: { reference } });
    for (const tail of [
      "?a=1",
      "?a=2",
      "#z",
      "%20",
      "/",
      "/../" + reference,
      "%3Fa=1",
      " ",
      "\n",
    ]) {
      const res = await call("POST", "/contributions/verify", {
        as: member,
        body: { reference: reference + tail },
      });
      expect([404, 422]).toContain(res.status);
    }
    expect(await count(credited(member))).toBe(20_000);
    expect(await ledgerSum()).toBe(0);
  });

  test("C2: a payout cannot be used as a deposit", async () => {
    const member = await newMember();
    fake.transfers.set("loan-abc", {
      id: 1,
      reference: "loan-abc",
      amount: 50_000_000,
      status: "success",
      transfer_code: "T",
      fee_charged: 0,
      currency: "NGN",
    });
    const before = fake.calls.length;
    for (const reference of [
      "../../transfer/verify/loan-abc",
      "..%2F..%2Ftransfer%2Fverify%2Floan-abc",
      "loan-abc",
    ]) {
      const res = await call("POST", "/contributions/verify", {
        as: member,
        body: { reference },
      });
      expect(res.status).toBe(404);
    }
    expect(fake.calls.length).toBe(before); // Paystack was never even asked
    expect(await count(credited(member))).toBe(0);
  });

  test("C3: nobody can claim or look up someone else's payment", async () => {
    const victim = await newMember();
    const thief = await newMember();
    const { reference, charge } = await payContribution(victim, 20_000);
    const early = await call("POST", "/contributions/verify", {
      as: thief,
      body: { reference },
    });
    expect(early.status).toBe(404);
    await webhook("charge.success", charge);
    const late = await call("POST", "/contributions/verify", {
      as: thief,
      body: { reference },
    });
    expect(late.status).toBe(404);
    expect(late.body.contribution).toBeUndefined();
    expect(await count(credited(victim))).toBe(20_000);
    expect(await count(credited(thief))).toBe(0);
  });

  test("C3: a made-up reference credits nobody, and a real one we did not expect is kept", async () => {
    const thief = await newMember();
    const stray = fake.pay("T1234567890", 3_000_000, "stranger@example.com");
    const res = await call("POST", "/contributions/verify", {
      as: thief,
      body: { reference: stray.reference },
    });
    expect(res.status).toBe(404);
    const before = await bal("2100");
    await webhook("charge.success", stray);
    expect((await bal("2100")) - before).toBe(3_000_000);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${stray.reference} AND status = 'open'`,
      ),
    ).toBe(1);
    expect(await count(credited(thief))).toBe(0);
  });

  test("Paystack answering about another payment is not accepted", async () => {
    const member = await newMember();
    const { reference, charge } = await payContribution(member, 20_000);
    fake.charges.set(reference, { ...charge, reference: "something-else" });
    const res = await call("POST", "/contributions/verify", {
      as: member,
      body: { reference },
    });
    expect(res.status).toBe(404);
    expect(await count(credited(member))).toBe(0);
  });

  test("a contribution reference cannot pay a loan, and the other way round", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    const res = await call("POST", `/loans/${crypto.randomUUID()}/repayment`, {
      as: member,
      body: { reference },
    });
    expect(res.status).toBe(404);
  });

  test("a fake webhook is refused", async () => {
    const { app } = await import("./helpers");
    const res = await app.handle(
      new Request("http://localhost/v1/webhooks/paystack", {
        method: "POST",
        headers: { "x-paystack-signature": "00".repeat(64) },
        body: JSON.stringify({ event: "charge.success", data: { reference: "x" } }),
      }),
    );
    expect(res.status).toBe(401);
  });
});

describe("paying the wrong thing", () => {
  test("wrong amount is kept as unmatched, not credited", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 50_000);
    const charge = fake.pay(reference, 100_00, member.email); // paid ₦100
    const before = await bal("2100");
    const res = await call("POST", "/contributions/verify", {
      as: member,
      body: { reference },
    });
    expect(res.body).toMatchObject({ verified: false, reason: "being_checked" });
    await webhook("charge.success", charge);
    expect(await count(credited(member))).toBe(0);
    expect((await bal("2100")) - before).toBe(100_00);
  });

  test("wrong email is kept as unmatched", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    fake.pay(reference, 2_000_000, "someone-else@example.com");
    const res = await call("POST", "/contributions/verify", {
      as: member,
      body: { reference },
    });
    expect(res.body.verified).toBe(false);
    expect(await count(credited(member))).toBe(0);
  });

  test("wrong currency opens a case and never enters the ledger", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    fake.pay(reference, 2_000_000, member.email, { currency: "USD" });
    await call("POST", "/contributions/verify", { as: member, body: { reference } });
    expect(await count(credited(member))).toBe(0);
    expect(
      await count(
        owner`SELECT count(*) FROM ledger_entries WHERE event_key = ${"charge:" + reference}`,
      ),
    ).toBe(0);
    expect(
      await count(owner`SELECT count(*) FROM payment_cases WHERE reference = ${reference}`),
    ).toBe(1);
  });

  test("an unfinished payment is not credited", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    fake.pay(reference, 2_000_000, member.email, { status: "abandoned" });
    const res = await call("POST", "/contributions/verify", {
      as: member,
      body: { reference },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ verified: false, status: "abandoned" });
    expect(await count(credited(member))).toBe(0);
  });
});

describe("asking to pay", () => {
  test("H11: silly months are refused", async () => {
    const member = await newMember();
    for (const month of ["banana", "1999-01", "2026-13", "2099-01", "2026-1", monthsAgo(14)]) {
      const res = await call("POST", "/payments/intents", {
        as: member,
        body: { purpose: "contribution", amount: 20_000, month },
      });
      expect(res.status).toBe(422);
    }
    const ok = await call("POST", "/payments/intents", {
      as: member,
      body: { purpose: "contribution", amount: 20_000, month: monthsAgo(3) },
    });
    expect(ok.status).toBe(200);
  });

  test("small, negative, huge and part-kobo amounts are refused", async () => {
    const member = await newMember();
    for (const amount of [4_999, 0, -20_000, 20_000.005, 1e300]) {
      const res = await call("POST", "/payments/intents", {
        as: member,
        body: { purpose: "contribution", amount, month: thisMonth() },
      });
      expect(res.status).toBe(422);
    }
  });

  test("suspended and pending members cannot pay in; a setting lets pending ones", async () => {
    const suspended = await newMember({ status: "suspended" });
    const pending = await newMember({ status: "pending" });
    const ask = (as: any) =>
      call("POST", "/payments/intents", {
        as,
        body: { purpose: "contribution", amount: 20_000, month: thisMonth() },
      });
    expect((await ask(suspended)).status).toBe(403);
    expect((await ask(pending)).body.reason).toBe("pending_approval");
    await settings({ allow_pending_contributions: true });
    expect((await ask(pending)).status).toBe(200);
    await settings({ allow_pending_contributions: false });
  });

  test("the app cannot choose its own reference or email", async () => {
    const member = await newMember();
    const res = await call("POST", "/payments/intents", {
      as: member,
      body: {
        purpose: "contribution",
        amount: 20_000,
        month: thisMonth(),
        reference: "mine-12345",
        email: "x@y.z",
      },
    });
    expect(res.body.reference).not.toBe("mine-12345");
    expect(res.body.email).toBe(member.email);
    expect(res.body.amount_kobo).toBe(2_000_000);
  });

  test("H10: members cannot record a contribution by hand", async () => {
    const member = await newMember();
    const res = await call("POST", "/contributions", {
      as: member,
      body: { amount: 50_000, year: 2026, month: thisMonth(), payment_status: "success" },
    });
    expect(res.status).toBe(410);
  });
});

describe("accidents", () => {
  test("H1: the app closes after paying, and the webhook still credits it", async () => {
    const member = await newMember();
    const { charge } = await payContribution(member, 20_000);
    expect((await webhook("charge.success", charge)).status).toBe(200);
    expect(await count(credited(member))).toBe(20_000);
    expect(await bal(`3000:${member.id}`)).toBe(400_000);
    expect(await bal(`2000:${member.id}`)).toBe(1_500_000);
  });

  test("app first then webhook, webhook first then app, and 5 webhooks: one credit", async () => {
    for (const order of [
      ["app", "hook"],
      ["hook", "app"],
      ["hook", "hook", "hook", "hook", "hook", "app"],
    ]) {
      const member = await newMember();
      const { reference, charge } = await payContribution(member, 20_000);
      for (const step of order) {
        if (step === "hook")
          expect((await webhook("charge.success", charge)).status).toBe(200);
        else
          expect(
            (await call("POST", "/contributions/verify", { as: member, body: { reference } }))
              .body.verified,
          ).toBe(true);
      }
      expect(await count(credited(member))).toBe(20_000);
    }
    expect(await ledgerSum()).toBe(0);
  });

  test("20 calls at the same moment: one credit", async () => {
    const member = await newMember();
    const { reference, charge } = await payContribution(member, 20_000);
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? webhook("charge.success", charge)
          : call("POST", "/contributions/verify", { as: member, body: { reference } }),
      ),
    );
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(await count(credited(member))).toBe(20_000);
    expect(
      await count(owner`SELECT count(*) FROM transactions WHERE paystack_ref = ${reference}`),
    ).toBe(1);
  });

  test("Paystack is down: a clear message, nothing credited, and it works later", async () => {
    const member = await newMember();
    const { reference } = await payContribution(member, 20_000);
    fake.verifyDown = true;
    const res = await call("POST", "/contributions/verify", {
      as: member,
      body: { reference },
    });
    expect(res.status).toBe(503);
    expect(res.body.reason).toBe("try_again");
    fake.verifyDown = false;
    expect(
      (await call("POST", "/contributions/verify", { as: member, body: { reference } })).body
        .verified,
    ).toBe(true);
  });

  test("the database fails half-way: nothing is left behind, and the retry credits it", async () => {
    const member = await newMember();
    const { charge } = await payContribution(member, 20_000);
    await owner`ALTER TABLE ledger_accounts ADD CONSTRAINT broken CHECK (member_id IS DISTINCT FROM ${owner.unsafe(`'${member.id}'`)}) NOT VALID`;
    expect((await webhook("charge.success", charge)).status).toBe(500);
    expect(await count(credited(member))).toBe(0);
    expect(
      await count(
        owner`SELECT count(*) FROM transactions WHERE paystack_ref = ${charge.reference}`,
      ),
    ).toBe(0);
    await owner`ALTER TABLE ledger_accounts DROP CONSTRAINT broken`;
    expect((await webhook("charge.success", charge)).status).toBe(200);
    expect(await count(credited(member))).toBe(20_000);
  });

  test("a suspended member's money is kept as unmatched", async () => {
    const member = await newMember();
    const { charge } = await payContribution(member, 20_000);
    await owner`UPDATE profiles SET status = 'suspended' WHERE id = ${member.id}`;
    await webhook("charge.success", charge);
    expect(await count(credited(member))).toBe(0);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${charge.reference} AND kind = 'unmatched_payment'`,
      ),
    ).toBe(1);
  });
});

describe("the split", () => {
  test("shares, social and savings are taken once a month", async () => {
    const member = await newMember();
    const first = await contribute(member, 20_000);
    expect(first).toMatchObject({ shares: 4000, social: 1000, savings: 15000, deposit: 0 });
    const second = await contribute(member, 40_000);
    expect(second).toMatchObject({ shares: 0, social: 0, savings: 31000, deposit: 9000 });
    const other = await contribute(member, 5_500, monthsAgo(1));
    expect(other).toMatchObject({ shares: 5500, social: 0, savings: 0, deposit: 0 });
    const top = await contribute(member, 6_000, monthsAgo(1));
    expect(top).toMatchObject({ shares: 0, social: 1000, savings: 5000, deposit: 0 });
  });

  test("the 'payment' setting splits each payment on its own", async () => {
    await settings({ split_basis: "payment" });
    const member = await newMember();
    await contribute(member, 20_000);
    const second = await contribute(member, 60_000);
    await settings({ split_basis: "month" });
    expect(second).toMatchObject({
      shares: 4000,
      social: 1000,
      savings: 46000,
      deposit: 9000,
    });
  });

  test("two payments at the same moment share one month's limits", async () => {
    const member = await newMember();
    const a = await payContribution(member, 20_000);
    const b = await payContribution(member, 20_000);
    await Promise.all([
      webhook("charge.success", a.charge),
      webhook("charge.success", b.charge),
    ]);
    const [row] =
      await owner`SELECT sum(shares) AS s, sum(social) AS o FROM contributions WHERE member_id = ${member.id}`;
    expect(row).toEqual({ s: 4000, o: 1000 });
  });

  test("M5: Paystack's fee is an expense, and the member gets the full amount", async () => {
    const member = await newMember();
    const [fees, cash] = [await bal("5000"), await bal("1000")];
    await contribute(member, 20_000);
    expect((await bal("5000")) - fees).toBe(40_000);
    expect((await bal("1000")) - cash).toBe(1_960_000);
  });
});
