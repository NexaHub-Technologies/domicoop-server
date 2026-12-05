/** A pretend Neon Auth: passwords in memory, users and sessions in the test database. */
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import postgres from "postgres";

const passwords = new Map<string, { id: string; password: string; name: string }>();
const trouble = new Map<string, number>();
let key: CryptoKey;
let issuer = "";

export function setPassword(email: string, id: string, password: string, name = "Test") {
  passwords.set(email.toLowerCase(), { id, password, name });
}

/** Make one path answer with this status until it is cleared. */
export function setTrouble(path: string, status: number | null) {
  if (status === null) trouble.delete(path);
  else trouble.set(path, status);
}

export async function tokenFor(id: string, email: string): Promise<string> {
  return new SignJWT({ email, name: "Test", emailVerified: true })
    .setProtectedHeader({ alg: "EdDSA", kid: "test" })
    .setSubject(id)
    .setIssuer(issuer)
    .setAudience(issuer)
    .setExpirationTime("1h")
    .sign(key);
}

export async function startFakeAuth(): Promise<{ url: string }> {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  key = pair.privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test", alg: "EdDSA" };
  let db: ReturnType<typeof postgres> | undefined;
  const sql = () =>
    (db ??= postgres(process.env.OWNER_DATABASE_URL!, { max: 2, onnotice: () => {} }));

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {};
      const withCookie = async (data: unknown, userId: string) => {
        const token = crypto.randomUUID().replaceAll("-", "");
        await sql()`INSERT INTO neon_auth.session ("userId", token) VALUES (${userId}, ${token})`;
        return Response.json(data, {
          headers: {
            "set-cookie": `__Secure-neon-auth.session_token=${token}.signature%3D; Path=/`,
          },
        });
      };
      // The cookie is the session's token and a signature.
      const session = req.headers.get("cookie")?.split("=")[1]?.split(".")[0] ?? "";
      const signedIn = async () => {
        const [row] = await sql()`
          SELECT u.id, u.email FROM neon_auth.session s JOIN neon_auth."user" u ON u.id = s."userId"
           WHERE s.token = ${session}
        `;
        return row && passwords.has(row.email) ? (row as { id: string; email: string }) : null;
      };
      const status = trouble.get(path);
      if (status) return Response.json({ message: "Trouble" }, { status });
      if (path.endsWith("/jwks.json")) return Response.json({ keys: [jwk] });
      if (path === "/sign-in/email") {
        const email = String(body.email).toLowerCase();
        const user = passwords.get(email);
        if (!user || user.password !== body.password) {
          return Response.json({ message: "Invalid email or password" }, { status: 401 });
        }
        return withCookie(
          { user: { id: user.id, email, name: user.name, emailVerified: true } },
          user.id,
        );
      }
      if (path === "/sign-up/email") {
        const email = String(body.email).toLowerCase();
        if (passwords.has(email)) {
          return Response.json(
            { message: "exists", code: "USER_ALREADY_EXISTS" },
            { status: 422 },
          );
        }
        const [row] = await sql()`
          INSERT INTO neon_auth."user" (name, email) VALUES (${body.name}, ${email})
          ON CONFLICT DO NOTHING RETURNING id
        `;
        if (!row)
          return Response.json(
            { message: "exists", code: "USER_ALREADY_EXISTS" },
            { status: 422 },
          );
        setPassword(email, row.id, body.password, body.name);
        return Response.json({
          user: { id: row.id, email, name: body.name, emailVerified: false },
          token: crypto.randomUUID(),
        });
      }
      if (path === "/token") {
        const user = await signedIn();
        if (!user) return Response.json({}, { status: 401 });
        return Response.json({ token: await tokenFor(user.id, user.email) });
      }
      if (path === "/sign-out") {
        await sql()`DELETE FROM neon_auth.session WHERE token = ${session}`;
        return Response.json({ success: true });
      }
      if (path === "/change-password") {
        const user = await signedIn();
        if (!user) return Response.json({ message: "Unauthorized" }, { status: 401 });
        const stored = passwords.get(user.email)!;
        if (stored.password !== body.currentPassword) {
          return Response.json(
            { message: "Invalid password", code: "INVALID_PASSWORD" },
            { status: 400 },
          );
        }
        if (String(body.newPassword).length > 128) {
          return Response.json(
            { message: "Password too long", code: "PASSWORD_TOO_LONG" },
            { status: 400 },
          );
        }
        stored.password = body.newPassword;
        return Response.json({ user: { id: user.id } });
      }
      return Response.json({ success: true });
    },
  });
  issuer = `http://127.0.0.1:${server.port}`;
  return { url: issuer };
}
