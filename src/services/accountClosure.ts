/**
 * Closing a member's account: access ends, every record stays.
 *
 * A member asks (a request is never refused because of money). An admin
 * closes it once nothing is left to settle, or says no.
 */

import crypto from "crypto";
import { ACCOUNT_CLOSED, sessionOf, signOutAllSessions } from "@/lib/auth";
import { pgCode, sql, type Db, type Tx } from "@/lib/db";
import { publish } from "@/realtime/socketHub";
import { audit, getSettings, MoneyError, showNaira, toNaira } from "@/services/money/core";
import { namesMatch } from "@/services/money/payouts";
import { NotificationService } from "@/services/notificationService";

const UNIQUE_VIOLATION = "23505";

export interface Blocker {
  code: string;
  message: string;
  /** Naira, when the blocker is an amount. */
  amount?: number;
  /** Other members' loans. Admins only. */
  loan_ids?: string[];
}

export interface ClosureRequest {
  id: string;
  member_id: string;
  reason: string | null;
  status: "pending" | "cancelled" | "rejected" | "closed";
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  admin_note: string | null;
}

/** Everything but ended_sessions, which never leaves the server. */
const columns = (db: Db) => db`
  id, member_id, reason, status, requested_at, decided_by, decided_at, admin_note
`;

const BALANCES: Record<string, { code: string; what: string }> = {
  "3000": { code: "shares_left", what: "in shares" },
  "2000": { code: "savings_left", what: "in savings" },
  "2010": { code: "deposit_left", what: "in deposit" },
  "2110": { code: "owed_back", what: "owed back to the member" },
  "2200": { code: "dividend_unpaid", what: "in dividends to pay" },
};

const hash = (session: string) => crypto.createHash("sha256").update(session).digest("hex");

/** The last ten digits, so +234 803..., 0803... and 803... are one number. */
const phoneKey = (phone: string | null) => {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
};

/**
 * What must be settled before each account can close, from the records
 * themselves. `forAdmin` adds the ids of other members' loans.
 */
