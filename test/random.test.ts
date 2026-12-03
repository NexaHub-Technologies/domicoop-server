/**
 * 10,000 random events, in random order, many at the same time, with Paystack
 * losing replies and repeating messages. Afterwards every total is compared
 * with a separate running count that never looks at the server's database.
 *
 *   RANDOM_EVENTS=500 bun test test/random.test.ts   for a quick run
 */
import { beforeAll, expect, test } from "bun:test";
import { fake, type SendMode } from "./fakePaystack";
import {
  bal,
  call,
  ledgerSum,
  monthsAgo,
  newLoan,
  newMember,
  owner,
  settings,
  signLoan,
  team,
  thisMonth,
  webhook,
  type Person,
  type Team,
} from "./helpers";

const EVENTS = Number(process.env.RANDOM_EVENTS ?? 10_000);
const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)];
const between = (a: number, b: number) => a + Math.floor(Math.random() * (b - a + 1));

let t: Team;
let start: Record<string, number>;
const members: Person[] = [];
/** The separate count, in kobo. What Paystack really did, not what we recorded. */
const paidBy = new Map<string, number>();
const paidOnLoan = new Map<string, { member: string; kobo: number }>();
let stray = 0;
let sentBack = 0;

beforeAll(async () => {
  fake.reset();
  t = await team();
  await settings({ payouts_enabled: true, payouts_stopped_reason: null, ledger_reads: true });
  for (let i = 0; i < 30; i++) members.push(await newMember());
  start = Object.fromEntries(
    await Promise.all(
      ["1000", "2100", "2300", "5000", "5010"].map(async (c) => [c, await bal(c)] as const),
    ),
  );
});

const loose: (() => Promise<unknown>)[] = [];
const later = (run: () => Promise<unknown>) => {
  loose.push(run);
};

async function contribution() {
  const member = pick(members);
  const naira = pick([5_000, 5_500, 20_000, 12_347, between(5_000, 90_000)]);
  const res = await call("POST", "/payments/intents", {
    as: member,
    body: {
      purpose: "contribution",
      amount: naira,
      month: pick([thisMonth(), monthsAgo(1), monthsAgo(2)]),
    },
  });
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  const kobo = Math.round(naira * 100);
  const charge = fake.pay(res.body.reference, kobo, member.email);
  paidBy.set(member.id, (paidBy.get(member.id) ?? 0) + kobo);
  const hook = () => webhook("charge.success", charge);
  const app = () =>
    call("POST", "/contributions/verify", {
      as: member,
      body: { reference: charge.reference },
    });
  const how = Math.random();
  if (how < 0.35) await hook();
  else if (how < 0.6) await app();
  else if (how < 0.8) await Promise.all([hook(), app(), hook()]);
  else if (how < 0.9) later(hook); // the message comes much later
  // The other 10%: nothing ever arrives, and only the daily check can find it.
  if (Math.random() < 0.2) later(hook);
}

async function wrongPayment() {
  const member = pick(members);
  const res = await call("POST", "/payments/intents", {
    as: member,
    body: { purpose: "contribution", amount: 20_000, month: thisMonth() },
  });
  const kobo = between(100, 1_000_000);
  stray += kobo;
  await webhook("charge.success", fake.pay(res.body.reference, kobo, member.email));
}

async function strayPayment() {
  const kobo = between(10_000, 5_000_000);
  stray += kobo;
  await webhook(
    "charge.success",
    fake.pay(`W${crypto.randomUUID().replaceAll("-", "")}`, kobo, "walkin@example.com"),
  );
}

