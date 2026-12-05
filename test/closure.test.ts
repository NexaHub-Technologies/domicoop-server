import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Expo } from "expo-server-sdk";
import {
  notificationSocketHandlers,
  upgradeNotificationSocket,
} from "@/realtime/notificationSocket";
import { closureBlockers } from "@/services/accountClosure";
import { NotificationService } from "@/services/notificationService";
import { fake } from "./fakePaystack";
import {
  app,
  bal,
  call,
  contribute,
  count,
  ledgerSum,
  newAdmin,
  newLoan,
  newMember,
  owner,
  payContribution,
  settings,
  signLoan,
  team,
  thisMonth,
  twoPeople,
  webhook,
  type Person,
  type Team,
} from "./helpers";

const CLOSED = {
  status: 403,
  body: {
    error: "This account is closed. Contact the office if you need your records.",
    reason: "account_closed",
  },
};

let t: Team;
let next = 1;

beforeAll(async () => {
  fake.reset();
  t = await team();
});
beforeEach(() => settings({ ledger_reads: true }));
afterEach(() => settings({ ledger_reads: false }));

/** A member with nothing to settle, and an account and phone nobody shares. */
async function plainMember(status = "active", full_name = "Ada Obi"): Promise<Person> {
  const account = `77${String(next++).padStart(8, "0")}`;
  const member = await newMember({ status, bank_account: account, full_name });
  await owner`UPDATE profiles SET phone = ${`0${account}`} WHERE id = ${member.id}`;
  return member;
}

const ask = (member: Person, body?: unknown) =>
  call("POST", "/members/me/closure-request", { as: member, confirm: true, body });

async function asked(member: Person): Promise<string> {
  const res = await ask(member);
  if (res.status !== 201) throw new Error(JSON.stringify(res));
  return res.body.request.id;
}

const close = (admin: Person, id: string) =>
  call("POST", `/members/closure-requests/${id}/close`, { as: admin, confirm: true });

async function closed(member: Person): Promise<string> {
  const id = await asked(member);
  const res = await close(t.payer, id);
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  return id;
}

async function signIn(person: Person): Promise<string> {
  const res = await call("POST", "/auth/login", {
    body: { email: person.email, password: person.password },
  });
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  return res.body.refresh_token;
}

const statusOf = async (member: Person) =>
  (await owner`SELECT status FROM profiles WHERE id = ${member.id}`)[0].status;

const codes = async (member: Person): Promise<string[]> =>
  (await closureBlockers([member.id])).get(member.id)!.map((b) => b.code);

/** Put money in one of a member's ledger accounts, or take it out. */
async function give(member: Person, prefix: string, kobo: number): Promise<void> {
  if (!kobo) return;
  const code = `${prefix}:${member.id}`;
  const kind = prefix === "3000" ? "equity" : "liability";
  await owner`
    INSERT INTO ledger_accounts (code, name, kind, member_id)
    VALUES (${code}, 'Test', ${kind}, ${member.id}) ON CONFLICT (code) DO NOTHING
  `;
  const side = kobo > 0 ? ["debit", "credit"] : ["credit", "debit"];
  const lines = [
    { account: "1010", [side[0]]: Math.abs(kobo) },
    { account: code, [side[1]]: Math.abs(kobo) },
  ];
  await owner`
    SELECT ledger_post(${`test:${crypto.randomUUID()}`}, 'correction', now(), 'job',
                       ${owner.json(lines)}, NULL, '{}'::jsonb, NULL, NULL)
  `;
}