export async function closureBlockers(
  memberIds: string[],
  options: { db?: Db; forAdmin?: boolean } = {},
): Promise<Map<string, Blocker[]>> {
  const db = options.db ?? sql;
  const found = new Map<string, Blocker[]>(memberIds.map((id) => [id, []]));
  if (!memberIds.length) return found;
  const add = (id: string, blocker: Blocker) => {
    const list = found.get(id)!;
    if (!list.some((b) => b.code === blocker.code)) list.push(blocker);
  };

  const loans = await db<{ member_id: string; n: number }[]>`
    SELECT member_id, count(*)::int AS n FROM loans
     WHERE member_id = ANY(${memberIds}::uuid[]) AND status NOT IN ('closed', 'rejected')
     GROUP BY member_id
  `;
  for (const row of loans) {
    add(row.member_id, {
      code: "loan_not_finished",
      message:
        row.n === 1
          ? "There is a loan that is not finished."
          : `${row.n} loans are not finished.`,
    });
  }

  if ((await getSettings(db)).ledger_reads) {
    const balances = await db<{ member_id: string; code: string; balance_kobo: number }[]>`
      SELECT member_id, code, balance_kobo FROM ledger_balances
       WHERE member_id = ANY(${memberIds}::uuid[]) AND loan_id IS NULL AND balance_kobo <> 0
       ORDER BY code
    `;
    for (const row of balances) {
      const balance = BALANCES[row.code.split(":")[0]];
      if (!balance) continue;
      add(row.member_id, {
        code: balance.code,
        message: `${showNaira(row.balance_kobo)} ${balance.what}.`,
        amount: toNaira(row.balance_kobo),
      });
    }
  } else {
    // Without the ledger a balance cannot count what was paid back out.
    for (const id of memberIds) {
      add(id, {
        code: "balance_unconfirmed",
        message:
          "The balance cannot be confirmed until the ledger is the official balance (money settings).",
      });
    }
  }

  const dividends = await db<{ member_id: string }[]>`
    SELECT member_id FROM dividends
     WHERE member_id = ANY(${memberIds}::uuid[]) AND status <> 'success'
    UNION
    SELECT i.member_id FROM dividend_items i JOIN dividend_runs r ON r.id = i.run_id
     WHERE i.member_id = ANY(${memberIds}::uuid[]) AND r.status = 'draft'
  `;
  for (const row of dividends) {
    add(row.member_id, { code: "dividend_unpaid", message: "A dividend is not paid yet." });
  }

  const payouts = await db<{ member_id: string }[]>`
    SELECT DISTINCT member_id FROM payouts
     WHERE member_id = ANY(${memberIds}::uuid[]) AND status NOT IN ('done', 'failed', 'reversed')
  `;
  for (const row of payouts) {
    add(row.member_id, { code: "payout_unfinished", message: "A payout is not finished." });
  }

  // A correction names its members only in its lines ("2000:<member id>").
  const requests = await db<{ member_id: string }[]>`
    SELECT DISTINCT m.id AS member_id
      FROM unnest(${memberIds}::uuid[]) AS m(id)
      JOIN money_requests r ON r.status = 'pending' AND (
             r.member_id = m.id
          OR r.payload::text LIKE '%' || m.id || '%'
          OR EXISTS (SELECT 1 FROM loans l WHERE l.member_id = m.id
                        AND (l.id = r.loan_id OR r.payload::text LIKE '%' || l.id || '%')))
  `;
  for (const row of requests) {
    add(row.member_id, {
      code: "request_pending",
      message: "A money request is waiting for a second person.",
    });
  }

  const cases = await db<{ member_id: string }[]>`
    SELECT DISTINCT p.id AS member_id
      FROM profiles p
      JOIN payment_cases c ON c.status = 'open' AND (
             c.member_id = p.id
          OR lower(c.details->>'email') = lower(p.email)
          OR EXISTS (SELECT 1 FROM loans l WHERE l.id = c.loan_id AND l.member_id = p.id)
          OR EXISTS (SELECT 1 FROM payment_intents i WHERE i.reference = c.reference AND i.member_id = p.id)
          OR EXISTS (SELECT 1 FROM transactions t WHERE t.paystack_ref = c.reference AND t.member_id = p.id))
     WHERE p.id = ANY(${memberIds}::uuid[])
  `;
  for (const row of cases) {
    add(row.member_id, { code: "case_open", message: "A payment case is open." });
  }

  const payments = await db<{ member_id: string }[]>`
    SELECT member_id FROM payment_intents
     WHERE member_id = ANY(${memberIds}::uuid[]) AND status = 'open' AND expires_at > now()
    UNION
    SELECT p.id FROM profiles p
      JOIN payment_intents i ON lower(i.email) = lower(p.email)
       AND i.purpose = 'registration' AND i.status = 'paid'
     WHERE p.id = ANY(${memberIds}::uuid[])
    UNION
    SELECT member_id FROM contributions
     WHERE member_id = ANY(${memberIds}::uuid[]) AND payment_status = 'pending'
    UNION
    SELECT member_id FROM transactions
     WHERE member_id = ANY(${memberIds}::uuid[]) AND status = 'pending'
    UNION
    SELECT i.member_id FROM payment_events e JOIN payment_intents i ON i.reference = e.reference
     WHERE i.member_id = ANY(${memberIds}::uuid[]) AND e.processed_at IS NULL
  `;
  for (const row of payments) {
    add(row.member_id, {
      code: "payment_in_progress",
      message: "A payment is still in progress.",
    });
  }

  for (const [id, loanIds] of await guaranteedLoans(memberIds, db)) {
    add(id, {
      code: "guarantor",
      message: "This member stands as guarantor for a loan that is not finished.",
      ...(options.forAdmin && { loan_ids: loanIds }),
    });
  }
  return found;
}

/**
 * Other people's unfinished loans each member stands for. A guarantor is only
 * a name, a bank account and a phone number, so a member is recognised by an
 * account they have or had, or by the same phone and name.
 */
async function guaranteedLoans(memberIds: string[], db: Db): Promise<Map<string, string[]>> {
  const guarantors = await db<
    {
      loan_id: string;
      member_id: string;
      full_name: string;
      bank_account: string;
      phone: string;
    }[]
  >`
    SELECT g.loan_id, l.member_id, g.full_name, g.bank_account, g.phone
      FROM loan_guarantors g JOIN loans l ON l.id = g.loan_id
     WHERE l.status NOT IN ('closed', 'rejected')
  `;
  if (!guarantors.length) return new Map();

  const members = await db<
    { id: string; full_name: string; phone: string | null; accounts: string[] }[]
  >`
    SELECT p.id, p.full_name, p.phone,
           array_remove(p.bank_account || coalesce(
             (SELECT array_agg(c.old_bank_account) FROM bank_account_changes c WHERE c.member_id = p.id),
             '{}'), NULL) AS accounts
      FROM profiles p WHERE p.id = ANY(${memberIds}::uuid[])
  `;
  const result = new Map<string, string[]>();
  for (const m of members) {
    const phone = phoneKey(m.phone);
    const theirs = guarantors.filter(
      (g) =>
        g.member_id !== m.id &&
        (m.accounts.includes(g.bank_account.trim()) ||
          (phone !== null &&
            phoneKey(g.phone) === phone &&
            namesMatch(g.full_name, m.full_name))),
    );
    if (theirs.length) result.set(m.id, [...new Set(theirs.map((g) => g.loan_id))]);
  }
  return result;
}