const loanOf = new Map<string, string>();
async function loan() {
  const member = pick(members);
  if (loanOf.has(member.id)) return repay(member);
  loanOf.set(member.id, "busy");
  const id = await newLoan(member, { amount: pick([100_000, 250_000, 333_333]) });
  const [row] = await owner`SELECT amount_requested FROM loans WHERE id = ${id}`;
  await signLoan(t, id, row.amount_requested, pick([2, 3, 7, 12]));
  fake.sendMode = pick<SendMode>([
    "success",
    "success",
    "otp",
    "pending",
    "refuse",
    "failed",
    "lost-reply",
    "html",
  ]);
  const replies = await Promise.all([pay(id), pay(id)]);
  fake.sendMode = "success";
  for (let i = 0; i < 6; i++) {
    const [p] =
      await owner`SELECT * FROM payouts WHERE loan_id = ${id} ORDER BY created_at DESC LIMIT 1`;
    if (!p || p.status === "failed") await pay(id);
    else if (p.status === "otp")
      await call("POST", `/loans/${id}/disburse/finalize`, {
        as: t.payer,
        body: { otp: pick(["123456", "999999"]) },
      });
    else if (p.status === "sent") {
      const transfer = fake.transfers.get(p.reference)!;
      transfer.status = "success";
      await webhook("transfer.success", transfer);
    } else if (p.status === "unknown")
      await call("POST", `/loans/${id}/disburse/check`, { as: t.payer });
    else break;
  }
  if (!replies.length) throw new Error("no reply");
  paidOnLoan.set(id, { member: member.id, kobo: 0 });
  loanOf.set(member.id, id);
}
const pay = (id: string) =>
  call("POST", `/loans/${id}/disburse`, { as: t.payer, confirm: true });

async function repay(member: Person) {
  const id = loanOf.get(member.id);
  if (!id || id === "busy") return;
  const naira = pick([100, 10_000, 33_333, between(100, 60_000)]);
  const res = await call("POST", "/payments/intents", {
    as: member,
    body: { purpose: "loan_repayment", amount: naira, loan_id: id },
  });
  if (res.status !== 200) {
    if (res.body.reason === "more_than_owed") return;
    // Closed: may borrow again. Another worker may have done so already. A loan
    // whose payout failed is refused too, but is still open.
    const [{ status }] = await owner`SELECT status FROM loans WHERE id = ${id}`;
    if (status === "closed" && loanOf.get(member.id) === id) loanOf.delete(member.id);
    return;
  }
  const kobo = Math.round(naira * 100);
  const charge = fake.pay(res.body.reference, kobo, member.email);
  paidOnLoan.get(id)!.kobo += kobo;
  const hook = () => webhook("charge.success", charge);
  if (Math.random() < 0.3) later(hook);
  else
    await Promise.all([
      hook(),
      call("POST", `/loans/${id}/repayment`, {
        as: member,
        body: { reference: charge.reference },
      }),
    ]);
}

async function withdrawal() {
  const member = pick(members);
  const asked = await call("POST", "/money/requests", {
    as: t.secretary,
    body: {
      kind: "withdrawal",
      member_id: member.id,
      savings: between(1, 30_000),
      reason: "Random withdrawal",
    },
  });
  if (asked.status !== 201) return;
  fake.sendMode = pick<SendMode>(["success", "success", "refuse", "failed", "lost-reply"]);
  await Promise.all(
    [1, 2].map(() =>
      call("POST", `/money/requests/${asked.body.id}/approve`, {
        as: t.president,
        confirm: true,
      }),
    ),
  );
  fake.sendMode = "success";
}

async function refundStray() {
  const [c] =
    await owner`SELECT reference, amount_kobo FROM payment_cases WHERE kind = 'unmatched_payment' AND status = 'open' AND reference LIKE 'W%' ORDER BY random() LIMIT 1`;
  if (!c) return;
  const asked = await call("POST", "/money/requests", {
    as: t.secretary,
    body: { kind: "refund_payer", reference: c.reference, reason: "Random refund" },
  });
  if (asked.status !== 201) return;
  const done = await call("POST", `/money/requests/${asked.body.id}/approve`, {
    as: t.president,
    confirm: true,
  });
  if (done.status !== 200) return;
  sentBack += Number(c.amount_kobo);
  const event = {
    id: `rf-${c.reference}`,
    transaction_reference: c.reference,
    refund_reference: `rf-${c.reference}`,
    amount: Number(c.amount_kobo),
    status: "processed",
  };
  await Promise.all([webhook("refund.processed", event), webhook("refund.processed", event)]);
}

