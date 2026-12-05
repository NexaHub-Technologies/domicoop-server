import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setTrouble } from "./fakeAuth";
import { call, confirm, count, newAdmin, newMember, owner, type Person } from "./helpers";

const NEW = "a new pass phrase";

const change = (
  person: Person,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
) => call("POST", "/auth/change-password", { as: person, body, headers });

async function signIn(person: Person, password = person.password): Promise<string> {
  const res = await call("POST", "/auth/login", { body: { email: person.email, password } });
  if (res.status !== 200) throw new Error(JSON.stringify(res));
  return res.body.refresh_token;
}

const refresh = async (refresh_token: string) =>
  (await call("POST", "/auth/refresh", { body: { refresh_token } })).status;

const canSignIn = async (person: Person, password: string) =>
  (await call("POST", "/auth/login", { body: { email: person.email, password } })).status ===
  200;

const sessions = (person: Person) =>
  count(owner`SELECT count(*) FROM neon_auth.session WHERE "userId" = ${person.id}`);

afterEach(() => {
  setTrouble("/sign-in/email", null);
  setTrouble("/change-password", null);
});

describe("changing a password", () => {
  test("works, and the old password stops working", async () => {
    const member = await newMember();
    const res = await change(member, {
      current_password: member.password,
      new_password: NEW,
    });
    expect(res).toEqual({
      status: 200,
      body: { success: true, message: "Password changed successfully" },
    });
    expect(await canSignIn(member, member.password)).toBe(false);
    expect(await canSignIn(member, NEW)).toBe(true);
  });

  for (const [name, current_password] of [
    ["a wrong password", "not the password"],
    ["a short wrong password", "x"],
  ]) {
    test(`${name} is 403, changes nothing and leaves no session`, async () => {
      const member = await newMember();
      const kept = await signIn(member);
      const res = await change(member, { current_password, new_password: NEW });
      expect(res).toEqual({
        status: 403,
        body: { error: "Your current password is not correct.", reason: "wrong_password" },
      });
      expect(await sessions(member)).toBe(1);
      expect(await refresh(kept)).toBe(200);
      expect(await canSignIn(member, member.password)).toBe(true);
    });
  }

  test("the same password is refused, but only once the current one is right", async () => {
    const member = await newMember();
    const same = await change(member, {
      current_password: member.password,
      new_password: member.password,
    });
    expect(same.status).toBe(422);
    expect(same.body.reason).toBe("same_password");
    expect(await sessions(member)).toBe(0);

    const guess = await change(member, {
      current_password: "wrong password",
      new_password: "wrong password",
    });
    expect(guess.status).toBe(403);
    expect(guess.body.reason).toBe("wrong_password");
  });

  test("a new password Neon Auth refuses is 400", async () => {
    const member = await newMember();
    const res = await change(member, {
      current_password: member.password,
      new_password: "x".repeat(200),
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Password too long", reason: "password_not_accepted" });
    expect(await canSignIn(member, member.password)).toBe(true);
  });

  for (const status of [500, 503, 429, 403]) {
    test(`an auth server answering ${status} is 502, not a wrong password`, async () => {
      const member = await newMember();
      setTrouble("/sign-in/email", status);
      const res = await change(member, {
        current_password: member.password,
        new_password: NEW,
      });
      expect(res.status).toBe(502);
      expect(res.body.reason).toBe("auth_unavailable");

      const pass = await call("POST", "/auth/confirm-password", {
        as: member,
        body: { password: member.password },
      });
      expect(pass.status).toBe(502);
      expect(pass.body.reason).toBe("auth_unavailable");
    });
  }

  test("an auth server that cannot be reached is 502", async () => {
    const member = await newMember();
    const down = spyOn(globalThis, "fetch").mockRejectedValue(new Error("connection refused"));
    try {
      const res = await change(member, {
        current_password: member.password,
        new_password: NEW,
      });
      expect(res.status).toBe(502);
      expect(res.body.reason).toBe("auth_unavailable");
    } finally {
      down.mockRestore();
    }
  });

  test("an auth server failing half way is 502 and leaves the password and sessions", async () => {
    const member = await newMember();
    const kept = await signIn(member);
    setTrouble("/change-password", 503);
    const res = await change(member, {
      current_password: member.password,
      new_password: NEW,
    });
    expect(res.status).toBe(502);
    expect(res.body.reason).toBe("auth_unavailable");
    expect(await sessions(member)).toBe(1);
    expect(await refresh(kept)).toBe(200);
  });

  test("every other error has a reason too", async () => {
    const member = await newMember();
    const short = await change(member, {
      current_password: member.password,
      new_password: "short",
    });
    expect(short.status).toBe(422);
    expect(short.body.reason).toBe("invalid_input");
    expect(JSON.stringify(short.body)).not.toContain(member.password);

    const empty = await change(member, { current_password: "", new_password: NEW });
    expect(empty.status).toBe(422);
    expect(empty.body.reason).toBe("invalid_input");

    for (const as of [undefined, { ...member, token: "nonsense" }]) {
      const res = await call("POST", "/auth/change-password", {
        as,
        body: { current_password: member.password, new_password: NEW },
      });
      expect(res.status).toBe(401);
      expect(res.body.reason).toBe("not_signed_in");
    }

    const headers = { "x-real-ip": "198.51.100.7" };
    let last;
    for (let i = 0; i < 40; i++) {
      last = await change(member, { current_password: "x", new_password: NEW }, headers);
      if (last.status === 429) break;
    }
    expect(last!.status).toBe(429);
    expect(last!.body.reason).toBe("too_many_attempts");
  });
});

describe("other devices", () => {
  test("are signed out, and this one stays", async () => {
    const member = await newMember();
    const [here, phone, laptop] = [
      await signIn(member),
      await signIn(member),
      await signIn(member),
    ];
    const res = await change(member, {
      current_password: member.password,
      new_password: NEW,
      refresh_token: here,
    });
    expect(res.status).toBe(200);
    expect(await refresh(here)).toBe(200);
    expect(await refresh(phone)).toBe(401);
    expect(await refresh(laptop)).toBe(401);
    expect(await sessions(member)).toBe(1);
  });

  test("without a refresh token, every session ends", async () => {
    const member = await newMember();
    const here = await signIn(member);
    await change(member, { current_password: member.password, new_password: NEW });
    expect(await refresh(here)).toBe(401);
    expect(await sessions(member)).toBe(0);
  });

  test("someone else's refresh token, or nonsense, keeps nothing", async () => {
    const other = await newMember();
    const theirs = await signIn(other);
    for (const refresh_token of [theirs, "", "nonsense", "."]) {
      const member = await newMember();
      const here = await signIn(member);
      const res = await change(member, {
        current_password: member.password,
        new_password: NEW,
        refresh_token,
      });
      expect(res.status).toBe(200);
      expect(await refresh(here)).toBe(401);
      expect(await sessions(member)).toBe(0);
    }
    expect(await refresh(theirs)).toBe(200);
  });

  test("a pass given before the change no longer works", async () => {
    const member = await newMember();
    const other = await newMember();
    const old = await confirm(member);
    await confirm(other);
    await change(member, { current_password: member.password, new_password: NEW });
    const res = await call("PATCH", "/members/me", {
      as: member,
      body: { bank_account: "9999999999" },
      headers: { "x-money-confirm": old },
    });
    expect(res.status).toBe(403);
    expect(res.body.reason).toBe("confirm_password");
    const passes = (id: string) =>
      count(owner`SELECT count(*) FROM money_confirmations WHERE user_id = ${id}`);
    expect(await passes(member.id)).toBe(0);
    expect(await passes(other.id)).toBe(1);
  });

  test("the password stays changed when the sessions could not be ended", async () => {
    const member = await newMember();
    await owner.unsafe(`
      CREATE FUNCTION pg_temp_fail() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN RAISE EXCEPTION ''no audit''; END';
      CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log FOR EACH ROW
        WHEN (NEW.action = 'change_password') EXECUTE FUNCTION pg_temp_fail();
    `);
    try {
      const here = await signIn(member);
      const res = await change(member, {
        current_password: member.password,
        new_password: NEW,
      });
      expect(res.status).toBe(500);
      expect(res.body.reason).toBe("sessions_not_ended");
      expect(await refresh(here)).toBe(200);
      expect(await canSignIn(member, NEW)).toBe(true);
    } finally {
      await owner.unsafe(`
        DROP TRIGGER fail_audit ON audit_log; DROP FUNCTION pg_temp_fail();
      `);
    }
  });
});

describe("telling people", () => {
  test("it is audited without a password or a token", async () => {
    const member = await newMember();
    const here = await signIn(member);
    await change(member, {
      current_password: member.password,
      new_password: NEW,
      refresh_token: here,
    });
    const rows = await owner`
      SELECT * FROM audit_log WHERE actor_id = ${member.id} AND action = 'change_password'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity: "profiles",
      entity_id: member.id,
      metadata: { sessions_ended: 0 },
    });
    const text = JSON.stringify(rows);
    for (const secret of [member.password, NEW, here, here.split(".")[0]]) {
      expect(text).not.toContain(secret);
    }
  });

  test("the member is told", async () => {
    const member = await newMember();
    await change(member, { current_password: member.password, new_password: NEW });
    const [row] = await owner`SELECT * FROM notifications WHERE member_id = ${member.id}`;
    expect(row).toMatchObject({ type: "security", title: "Your password was changed" });
  });

  test("an admin can change theirs and is sent nothing", async () => {
    const admin = await newAdmin();
    const res = await change(admin, { current_password: admin.password, new_password: NEW });
    expect(res.status).toBe(200);
    expect(
      await count(owner`SELECT count(*) FROM notifications WHERE member_id = ${admin.id}`),
    ).toBe(0);
    const [row] = await owner`
      SELECT entity FROM audit_log WHERE actor_id = ${admin.id} AND action = 'change_password'
    `;
    expect(row.entity).toBe("admin_profiles");
  });

  test("a failed notification does not fail the request", async () => {
    const member = await newMember();
    await owner`ALTER TABLE notifications RENAME TO notifications_away`;
    try {
      const res = await change(member, {
        current_password: member.password,
        new_password: NEW,
      });
      expect(res.status).toBe(200);
    } finally {
      await owner`ALTER TABLE notifications_away RENAME TO notifications`;
    }
  });
});