async function blockersOf(
  memberId: string,
  options: { db?: Db; forAdmin?: boolean } = {},
): Promise<Blocker[]> {
  return (await closureBlockers([memberId], options)).get(memberId)!;
}

// ---- The member ------------------------------------------------------------

export async function latestClosureRequest(
  memberId: string,
): Promise<{ request: ClosureRequest | null; blockers: Blocker[] }> {
  const [request] = await sql<ClosureRequest[]>`
    SELECT ${columns(sql)} FROM account_closure_requests
     WHERE member_id = ${memberId} ORDER BY requested_at DESC LIMIT 1
  `;
  return { request: request ?? null, blockers: await blockersOf(memberId) };
}

export async function requestClosure(
  memberId: string,
  reason?: string,
): Promise<{ request: ClosureRequest; blockers: Blocker[] }> {
  let member: { full_name: string };
  let request: ClosureRequest;
  try {
    [member, request] = await sql.begin(async (tx) => {
      const [profile] = await tx<{ full_name: string }[]>`
        SELECT full_name FROM profiles WHERE id = ${memberId}
      `;
      if (!profile) throw new MoneyError(404, "member_not_found", "Profile not found.");
      const [row] = await tx<ClosureRequest[]>`
        INSERT INTO account_closure_requests (member_id, reason)
        VALUES (${memberId}, ${reason?.trim() || null})
        RETURNING ${columns(tx)}
      `;
      await audit(
        tx,
        { kind: "user", id: memberId },
        "request_account_closure",
        "account_closure_requests",
        row.id,
      );
      return [profile, row] as const;
    });
  } catch (err) {
    if (pgCode(err) !== UNIQUE_VIOLATION) throw err;
    throw new MoneyError(
      409,
      "already_requested",
      "You have already asked to close your account.",
    );
  }

  await NotificationService.getInstance()
    .notify({
      userIds: [],
      type: "security",
      title: "Account closure requested",
      body: `${member.full_name} asked to close their account.`,
      data: { event: "closure_requested", member_id: memberId, request_id: request.id },
      notifyAdmins: true,
    })
    .catch((err) => console.error("[Closure] Could not tell the admins:", err));
  return { request, blockers: await blockersOf(memberId) };
}

export async function cancelClosure(memberId: string): Promise<{ request: ClosureRequest }> {
  return await sql.begin(async (tx) => {
    const [request] = await tx<ClosureRequest[]>`
      UPDATE account_closure_requests
         SET status = 'cancelled', decided_by = ${memberId}, decided_at = now()
       WHERE member_id = ${memberId} AND status = 'pending'
      RETURNING ${columns(tx)}
    `;
    if (!request) {
      throw new MoneyError(
        404,
        "no_pending_request",
        "There is no pending request to cancel.",
      );
    }
    await audit(
      tx,
      { kind: "user", id: memberId },
      "cancel_account_closure",
      "account_closure_requests",
      request.id,
    );
    return { request };
  });
}

// ---- The admins ------------------------------------------------------------

