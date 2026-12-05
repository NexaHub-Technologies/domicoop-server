import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { divide } from "@/services/money/dividends";
import { fake } from "./fakePaystack";
import {
  bal,
  call,
  count,
  ledgerSum,
  newMember,
  owner,
  settings,
  team,
  twoPeople,
  type Person,
  type Team,
} from "./helpers";

let t: Team;
const members: Person[] = [];
const year = new Date().getUTCFullYear() - 1;

beforeAll(async () => {
  fake.reset();
  t = await team();
  await owner`UPDATE profiles SET status = 'suspended' WHERE status <> 'closed'`;
  for (const amount of [20_000, 33_333, 50_001]) {
    const m = await newMember();
    members.push(m);
    const res = await twoPeople(t.secretary, t.president, {
      kind: "manual_payment",
      member_id: m.id,
      amount,
      purpose: "contribution",
      month: `${year}-12`,
      received_in: "bank",
      received_on: `${year}-06-01`,
      proof: "Slip",
      reason: "Last year's deposit",
    });
    expect(res.status).toBe(200);
  }
  const joiner = await newMember({ status: "pending", fee: false });
  await twoPeople(t.secretary, t.president, {
    kind: "manual_payment",
    member_id: joiner.id,
    amount: 100_000,
    purpose: "registration",
    received_in: "bank",
    received_on: `${year}-06-01`,
    proof: "Slip",
    reason: "Joining fee in cash",
  });
});
beforeEach(() => fake.reset());

const create = (total_amount: number) =>
  call("POST", "/dividends/runs", { as: t.boss, confirm: true, body: { year, total_amount } });

describe("C6: dividends", () => {
  test("every kobo is shared, whatever the numbers", () => {
    for (let i = 0; i < 2_000; i++) {
      const people = Array.from({ length: 1 + Math.floor(Math.random() * 40) }, () => ({
        weight: 1 + Math.floor(Math.random() * 1e11),
      }));
      const pool = 1 + Math.floor(Math.random() * 1e12);
      const parts = divide(pool, people);
      expect(parts.reduce((s, p) => s + p.part, 0)).toBe(pool);
      expect(parts.every((p) => Number.isSafeInteger(p.part) && p.part >= 0)).toBe(true);
    }
  });

  test("the old way of paying a browser's list is gone", async () => {
    expect(
      (
        await call("POST", "/dividends/distribute", {
          as: t.boss,
          body: { year, distributions: [] },
        })
      ).status,
    ).toBe(410);
  });

  test("off by default, and needs a closed year", async () => {
    expect((await create(1000)).body.reason).toBe("dividends_off");
    await settings({ dividends_enabled: true });
    expect((await create(1000)).body.reason).toBe("year_not_closed");
  });

  test("the whole flow: close, freeze, sign by two, pay by a third, once each", async () => {
    const closed = await twoPeople(t.secretary, t.president, {
      kind: "close_year",
      year,
      reason: "Books are done",
    });
    expect(closed.status).toBe(200);
    expect(await bal("3100")).toBe(closed.body.result.surplus * 100);
    expect(
      (
        await twoPeople(t.secretary, t.president, {
          kind: "close_year",
          year,
          reason: "Books are done",
        })
      ).body.reason,
    ).toBe("year_closed");

    expect((await create(closed.body.result.surplus + 0.01)).body.reason).toBe(
      "more_than_surplus",
    );
    const run = await create(10_000.01);
    expect(run.status).toBe(200);
    expect((await create(1_000)).body.reason).toBe("run_exists");
    const id = run.body.id;
    const items = await owner`SELECT * FROM dividend_items WHERE run_id = ${id}`;
    expect(items.map((i) => i.member_id).sort()).toEqual(members.map((m) => m.id).sort());
    expect(items.reduce((s, i) => s + i.amount_kobo, 0)).toBe(1_000_001);

    const pay = (as: Person) =>
      call("POST", `/dividends/runs/${id}/pay`, { as, confirm: true });
    const sign = (as: Person) =>
      call("POST", `/dividends/runs/${id}/sign`, { as, confirm: true });
    expect((await pay(t.payer)).body.reason).toBe("wrong_status");
    expect((await sign(t.payer)).status).toBe(403);
    expect((await sign(t.secretary)).status).toBe(200);
    expect((await sign(t.secretary)).body.reason).toBe("already_signed");
    expect((await pay(t.payer)).body.reason).toBe("wrong_status");
    expect((await sign(t.president)).body.status).toBe("approved");
    await settings({ payer_must_not_sign: true });
    expect((await pay(t.secretary)).body.reason).toBe("payer_signed");
    await settings({ payer_must_not_sign: false });

    const all = await Promise.all([pay(t.secretary), pay(t.president), pay(t.payer)]);
    expect(all.some((r) => r.status === 200)).toBe(true);
    await pay(t.president);
    expect(fake.transfers.size).toBe(3);
    expect([...fake.transfers.values()].reduce((s, x) => s + x.amount, 0)).toBe(1_000_001);
    expect(
      await count(
        owner`SELECT count(*) FROM dividends WHERE year = ${year} AND status = 'success'`,
      ),
    ).toBe(3);
    for (const m of members) expect(await bal(`2200:${m.id}`)).toBe(0);
    expect(await ledgerSum()).toBe(0);
  });

  test("a frozen list cannot be edited in the database", async () => {
    const [item] = await owner`SELECT * FROM dividend_items LIMIT 1`;
    await expect(
      (async () =>
        owner`UPDATE dividend_items SET amount_kobo = amount_kobo + 1 WHERE id = ${item.id}`)(),
    ).rejects.toThrow();
    await expect(
      (async () => owner`DELETE FROM dividend_items WHERE id = ${item.id}`)(),
    ).rejects.toThrow();
    await expect(
      (async () =>
        owner`INSERT INTO dividend_items (run_id, member_id, base_kobo, amount_kobo) VALUES (${item.run_id}, ${t.payer.id}, 1, 1)`)(),
    ).rejects.toThrow();
  });
});