test(`${EVENTS} random events: every total still agrees`, async () => {
  const errors: unknown[] = [];
  let done = 0;
  const worker = async () => {
    while (done < EVENTS) {
      done += 1;
      const r = Math.random();
      const run =
        r < 0.6
          ? contribution
          : r < 0.65
            ? wrongPayment
            : r < 0.68
              ? strayPayment
              : r < 0.93
                ? loan
                : r < 0.96
                  ? withdrawal
                  : r < 0.97
                    ? refundStray
                    : async () =>
                        loose.length && loose.splice(between(0, loose.length - 1), 1)[0]();
      await (run as () => Promise<unknown>)().catch((e) => errors.push(e));
    }
  };
  // One worker changes how Paystack behaves, so withdrawals and loans may
  // see each other's mode. That is on purpose.
  await Promise.all(Array.from({ length: 8 }, worker));
  await Promise.all(loose.splice(0).map((run) => run().catch((e) => errors.push(e))));
  expect(errors.slice(0, 3)).toEqual([]);

  const check = await call("POST", "/money/checks", { as: t.boss });
  const failed = check.body.checks.filter((c: any) => !c.ok);
  expect(failed).toEqual([]);

  // 1. Both sides of the whole ledger.
  expect(await ledgerSum()).toBe(0);

  // 2. Members: everything they paid, less what was paid out to them.
  const out = new Map<string, number>();
  const rows =
    await owner`SELECT member_id, purpose, reference FROM payouts WHERE purpose = 'withdrawal'`;
  for (const p of rows) {
    const transfer = fake.transfers.get(p.reference);
    if (transfer?.status === "success")
      out.set(p.member_id, (out.get(p.member_id) ?? 0) + transfer.amount);
  }
  let social = 0;
  for (const m of members) {
    const held =
      (await bal(`2000:${m.id}`)) + (await bal(`2010:${m.id}`)) + (await bal(`3000:${m.id}`));
    const [{ s }] =
      await owner`SELECT coalesce(round(sum(social) * 100), 0)::bigint AS s FROM contributions WHERE member_id = ${m.id} AND payment_status = 'success'`;
    social += s;
    expect(held + s).toBe((paidBy.get(m.id) ?? 0) - (out.get(m.id) ?? 0));
  }
  expect((await bal("2300")) - start["2300"]).toBe(social);

  // 3. Loans: what was lent, plus interest, less what was paid. Never below zero; the rest is owed back.
  for (const [id, { kobo }] of paidOnLoan) {
    const [l] = await owner`SELECT * FROM loans WHERE id = ${id}`;
    const lent = [...fake.transfers.values()].filter((x) => x.status === "success");
    const [p] = await owner`SELECT * FROM payouts WHERE loan_id = ${id} AND status = 'done'`;
    const sent = p && lent.some((x) => x.reference === p.reference);
    const [{ total }] =
      await owner`SELECT coalesce(round(sum(amount) * 100), 0)::bigint AS total FROM loan_installments WHERE loan_id = ${id}`;
    expect(Boolean(sent)).toBe(["disbursed", "repaying", "closed"].includes(l.status));
    if (!sent) continue;
    const left = Math.max(0, total - kobo);
    expect(Math.round(l.balance * 100)).toBe(left);
    expect(await bal(`1100:${id}`)).toBe(left);
    expect(l.status === "closed").toBe(left === 0);
  }

  // 4. Nobody was paid twice, and nobody was paid too much.
  const twice =
    await owner`SELECT loan_id FROM payouts WHERE loan_id IS NOT NULL AND status = 'done' GROUP BY loan_id HAVING count(*) > 1`;
  expect(twice.length).toBe(0);
  const known = await owner`SELECT reference FROM payouts`;
  const mine = new Set(known.map((r) => r.reference));
  expect([...fake.transfers.keys()].filter((r) => !mine.has(r))).toEqual([]);

  // 5. The money at Paystack: in, less fees, less what left.
  const charges = [...fake.charges.values()];
  const received = charges.reduce((s, c) => s + c.amount - c.fees, 0);
  const left = [...fake.transfers.values()]
    .filter((x) => x.status === "success")
    .reduce((s, x) => s + x.amount + x.fee_charged, 0);
  const moving = [...fake.transfers.values()]
    .filter((x) => ["otp", "pending"].includes(x.status))
    .reduce((s, x) => s + x.amount, 0);
  expect((await bal("1000")) - start["1000"]).toBe(received - left - moving - sentBack);

  // 6. Money we could not place is all still there.
  expect((await bal("2100")) - start["2100"]).toBe(stray - sentBack);
  expect((await bal("5000")) - start["5000"]).toBe(charges.reduce((s, c) => s + c.fees, 0));
  console.log(
    `${EVENTS} events: ${charges.length} payments, ${fake.transfers.size} transfers, ${paidOnLoan.size} loans, ${rows.length} withdrawals.`,
  );
}, 900_000);
