/** A pretend Neon Auth: passwords in memory, users in the test database. */
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import postgres from "postgres";

const passwords = new Map<string, { id: string; password: string; name: string }>();
const sessions = new Map<string, string>();
let key: CryptoKey;
let issuer = "";

export function setPassword(email: string, id: string, password: string, name = "Test") {
  passwords.set(email.toLowerCase(), { id, password, name });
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
      const withCookie = (data: unknown, email: string) => {
        const session = crypto.randomUUID();
        sessions.set(session, email);
        return Response.json(data, {
          headers: { "set-cookie": `__Secure-neon-auth.session_token=${session}; Path=/` },
        });
      };
      if (path.endsWith("/jwks.json")) return Response.json({ keys: [jwk] });
      if (path === "/sign-in/email") {
        const email = String(body.email).toLowerCase();
        const user = passwords.get(email);
        if (!user || user.password !== body.password) {
          return Response.json({ message: "Invalid email or password" }, { status: 401 });
        }
        return withCookie(
          { user: { id: user.id, email, name: user.name, emailVerified: true } },
          email,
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
        const session = req.headers.get("cookie")?.split("=")[1] ?? "";
        const user = passwords.get(sessions.get(session) ?? "");
        if (!user) return Response.json({}, { status: 401 });
        return Response.json({ token: await tokenFor(user.id, sessions.get(session)!) });
      }
      return Response.json({ success: true });
    },
  });
  issuer = `http://127.0.0.1:${server.port}`;
  return { url: issuer };
}
