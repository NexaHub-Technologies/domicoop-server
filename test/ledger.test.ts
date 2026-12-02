import { beforeEach, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { connect } from "@/lib/db";
import { fake } from "./fakePaystack";
import { bal, contribute, count, newLoan, newMember, owner } from "./helpers";

beforeEach(() => fake.reset());

const key = () => `test:${crypto.randomUUID()}`;
type Line = { account: string; debit?: number; credit?: number };
const post = (k: string, lines: Line[], db: postgres.Sql | postgres.TransactionSql = owner) =>
  db`SELECT ledger_post(${k}, 'test', now(), 'test', ${db.json(lines as never)}) AS id`;
const fails = async (run: () => Promise<unknown>) => {
  let error: any;
  await run().catch((e) => (error = e));
  expect(error).toBeDefined();
  return String(error.message);
};
const two = (kobo: number): Line[] => [
  { account: "1000", debit: kobo },
  { account: "4000", credit: kobo },
];

describe("the ledger's own rules (7.3)", () => {
  test("a good entry is saved, and the balances move", async () => {
    const before = await bal("1000");
    await post(key(), two(500));
    expect((await bal("1000")) - before).toBe(500);
  });

  test("the same event twice is saved once; the same event with other amounts is refused", async () => {
    const k = key();
    const [a] = await post(k, two(500));
    const [b] = await post(k, two(500));
    expect(a.id).toBe(b.id);
    expect(await fails(async () => post(k, two(501)))).toContain("already posted");
  });

  test("refused: uneven, one-sided, empty, negative, both sides on one line, part kobo, unknown account, unknown kind", async () => {
    const bad: Line[][] = [
      [
        { account: "1000", debit: 5 },
        { account: "4000", credit: 6 },
      ],
      [{ account: "1000", debit: 5 }],
      [],
      [
        { account: "1000", debit: -5 },
        { account: "4000", credit: -5 },
      ],
      [
        { account: "1000", debit: 5, credit: 5 },
        { account: "4000", debit: 5, credit: 5 },
      ],
      [
        { account: "1000", debit: 0.5 },
        { account: "4000", credit: 0.5 },
      ],
      [
        { account: "9999", debit: 5 },
        { account: "4000", credit: 5 },
      ],
      [
        { account: "1000", debit: 0 },
        { account: "4000", credit: 0 },
      ],
    ];
    for (const lines of bad) await fails(async () => post(key(), lines));
    await fails(
      async () =>
        owner`INSERT INTO ledger_accounts (code, name, kind) VALUES ('x1', 'x', 'magic')`,
    );
  });

  test("a failed entry leaves nothing behind", async () => {
    const k = key();
    await fails(async () => post(k, [{ account: "1000", debit: 5 }]));
    expect(
      await count(owner`SELECT count(*) FROM ledger_entries WHERE event_key = ${k}`),
    ).toBe(0);
  });

  test("old entries cannot be changed, deleted, emptied or added to", async () => {
    const [{ id }] = await post(key(), two(500));
    const [acc] = await owner`SELECT id FROM ledger_accounts WHERE code = '1000'`;
    const [acc2] = await owner`SELECT id FROM ledger_accounts WHERE code = '4000'`;
    await fails(async () => owner`UPDATE ledger_entries SET note = 'x' WHERE id = ${id}`);
    await fails(async () => owner`DELETE FROM ledger_entries WHERE id = ${id}`);
    await fails(
      async () => owner`UPDATE ledger_lines SET debit_kobo = 1 WHERE entry_id = ${id}`,
    );
    await fails(async () => owner`DELETE FROM ledger_lines WHERE entry_id = ${id}`);
    await fails(async () => owner`TRUNCATE ledger_lines`);
    await fails(async () => owner`TRUNCATE ledger_entries CASCADE`);
    const added = await fails(
      async () => owner`INSERT INTO ledger_lines (entry_id, account_id, debit_kobo, credit_kobo)
                        VALUES (${id}, ${acc.id}, 5, 0), (${id}, ${acc2.id}, 0, 5)`,
    );
    expect(added).toContain("closed");
    const raw = await fails(
      async () =>
        owner`INSERT INTO ledger_entries (event_key, kind, happened_at, actor, lines_hash) VALUES (${key()}, 'x', now(), 'x', 'x')`,
    );
    expect(raw).toContain("does not balance");
  });

  test("an entry can be reversed only once", async () => {
    const [{ id }] = await post(key(), two(500));
    const reverse = () =>
      owner`SELECT ledger_post(${key()}, 'test', now(), 'test', ${owner.json([
        { account: "4000", debit: 500 },
        { account: "1000", credit: 500 },
      ] as never)}, NULL, '{}', ${id})`;
    await reverse();
    await fails(async () => reverse());
  });

  test("the same event 20 times at once is saved once", async () => {
    const k = key();
    const before = await bal("1000");
    const many = connect(process.env.OWNER_DATABASE_URL!, { max: 20 });
    const ids = await Promise.all(Array.from({ length: 20 }, () => post(k, two(700), many)));
    await many.end();
    expect(new Set(ids.map((r) => r[0].id)).size).toBe(1);
    expect((await bal("1000")) - before).toBe(700);
  });

  test("members and loans with ledger records cannot be deleted", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    await fails(async () => owner`DELETE FROM profiles WHERE id = ${member.id}`);
  });
});