describe("asking to close", () => {
  test("needs the password, and is then recorded and audited", async () => {
    const member = await plainMember();
    const without = await call("POST", "/members/me/closure-request", { as: member });
    expect(without.status).toBe(403);
    expect(without.body.reason).toBe("confirm_password");

    const res = await ask(member, { reason: "  Moving away  " });
    expect(res.status).toBe(201);
    expect(res.body.blockers).toEqual([]);
    expect(res.body.request).toEqual({
      id: expect.any(String),
      member_id: member.id,
      reason: "Moving away",
      status: "pending",
      requested_at: expect.any(String),
      decided_by: null,
      decided_at: null,
      admin_note: null,
    });
    expect(
      await count(owner`
        SELECT count(*) FROM audit_log
         WHERE actor_id = ${member.id} AND action = 'request_account_closure'
      `),
    ).toBe(1);
    expect(await statusOf(member)).toBe("active");
  });

  test("needs no body, and refuses a reason over 500 characters", async () => {
    const member = await plainMember();
    expect((await ask(member, { reason: "x".repeat(501) })).status).toBe(422);
    expect((await ask(member)).body.request.reason).toBe(null);
  });

  test("twice is 409, also at the same moment", async () => {
    const member = await plainMember();
    const both = await Promise.all([ask(member), ask(member)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const again = await ask(member);
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe("already_requested");
  });

  test("can be cancelled and asked again", async () => {
    const member = await plainMember();
    await asked(member);
    const res = await call("DELETE", "/members/me/closure-request", { as: member });
    expect(res.status).toBe(200);
    expect(res.body.request.status).toBe("cancelled");

    const none = await call("DELETE", "/members/me/closure-request", { as: member });
    expect(none.status).toBe(404);
    expect(none.body.reason).toBe("no_pending_request");
    expect((await ask(member)).status).toBe(201);
  });

  test("is for members only", async () => {
    for (const method of ["POST", "GET", "DELETE"]) {
      const res = await call(method, "/members/me/closure-request", {
        as: t.boss,
        confirm: true,
      });
      expect(res.status).toBe(403);
      expect(res.body.reason).toBe("members_only");
    }
    expect((await call("GET", "/members/me/closure-request")).status).toBe(401);
  });

  test("shows a member only their own request", async () => {
    const [one, two] = [await plainMember(), await plainMember()];
    await asked(one);
    const mine = await call("GET", "/members/me/closure-request", { as: one });
    expect(mine.body.request.member_id).toBe(one.id);
    const theirs = await call("GET", "/members/me/closure-request", { as: two });
    expect(theirs.body).toEqual({ request: null, blockers: [] });
    expect((await call("DELETE", "/members/me/closure-request", { as: two })).status).toBe(
      404,
    );
    expect((await call("GET", "/members/closure-requests", { as: two })).status).toBe(403);
  });

  test("works for suspended and pending members, and with blockers", async () => {
    for (const status of ["suspended", "pending"]) {
      expect((await ask(await plainMember(status))).status).toBe(201);
    }
    const member = await plainMember();
    await newLoan(member);
    const res = await ask(member);
    expect(res.status).toBe(201);
    expect(res.body.blockers[0].code).toBe("loan_not_finished");
  });

  test("keeps the account working until it is closed", async () => {
    const member = await plainMember();
    await asked(member);
    expect((await call("GET", "/members/me", { as: member })).status).toBe(200);
    const pay = await call("POST", "/payments/intents", {
      as: member,
      body: { purpose: "contribution", amount: 5_000, month: thisMonth() },
    });
    expect(pay.status).toBe(200);
  });
});

describe("the admins' list", () => {
  test("puts pending first, with blockers and no session hashes", async () => {
    const member = await plainMember();
    await asked(member);
    const done = await plainMember();
    await signIn(done);
    await closed(done);

    const res = await call("GET", "/members/closure-requests?limit=100", { as: t.payer });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(res.body.data.length);
    const statuses = res.body.data.map((r: any) => r.status);
    expect(statuses.lastIndexOf("pending")).toBeLessThan(statuses.indexOf("closed"));
    const row = res.body.data.find((r: any) => r.member_id === member.id);
    expect(row).toMatchObject({
      member_name: "Ada Obi",
      member_email: member.email,
      member_status: "active",
      blockers: [],
    });
    expect(JSON.stringify(res.body)).not.toContain("ended_sessions");

    const only = await call("GET", "/members/closure-requests?status=closed&limit=100", {
      as: t.payer,
    });
    expect(new Set(only.body.data.map((r: any) => r.status))).toEqual(new Set(["closed"]));
    expect(
      (await call("GET", "/members/closure-requests?status=odd", { as: t.payer })).status,
    ).toBe(422);
  });

  test("a rejection needs a note and tells the member", async () => {
    const member = await plainMember();
    const id = await asked(member);
    const path = `/members/closure-requests/${id}/reject`;
    for (const body of [{}, { note: "no" }, { note: "       " }]) {
      expect((await call("POST", path, { as: t.payer, body })).status).toBe(422);
    }
    const note = "Please finish your loan first.";
    const res = await call("POST", path, { as: t.payer, body: { note } });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({
      status: "rejected",
      admin_note: note,
      decided_by: t.payer.id,
    });
    const [told] = await owner`SELECT * FROM notifications WHERE member_id = ${member.id}`;
    expect(told).toMatchObject({ type: "security", body: note });
    expect((await call("POST", path, { as: t.payer, body: { note } })).body.reason).toBe(
      "already_decided",
    );
    expect((await close(t.payer, id)).body.reason).toBe("already_decided");
    expect((await ask(member)).status).toBe(201);
  });
});

describe("what blocks closing", () => {
  /** Closing is refused for this reason alone, and nothing changes. */
  async function blockedBy(member: Person, ...expected: string[]) {
    const id = await asked(member);
    const res = await close(t.payer, id);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("blocked");
    expect(res.body.blockers.map((b: any) => b.code)).toEqual(expected);
    expect(await statusOf(member)).not.toBe("closed");
    return res.body.blockers;
  }

  for (const status of [
    "pending",
    "under_review",
    "approved",
    "disbursed",
    "repaying",
    "disbursement_failed",
  ]) {
    test(`a loan that is ${status}`, async () => {
      const member = await plainMember();
      const loan = await newLoan(member);
      await owner.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE loans SET status = ${status} WHERE id = ${loan}`;
      });
      await blockedBy(member, "loan_not_finished");
    });
  }

  test("not a loan that was rejected or is finished", async () => {
    const member = await plainMember();
    for (const status of ["rejected", "closed"]) {
      const loan = await newLoan(member);
      await owner.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE loans SET status = ${status}, balance = 0 WHERE id = ${loan}`;
      });
    }
    expect(await codes(member)).toEqual([]);
  });

  for (const [prefix, code] of [
    ["3000", "shares_left"],
    ["2000", "savings_left"],
    ["2010", "deposit_left"],
    ["2110", "owed_back"],
    ["2200", "dividend_unpaid"],
  ]) {
    test(`money in ${prefix}: ${code}`, async () => {
      const member = await plainMember();
      await give(member, prefix, 150_050);
      const [blocker] = await blockedBy(member, code);
      expect(blocker.amount).toBe(1500.5);
      expect(blocker.message).toContain("₦1,500.50");
    });
  }

  test("social money is not the member's, so it does not block", async () => {
    const member = await plainMember();
    const before = await bal("2300");
    await contribute(member, 20_000);
    expect(await bal("2300")).toBeGreaterThan(before);
    for (const prefix of ["3000", "2000", "2010"]) {
      await give(member, prefix, -(await bal(`${prefix}:${member.id}`)));
    }
    expect(await codes(member)).toEqual([]);
  });

  test("balances nobody can confirm, when the ledger is off", async () => {
    await settings({ ledger_reads: false });
    const member = await plainMember();
    await blockedBy(member, "balance_unconfirmed");
  });

  test("a payout that is not finished", async () => {
    const member = await plainMember();
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO money_requests ${owner({
        id,
        kind: "withdrawal",
        member_id: member.id,
        amount_kobo: 1000,
        reason: "Testing",
        requested_by: t.secretary.id,
      })}
    `;
    await owner`
      UPDATE money_requests SET status = 'approved', decided_by = ${t.president.id}, decided_at = now()
       WHERE id = ${id}
    `;
    await owner`
      INSERT INTO payouts ${owner({
        reference: `payout-${crypto.randomUUID()}`.slice(0, 40),
        purpose: "withdrawal",
        member_id: member.id,
        request_id: id,
        amount_kobo: 1000,
        account_name: "Ada Obi",
        bank_account: "0123456789",
        bank_code: "058",
        requested_by: t.secretary.id,
        approved_by: t.president.id,
      })}
    `;
    await blockedBy(member, "payout_unfinished");
  });

  test("a dividend that is not paid, or is being worked out", async () => {
    const one = await plainMember();
    await owner`
      INSERT INTO dividends ${owner({ member_id: one.id, amount: 100, year: 2024, status: "pending" })}
    `;
    await blockedBy(one, "dividend_unpaid");

    const two = await plainMember();
    const [run] = await owner`
      INSERT INTO dividend_runs ${owner({ year: 2021, pool_kobo: 100, base_kobo: 100, created_by: t.boss.id })}
      RETURNING id
    `;
    await owner`
      INSERT INTO dividend_items ${owner({ run_id: run.id, member_id: two.id, base_kobo: 100, amount_kobo: 100 })}
    `;
    await blockedBy(two, "dividend_unpaid");
    await owner`UPDATE dividend_runs SET status = 'cancelled' WHERE id = ${run.id}`;
    expect(await codes(two)).toEqual([]);
  });

  test("a money request that is waiting", async () => {
    const member = await plainMember();
    const res = await call("POST", "/money/requests", {
      as: t.secretary,
      body: {
        kind: "manual_payment",
        member_id: member.id,
        amount: 20_000,
        purpose: "contribution",
        month: thisMonth(),
        received_in: "cash",
        received_on: new Date().toISOString().slice(0, 10),
        proof: "Receipt 1",
        reason: "Paid in cash",
      },
    });
    expect(res.status).toBe(201);
    await blockedBy(member, "request_pending");
  });

  test("a correction that is waiting, which names the member only in its lines", async () => {
    const member = await plainMember();
    await give(member, "2000", 200);
    const res = await call("POST", "/money/requests", {
      as: t.secretary,
      body: {
        kind: "correction",
        lines: [
          { account: `2000:${member.id}`, debit: 2 },
          { account: "3100", credit: 2 },
        ],
        reason: "Testing a correction",
      },
    });
    expect(res.status).toBe(201);
    await blockedBy(member, "savings_left", "request_pending");
  });

  test("an open payment case, by member, email or payment", async () => {
    const open = (over: Record<string, unknown>) =>
      owner`
        INSERT INTO payment_cases ${owner({
          case_key: `test:${crypto.randomUUID()}`,
          kind: "unmatched_payment",
          reason: "Testing",
          ...over,
        })} RETURNING id
      `;
    const one = await plainMember();
    const [row] = await open({ member_id: one.id });
    await blockedBy(one, "case_open");
    await owner`
      UPDATE payment_cases SET status = 'closed', closed_at = now(), closed_by = 'job', resolution = 'Done'
       WHERE id = ${row.id}
    `;
    expect(await codes(one)).toEqual([]);

    const two = await plainMember();
    await open({ details: owner.json({ email: two.email.toUpperCase() }) });
    expect(await codes(two)).toEqual(["case_open"]);

    const three = await plainMember();
    const { reference } = await payContribution(three, 5_000);
    await open({ kind: "dispute", reference });
    expect(await codes(three)).toEqual(["case_open", "payment_in_progress"]);
  });

  test("a payment in progress, until it expires", async () => {
    const member = await plainMember();
    const { reference } = await payContribution(member, 5_000);
    await blockedBy(member, "payment_in_progress");
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE payment_intents SET expires_at = now() - interval '1 minute' WHERE reference = ${reference}`;
    });
    expect(await codes(member)).toEqual([]);
  });

  describe("standing as guarantor", () => {
    async function guarantee(over: Record<string, unknown>) {
      const borrower = await plainMember();
      const loan = await newLoan(borrower);
      await owner`
        INSERT INTO loan_guarantors ${owner({
          loan_id: loan,
          position: 1,
          full_name: "Nobody Known",
          bank_name: "Test Bank",
          bank_account: "5555555555",
          phone: "09055555555",
          ...over,
        })}
      `;
      return loan;
    }

    test("with the same bank account, now or before", async () => {
      const member = await plainMember();
      const [{ bank_account }] =
        await owner`SELECT bank_account FROM profiles WHERE id = ${member.id}`;
      const loan = await guarantee({ bank_account });
      const [blocker] = await blockedBy(member, "guarantor");
      expect(blocker.loan_ids).toEqual([loan]);

      await call("PATCH", "/members/me", {
        as: member,
        confirm: true,
        body: { bank_account: "6666666666" },
      });
      expect(await codes(member)).toEqual(["guarantor"]);
    });

    test("with the same phone and name, however they are written", async () => {
      const member = await plainMember();
      const [{ phone }] = await owner`SELECT phone FROM profiles WHERE id = ${member.id}`;
      const loan = await guarantee({
        phone: `+234 ${phone.slice(1, 4)} ${phone.slice(4)}`,
        full_name: "OBI, Ada",
      });
      expect(await codes(member)).toEqual(["guarantor"]);

      await owner.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE loans SET status = 'closed', balance = 0 WHERE id = ${loan}`;
      });
      expect(await codes(member)).toEqual([]);
    });

    test("not with only the same phone, and not for the member's own loan", async () => {
      const member = await plainMember();
      const [{ phone }] = await owner`SELECT phone FROM profiles WHERE id = ${member.id}`;
      await guarantee({ phone, full_name: "Someone Else" });
      expect(await codes(member)).toEqual([]);
    });

    test("and the member is not told whose loan it is", async () => {
      const member = await plainMember();
      const [{ bank_account }] =
        await owner`SELECT bank_account FROM profiles WHERE id = ${member.id}`;
      await guarantee({ bank_account });
      const res = await call("GET", "/members/me/closure-request", { as: member });
      expect(res.body.blockers).toEqual([{ code: "guarantor", message: expect.any(String) }]);
    });
  });
});

describe("closing", () => {
  test("is for admins, with the password", async () => {
    const member = await plainMember();
    const id = await asked(member);
    expect((await close(member, id)).status).toBe(403);
    const without = await call("POST", `/members/closure-requests/${id}/close`, {
      as: t.payer,
    });
    expect(without.status).toBe(403);
    expect(without.body.reason).toBe("confirm_password");
    expect((await close(t.payer, crypto.randomUUID())).body.reason).toBe("request_not_found");
    expect(await statusOf(member)).toBe("active");
  });

  test("two admins at once close it once", async () => {
    const member = await plainMember();
    const id = await asked(member);
    const both = await Promise.all([close(t.payer, id), close(t.boss, id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.reason).toBe("already_decided");
    expect(
      await count(owner`
        SELECT count(*) FROM audit_log WHERE action = 'close_account' AND entity_id = ${member.id}
      `),
    ).toBe(1);
  });

  test("ends every session, device and pass, and is audited", async () => {
    const member = await plainMember();
    const other = await plainMember();
    await signIn(member);
    await signIn(member);
    await signIn(other);
    for (const [person, token] of [
      [member, "ExponentPushToken[closing]"],
      [other, "ExponentPushToken[staying]"],
    ] as const) {
      await call("POST", "/auth/expo-token", { as: person, body: { expo_push_token: token } });
    }
    const id = await closed(member);

    const left = async (person: Person) =>
      (
        await owner`
          SELECT (SELECT count(*)::int FROM neon_auth.session WHERE "userId" = ${person.id}) AS sessions,
                 (SELECT count(*)::int FROM notification_devices WHERE member_id = ${person.id}) AS devices,
                 (SELECT count(*)::int FROM money_confirmations WHERE user_id = ${person.id}) AS passes,
                 (SELECT expo_push_token FROM profiles WHERE id = ${person.id}) AS push
        `
      )[0];
    expect(await left(member)).toEqual({ sessions: 0, devices: 0, passes: 0, push: null });
    expect(await left(other)).toMatchObject({
      sessions: 1,
      devices: 1,
      push: "ExponentPushToken[staying]",
    });
    expect(await statusOf(member)).toBe("closed");
    await owner`DELETE FROM notification_devices WHERE member_id = ${other.id}`;

    const [request] = await owner`SELECT * FROM account_closure_requests WHERE id = ${id}`;
    expect(request).toMatchObject({ status: "closed", decided_by: t.payer.id });
    const [log] = await owner`
      SELECT actor_id, metadata FROM audit_log WHERE action = 'close_account' AND entity_id = ${member.id}
    `;
    expect(log.actor_id).toBe(t.payer.id);
    expect(log.metadata).toMatchObject({ request_id: id, sessions_ended: 2 });
  });

  test("does nothing at all when it cannot be audited", async () => {
    const member = await plainMember();
    const refresh = await signIn(member);
    const id = await asked(member);
    await owner.unsafe(`
      CREATE FUNCTION test_no_audit() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN RAISE EXCEPTION ''no audit''; END';
      CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log FOR EACH ROW
        WHEN (NEW.action = 'close_account') EXECUTE FUNCTION test_no_audit();
    `);
    try {
      expect((await close(t.payer, id)).status).toBe(409);
    } finally {
      await owner.unsafe(
        "DROP TRIGGER fail_audit ON audit_log; DROP FUNCTION test_no_audit();",
      );
    }
    expect(await statusOf(member)).toBe("active");
    expect(
      (await call("POST", "/auth/refresh", { body: { refresh_token: refresh } })).status,
    ).toBe(200);
  });

  test("keeps every record", async () => {
    // The name the pretend bank gives for every account.
    const member = await plainMember("active", "Member Test");
    await contribute(member, 20_000);
    const [{ bank_account }] =
      await owner`SELECT bank_account FROM profiles WHERE id = ${member.id}`;
    const loan = await newLoan(member, { amount: 50_000, account: bank_account });
    await signLoan(t, loan, 50_000);
    const sent = await call("POST", `/loans/${loan}/disburse`, { as: t.payer, confirm: true });
    expect(sent.body.status).toBe("disbursed");
    // Settle it all, as the office would: repay the loan, then pay everything out.
    const [{ balance }] = await owner`SELECT balance FROM loans WHERE id = ${loan}`;
    const repaid = await twoPeople(t.secretary, t.president, {
      kind: "manual_payment",
      member_id: member.id,
      amount: Number(balance),
      purpose: "loan_repayment",
      loan_id: loan,
      received_in: "bank",
      received_on: new Date().toISOString().slice(0, 10),
      proof: "Slip",
      reason: "Loan paid off",
    });
    expect(repaid.status).toBe(200);
    for (const prefix of ["3000", "2000", "2010"]) {
      const kobo = await bal(`${prefix}:${member.id}`);
      if (!kobo) continue;
      const res = await twoPeople(t.secretary, t.president, {
        kind: "correction",
        lines: [
          { account: `${prefix}:${member.id}`, debit: kobo / 100 },
          { account: "1010", credit: kobo / 100 },
        ],
        reason: "Paid out at the bank",
      });
      expect(res.status).toBe(200);
    }
    expect(await codes(member)).toEqual([]);

    const records = async () => {
      const rows: Record<string, unknown> = {};
      for (const table of [
        "contributions",
        "loans",
        "transactions",
        "payouts",
        "money_requests",
        "payment_intents",
        "ledger_accounts",
        "ledger_balances",
      ]) {
        rows[table] = await owner`
          SELECT * FROM ${owner(table)} WHERE member_id = ${member.id} ORDER BY 1
        `;
      }
      rows.lines = await owner`
        SELECT l.* FROM ledger_lines l JOIN ledger_accounts a ON a.id = l.account_id
         WHERE a.member_id = ${member.id} ORDER BY l.id
      `;
      rows.profile = await owner`
        SELECT full_name, email, phone, address, bank_name, bank_account, bank_code, next_of_kin,
               member_no, signature_url, avatar_url, created_at
          FROM profiles WHERE id = ${member.id}
      `;
      return JSON.parse(JSON.stringify(rows));
    };
    const before = await records();
    expect(before.contributions).toHaveLength(1);
    expect(before.loans).toHaveLength(1);
    expect(before.lines.length).toBeGreaterThan(5);
    await closed(member);
    expect(await records()).toEqual(before);
    expect(await ledgerSum()).toBe(0);

    expect((await call("GET", `/members/${member.id}`, { as: t.payer })).status).toBe(200);
    const statement = await call("GET", `/members/${member.id}/statement`, { as: t.payer });
    expect(statement.status).toBe(200);
    await expect(
      (async () => owner`DELETE FROM profiles WHERE id = ${member.id}`)(),
    ).rejects.toThrow();
  });
});

describe("after closing", () => {
  test("login says so only when the password is right", async () => {
    const member = await plainMember();
    await closed(member);
    const login = (password: string) =>
      call("POST", "/auth/login", { body: { email: member.email, password } });
    expect(await login(member.password)).toEqual(CLOSED);
    const wrong = await login("not the password");
    expect(wrong.status).toBe(401);
    expect(JSON.stringify(wrong.body)).not.toContain("closed");
    expect(
      await count(owner`SELECT count(*) FROM neon_auth.session WHERE "userId" = ${member.id}`),
    ).toBe(0);
  });

  test("refresh says so, from an ended session or a new one", async () => {
    const member = await plainMember();
    const old = await signIn(member);
    await closed(member);
    const refresh = (refresh_token: string) =>
      call("POST", "/auth/refresh", { body: { refresh_token } });
    expect(await refresh(old)).toEqual(CLOSED);
    expect((await refresh("nonsense.signature")).status).toBe(401);

    // A sign-in that was under way while the account closed.
    const token = crypto.randomUUID().replaceAll("-", "");
    await owner`INSERT INTO neon_auth.session ("userId", token) VALUES (${member.id}, ${token})`;
    expect(await refresh(`${token}.signature`)).toEqual(CLOSED);
    expect(
      await count(owner`SELECT count(*) FROM neon_auth.session WHERE "userId" = ${member.id}`),
    ).toBe(0);
  });

  test("an access token already given out is refused on every signed-in route", async () => {
    const member = await plainMember();
    await closed(member);
    const open = new Set([
      "/v1/auth/login",
      "/v1/auth/register",
      "/v1/auth/refresh",
      "/v1/auth/logout",
      "/v1/auth/reset-password",
      "/v1/auth/confirm-reset",
      "/v1/registration/window",
      "/v1/registration/apply",
      "/v1/registration/precheck",
      "/v1/registration/intent",
    ]);
    const routes = app.routes.filter(
      (r) =>
        r.path.startsWith("/v1/") &&
        !open.has(r.path) &&
        !/^\/v1\/(banks|cron|webhooks)/.test(r.path) &&
        !(r.method === "GET" && r.path.replace(/\/$/, "") === "/v1/announcements"),
    );
    expect(routes.length).toBeGreaterThan(60);
    const wrong: string[] = [];
    for (const r of routes) {
      const path = r.path.replace(/^\/v1/, "").replace(/:\w+/g, crypto.randomUUID());
      const res = await call(r.method, path, {
        as: member,
        body: ["GET", "HEAD"].includes(r.method) ? undefined : {},
      });
      if (res.status !== 403 || res.body.reason !== "account_closed") {
        wrong.push(`${r.method} ${r.path} → ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the WebSocket is refused, and an open one is closed", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => upgradeNotificationSocket(req, srv as never),
      websocket: notificationSocketHandlers as never,
    });
    try {
      const member = await plainMember();
      const id = await asked(member);
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/?token=${member.token}`);
      const frames: any[] = [];
      const opened = new Promise<void>((resolve) => {
        ws.onmessage = (e) => {
          frames.push(JSON.parse(String(e.data)));
          resolve();
        };
      });
      const ended = new Promise<number>((resolve) => (ws.onclose = (e) => resolve(e.code)));
      await opened;
      expect((await close(t.payer, id)).status).toBe(200);
      expect(await ended).toBe(4403);
      expect(frames.at(-1)).toMatchObject({
        type: "account_closed",
        reason: "account_closed",
      });

      const again = await fetch(`http://127.0.0.1:${server.port}/?token=${member.token}`);
      expect(again.status).toBe(403);
    } finally {
      server.stop(true);
    }
  });

  test("it cannot be opened again, by the API or in the database", async () => {
    const member = await plainMember();
    await closed(member);
    for (const status of ["active", "suspended", "pending"]) {
      const res = await call("PATCH", `/members/${member.id}`, {
        as: t.boss,
        body: { status },
      });
      expect(res.status).toBe(409);
      expect(res.body.reason).toBe("account_closed");
    }
    const approve = await call("POST", `/members/${member.id}/approve`, { as: t.boss });
    expect(approve.status).toBe(409);
    expect(approve.body.reason).toBe("account_closed");
    await expect(
      (async () => owner`UPDATE profiles SET status = 'active' WHERE id = ${member.id}`)(),
    ).rejects.toThrow("cannot be opened again");
    expect(await statusOf(member)).toBe("closed");

    const open = await plainMember();
    const res = await call("PATCH", `/members/${open.id}`, {
      as: t.boss,
      body: { status: "closed" },
    });
    expect(res.status).toBe(422);
    expect(await statusOf(open)).toBe("active");
  });

  test("nothing new can be started on it", async () => {
    const member = await plainMember();
    await closed(member);
    await expect(newLoan(member)).rejects.toThrow("this account is closed");
    const cash = await call("POST", "/money/requests", {
      as: t.secretary,
      body: {
        kind: "manual_payment",
        member_id: member.id,
        amount: 5_000,
        purpose: "contribution",
        month: thisMonth(),
        received_in: "cash",
        received_on: new Date().toISOString().slice(0, 10),
        proof: "Receipt 1",
        reason: "Paid in cash",
      },
    });
    expect(cash.status).toBe(409);
    expect(cash.body.reason).toBe("account_closed");
  });

  test("a request or decision can never be changed or deleted", async () => {
    const member = await plainMember();
    const id = await closed(member);
    for (const query of [
      owner`UPDATE account_closure_requests SET status = 'rejected' WHERE id = ${id}`,
      owner`DELETE FROM account_closure_requests WHERE id = ${id}`,
      owner`TRUNCATE account_closure_requests`,
    ]) {
      await expect((async () => query)()).rejects.toThrow();
    }
  });

  test("closed members get no announcements or pushes", async () => {
    const member = await plainMember();
    const other = await plainMember();
    await closed(member);
    // A device that was signing in while the account closed.
    for (const [person, token] of [
      [member, "ExponentPushToken[closed]"],
      [other, "ExponentPushToken[open]"],
    ] as const) {
      await owner`
        INSERT INTO notification_devices ${owner({ member_id: person.id, token })}
      `;
    }
    const sent: string[] = [];
    const push = spyOn(Expo.prototype, "sendPushNotificationsAsync").mockImplementation(
      async (messages) => {
        sent.push(...messages.map((m) => String(m.to)));
        return [];
      },
    );
    try {
      const service = NotificationService.getInstance();
      const broadcast = { title: "Meeting", body: "On Saturday" };
      const res = await call("POST", "/notifications/broadcast", {
        as: t.boss,
        body: { ...broadcast, member_ids: [member.id, other.id] },
      });
      expect(res.status).toBe(200);
      expect(await service.getTargetUserIds({ all: true })).not.toContain(member.id);
      expect(sent).toEqual(["ExponentPushToken[open]"]);

      await service.notify({ userIds: [member.id], type: "security", ...broadcast });
      expect(sent).toEqual(["ExponentPushToken[open]"]);
    } finally {
      push.mockRestore();
      await owner`DELETE FROM notification_devices WHERE member_id IN (${member.id}, ${other.id})`;
    }
    const got = (p: Person) =>
      count(
        owner`SELECT count(*) FROM notifications WHERE member_id = ${p.id} AND type = 'meeting'`,
      );
    expect(await got(member)).toBe(0);
    expect(await got(other)).toBe(1);
  });

  test("an admin is not shut out by their own closed profile", async () => {
    const member = await plainMember();
    const id = await asked(member);
    await owner`
      INSERT INTO admin_profiles ${owner({ id: member.id, full_name: "Ada Obi", email: member.email })}
    `;
    const own = await close(member, id);
    expect(own.status).toBe(403);
    expect(own.body.reason).toBe("own_account");

    expect((await close(t.payer, id)).status).toBe(200);
    expect((await call("GET", "/members", { as: member })).status).toBe(200);
    const refresh = await signIn(member);
    expect(
      (await call("POST", "/auth/refresh", { body: { refresh_token: refresh } })).status,
    ).toBe(200);
    await owner`DELETE FROM admin_profiles WHERE id = ${member.id}`;
    expect(await call("GET", "/members/me", { as: member })).toEqual(CLOSED);
  });
});

