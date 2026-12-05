import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fake } from "./fakePaystack";
import {
  bal,
  call,
  count,
  newMember,
  owner,
  team,
  twoPeople,
  webhook,
  type Team,
} from "./helpers";

let t: Team;
let windowId: string;
let n = 0;

beforeAll(async () => {
  t = await team();
  await owner`UPDATE registration_windows SET state = 'closed'`;
  const made = await call("POST", "/registration/windows", {
    as: t.boss,
    body: {
      name: "Test intake",
      opens_at: new Date(Date.now() - 86_400_000).toISOString(),
      closes_at: new Date(Date.now() + 86_400_000).toISOString(),
      registration_fee: 20_000,
      social_fee: 1_000,
    },
  });
  windowId = made.body.id;
  await call("POST", `/registration/windows/${windowId}/open`, { as: t.boss });
});
beforeEach(() => fake.reset());

const newEmail = () => `new-${Date.now()}-${n++}@example.com`;
const intent = (email: string) => call("POST", "/registration/intent", { body: { email } });
const apply = (email: string, payment_reference: string) =>
  call("POST", "/registration/apply", {
    body: {
      email,
      password: "long enough 1",
      full_name: "New Person",
      phone: "08000000000",
      address: "1 Test Street",
      bank_name: "Test Bank",
      bank_account: "0123456789",
      bank_code: "058",
      payment_reference,
    },
  });

describe("joining", () => {
  test("paying and applying makes a pending member, once, with the fee in the ledger", async () => {
    const email = newEmail();
    const [income, social, held] = [await bal("4010"), await bal("2300"), await bal("2100")];
    const i = await intent(email);
    expect(i.body.amount_kobo).toBe(2_100_000);
    await webhook("charge.success", fake.pay(i.body.reference, 2_100_000, email));
    expect((await bal("2100")) - held).toBe(2_100_000);
    const done = await apply(email, i.body.reference);
    expect(done.status).toBe(200);
    expect((await bal("2100")) - held).toBe(0);
    expect((await bal("4010")) - income).toBe(2_000_000);
    expect((await bal("2300")) - social).toBe(100_000);
    expect((await apply(newEmail(), i.body.reference)).status).toBe(402);
    expect((await apply(email, i.body.reference)).status).toBe(409);
  });

  test("C1: one fee with ? # or % added opens no more accounts", async () => {
    const email = newEmail();
    const i = await intent(email);
    fake.pay(i.body.reference, 2_100_000, email);
    for (const tail of ["?a=1", "#x", "%20", "/../x"]) {
      expect((await apply(email, i.body.reference + tail)).status).toBe(402);
    }
    expect((await apply(email, i.body.reference)).status).toBe(200);
  });

  test("a payment made for someone else's email does not work", async () => {
    const i = await intent(newEmail());
    fake.pay(i.body.reference, 2_100_000, "x@example.com");
    expect((await apply(newEmail(), i.body.reference)).status).toBe(402);
  });

  test("paying too little is kept, not lost, and makes no account", async () => {
    const email = newEmail();
    const i = await intent(email);
    fake.pay(i.body.reference, 100_000, email);
    expect((await apply(email, i.body.reference)).status).toBe(422);
    expect(await count(owner`SELECT count(*) FROM profiles WHERE email = ${email}`)).toBe(0);
    expect(
      await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${i.body.reference} AND status = 'open'`,
      ),
    ).toBe(1);
  });

  test("20 applications at once with one payment: one account", async () => {
    const email = newEmail();
    const i = await intent(email);
    fake.pay(i.body.reference, 2_100_000, email);
    const all = await Promise.all(
      Array.from({ length: 20 }, () => apply(email, i.body.reference)),
    );
    expect(all.filter((r) => r.status === 200).length).toBe(1);
    expect(await count(owner`SELECT count(*) FROM profiles WHERE email = ${email}`)).toBe(1);
  });

  test("H1: a place that was paid for stays good when the intake fills up", async () => {
    const email = newEmail();
    const i = await intent(email);
    fake.pay(i.body.reference, 2_100_000, email);
    const [w] =
      await owner`SELECT applications_count AS c FROM registration_windows WHERE id = ${windowId}`;
    await call("PATCH", `/registration/windows/${windowId}`, {
      as: t.boss,
      body: { capacity: Math.max(1, w.c) },
    });
    expect((await intent(newEmail())).status).toBe(403);
    expect((await apply(email, i.body.reference)).status).toBe(200);
    await call("PATCH", `/registration/windows/${windowId}`, {
      as: t.boss,
      body: { capacity: null },
    });
  });

  test("M11: two people cannot both start paying for the last place", async () => {
    const [w] =
      await owner`SELECT applications_count AS c FROM registration_windows WHERE id = ${windowId}`;
    const [{ held }] = await owner`
      SELECT count(*)::int AS held FROM payment_intents
       WHERE window_id = ${windowId} AND status IN ('open', 'paid') AND created_at > now() - interval '1 hour'`;
    await call("PATCH", `/registration/windows/${windowId}`, {
      as: t.boss,
      body: { capacity: w.c + held + 1 },
    });
    const both = await Promise.all([intent(newEmail()), intent(newEmail())]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
    await call("PATCH", `/registration/windows/${windowId}`, {
      as: t.boss,
      body: { capacity: null },
    });
  });

  test("M11: the fee cannot change once the intake is open", async () => {
    const res = await call("PATCH", `/registration/windows/${windowId}`, {
      as: t.boss,
      body: { registration_fee: 0 },
    });
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("fee_fixed");
  });

  test("H8: no free accounts, and no approval without the fee or a waiver by two people", async () => {
    const free = await call("POST", "/auth/register", {
      body: {
        email: newEmail(),
        password: "long enough 1",
        full_name: "Free Rider",
        phone: "0800",
        address: "x",
      },
    });
    expect(free.status).toBe(410);
    const member = await newMember({ status: "pending", fee: false });
    const approve = () => call("POST", `/members/${member.id}/approve`, { as: t.payer });
    expect((await approve()).body.reason).toBe("fee_not_paid");
    expect(
      (
        await call("PATCH", `/members/${member.id}`, {
          as: t.payer,
          body: { status: "active" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await twoPeople(t.secretary, t.president, {
          kind: "fee_waiver",
          member_id: member.id,
          reason: "Founding member",
        })
      ).status,
    ).toBe(200);
    expect((await approve()).status).toBe(200);
  });

  test("L3: a very long member number does not stop new approvals", async () => {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE profiles SET member_no = 'DOMICOP-999999999999999999999999' WHERE id = ${(await newMember()).id}`;
    });
    const people = [];
    for (let i = 0; i < 5; i++) people.push(await newMember({ status: "pending", fee: true }));
    const all = await Promise.all(
      people.map((p) => call("POST", `/members/${p.id}/approve`, { as: t.payer })),
    );
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const [{ d }] =
      await owner`SELECT count(DISTINCT member_no)::int AS d FROM profiles WHERE id IN ${owner(people.map((p) => p.id))}`;
    expect(d).toBe(5);
  });
});