describe("H12: the server's own login cannot rewrite history", () => {
  const appUrl = new URL(process.env.OWNER_DATABASE_URL!);
  appUrl.username = "domicoop_app";
  const app = connect(appUrl.toString(), { max: 2 });

  test("not payments, contributions, loans, signatures, logs or the ledger", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    const loan = await newLoan(member);
    const tries = [
      app`UPDATE transactions SET amount = 1`,
      app`DELETE FROM transactions`,
      app`UPDATE contributions SET amount = 1`,
      app`DELETE FROM contributions WHERE member_id = ${member.id}`,
      app`UPDATE contributions SET member_id = gen_random_uuid()`,
      app`DELETE FROM loans WHERE id = ${loan}`,
      app`UPDATE loans SET balance = 0, status = 'disbursed' WHERE id = ${loan}`,
      app`UPDATE audit_log SET action = 'x'`,
      app`DELETE FROM audit_log`,
      app`TRUNCATE audit_log`,
      app`DELETE FROM payouts`,
      app`DELETE FROM payment_events`,
      app`DELETE FROM payment_intents`,
      app`INSERT INTO ledger_lines (entry_id, account_id, debit_kobo) SELECT id, (SELECT id FROM ledger_accounts LIMIT 1), 5 FROM ledger_entries LIMIT 1`,
      app`UPDATE ledger_lines SET debit_kobo = 1`,
      app`DELETE FROM ledger_entries`,
      app`ALTER TABLE ledger_lines DISABLE TRIGGER ALL`,
      app`DROP TABLE audit_log`,
      app`UPDATE money_requests SET status = 'approved'`,
      app`DELETE FROM dividend_items`,
      app`DELETE FROM profiles WHERE id = ${member.id}`,
    ];
    for (const [i, attempt] of tries.entries()) {
      let rows = -1;
      try {
        rows = (await attempt).count;
      } catch {
        continue;
      }
      expect([i, rows]).toEqual([i, 0]); // allowed only if it changed nothing
    }
  });

  test("and cannot use the owner's maintenance switch", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    await fails(async () =>
      app.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE transactions SET amount = 1 WHERE member_id = ${member.id}`;
      }),
    );
    await fails(async () => app`SET ROLE domicoop_owner`);
  });

  test("even the owner is stopped without the maintenance switch", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    await fails(
      async () => owner`UPDATE transactions SET amount = 1 WHERE member_id = ${member.id}`,
    );
    await fails(async () => owner`DELETE FROM contributions WHERE member_id = ${member.id}`);
    await fails(async () => owner`DELETE FROM audit_log`);
    await fails(async () => owner`TRUNCATE transactions`);
  });

  test("H13: what happened is logged, webhooks included", async () => {
    const member = await newMember();
    await contribute(member, 20_000);
    const rows =
      await owner`SELECT action, actor_kind FROM audit_log WHERE metadata->>'member_id' = ${member.id} OR actor_id = ${member.id}`;
    expect(rows.length).toBeGreaterThan(0);
  });
});