export async function listClosureRequests(input: {
  status?: string;
  from: number;
  size: number;
}): Promise<{ data: unknown[]; total: number }> {
  const status = input.status ?? "all";
  const [rows, [{ count }]] = await Promise.all([
    sql<(ClosureRequest & Record<string, unknown>)[]>`
      SELECT r.id, r.member_id, r.reason, r.status, r.requested_at, r.decided_by, r.decided_at,
             r.admin_note, p.full_name AS member_name, p.member_no, p.email AS member_email,
             p.status AS member_status
        FROM account_closure_requests r JOIN profiles p ON p.id = r.member_id
       WHERE ${status} = 'all' OR r.status = ${status}
       ORDER BY (r.status = 'pending') DESC, r.requested_at DESC
       LIMIT ${input.size} OFFSET ${input.from}
    `,
    sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM account_closure_requests
       WHERE ${status} = 'all' OR status = ${status}
    `,
  ]);
  const pending = rows.filter((r) => r.status === "pending").map((r) => r.member_id);
  const blockers = await closureBlockers(pending, { forAdmin: true });
  return {
    data: rows.map((r) => ({
      ...r,
      blockers: r.status === "pending" ? blockers.get(r.member_id)! : [],
    })),
    total: count,
  };
}

/** Lock the member, then the request. Closing and deciding always take them in this order. */
async function lockPending(
  tx: Tx,
  requestId: string,
): Promise<{ request: ClosureRequest; isAdmin: boolean }> {
  const [member] = await tx<{ id: string }[]>`
    SELECT p.id FROM profiles p
     WHERE p.id = (SELECT member_id FROM account_closure_requests WHERE id = ${requestId})
       FOR UPDATE
  `;
  if (!member) throw new MoneyError(404, "request_not_found", "Request not found.");
  const [request] = await tx<ClosureRequest[]>`
    SELECT ${columns(tx)} FROM account_closure_requests WHERE id = ${requestId} FOR UPDATE
  `;
  if (request.status !== "pending") {
    throw new MoneyError(409, "already_decided", "This request has already been decided.", {
      status: request.status,
    });
  }
  const [admin] = await tx`SELECT 1 FROM admin_profiles WHERE id = ${member.id}`;
  return { request, isAdmin: Boolean(admin) };
}

/**
 * Close the account. Everything happens together or not at all, and nothing
 * about money is changed or removed.
 */
export async function closeAccount(
  requestId: string,
  adminId: string,
): Promise<{ request: ClosureRequest }> {
  const { request, isAdmin } = await sql.begin(async (tx) => {
    const { request: pending, isAdmin } = await lockPending(tx, requestId);
    const memberId = pending.member_id;
    if (memberId === adminId) {
      throw new MoneyError(403, "own_account", "Another admin must close your account.");
    }
    const blockers = await blockersOf(memberId, { db: tx, forAdmin: true });
    if (blockers.length) {
      throw new MoneyError(409, "blocked", "This account cannot be closed yet.", { blockers });
    }

    await tx`
      UPDATE profiles SET status = 'closed', expo_push_token = NULL, updated_at = now()
       WHERE id = ${memberId}
    `;
    await tx`DELETE FROM notification_devices WHERE member_id = ${memberId}`;
    await tx`DELETE FROM money_confirmations WHERE user_id = ${memberId}`;
    const ended = await signOutAllSessions(memberId, undefined, tx);
    const [request] = await tx<ClosureRequest[]>`
      UPDATE account_closure_requests
         SET status = 'closed', decided_by = ${adminId}, decided_at = now(),
             ended_sessions = ${ended.map(hash)}
       WHERE id = ${requestId}
      RETURNING ${columns(tx)}
    `;
    await audit(tx, { kind: "user", id: adminId }, "close_account", "profiles", memberId, {
      request_id: requestId,
      sessions_ended: ended.length,
    });
    return { request, isAdmin };
  });

  // An open socket was let in before the account closed. Admins keep theirs.
  if (!isAdmin) {
    await publish([
      {
        topic: `user-${request.member_id}`,
        message: { type: "account_closed", ...ACCOUNT_CLOSED },
        close: true,
      },
    ]);
  }
  return { request };
}

export async function rejectClosure(
  requestId: string,
  adminId: string,
  note: string,
): Promise<{ request: ClosureRequest }> {
  const request = await sql.begin(async (tx) => {
    const { request: pending } = await lockPending(tx, requestId);
    if (pending.member_id === adminId) {
      throw new MoneyError(403, "own_account", "Another admin must decide this.");
    }
    const [row] = await tx<ClosureRequest[]>`
      UPDATE account_closure_requests
         SET status = 'rejected', decided_by = ${adminId}, decided_at = now(), admin_note = ${note}
       WHERE id = ${requestId}
      RETURNING ${columns(tx)}
    `;
    await audit(
      tx,
      { kind: "user", id: adminId },
      "reject_account_closure",
      "account_closure_requests",
      requestId,
      { member_id: row.member_id, note },
    );
    return row;
  });

  await NotificationService.getInstance()
    .notify({
      userIds: [request.member_id],
      type: "security",
      title: "Your account was not closed",
      body: note,
      data: { event: "closure_rejected", member_id: request.member_id, request_id: requestId },
    })
    .catch((err) => console.error("[Closure] Could not tell the member:", err));
  return { request };
}

// ---- After closing ---------------------------------------------------------

/** Was this refresh token's session ended by closing its account? */
export async function endedByClosing(refreshToken: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM account_closure_requests r
     WHERE r.status = 'closed' AND r.ended_sessions @> ARRAY[${hash(sessionOf(refreshToken))}]
       AND NOT EXISTS (SELECT 1 FROM admin_profiles a WHERE a.id = r.member_id)
  `;
  return rows.length > 0;
}