describe("money that arrives after closing", () => {
  test("is recorded and waits for a person", async () => {
    const member = await plainMember();
    const { reference, charge } = await payContribution(member, 20_000);
    await owner.begin(async (tx) => {
      await tx`SET LOCAL domicoop.maintenance = 'on'`;
      await tx`UPDATE payment_intents SET expires_at = now() - interval '1 minute' WHERE reference = ${reference}`;
    });
    await closed(member);
    const before = await bal("2100");
    const res = await webhook("charge.success", charge);
    expect(res.status).toBe(200);

    expect(await bal("2100")).toBe(before + 2_000_000);
    const [row] = await owner`SELECT * FROM payment_cases WHERE reference = ${reference}`;
    expect(row).toMatchObject({
      kind: "unmatched_payment",
      status: "open",
      member_id: member.id,
      reason: "The member's account is closed.",
    });
    expect(
      await count(owner`SELECT count(*) FROM contributions WHERE member_id = ${member.id}`),
    ).toBe(0);

    // Sent again, it is counted once.
    await webhook("charge.success", charge);
    expect(await bal("2100")).toBe(before + 2_000_000);
    expect(await ledgerSum()).toBe(0);

    const place = await call("POST", "/money/requests", {
      as: t.secretary,
      body: {
        kind: "place_payment",
        reference,
        member_id: member.id,
        purpose: "contribution",
        month: thisMonth(),
        reason: "Put it on the account",
      },
    });
    expect(place.status).toBe(409);
    expect(place.body.reason).toBe("account_closed");
  });

  test("a payment racing the closing ends up in one place", async () => {
    for (let i = 0; i < 5; i++) {
      const member = await plainMember();
      const { reference, charge } = await payContribution(member, 20_000);
      await owner.begin(async (tx) => {
        await tx`SET LOCAL domicoop.maintenance = 'on'`;
        await tx`UPDATE payment_intents SET expires_at = now() - interval '1 minute' WHERE reference = ${reference}`;
      });
      const id = await asked(member);
      const [done] = await Promise.all([
        close(t.payer, id),
        webhook("charge.success", charge),
      ]);
      const credited = await count(
        owner`SELECT count(*) FROM contributions WHERE member_id = ${member.id} AND payment_status = 'success'`,
      );
      const kept = await count(
        owner`SELECT count(*) FROM payment_cases WHERE reference = ${reference}`,
      );
      expect(credited + kept).toBe(1);
      // Credited means it was not closed. Closed means it was kept aside.
      expect(done.status).toBe(credited ? 409 : 200);
    }
  });
});
