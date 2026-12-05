/**
 * Runs before every test file: a throwaway Postgres, a pretend Paystack and a
 * pretend Neon Auth. Nothing here ever reaches a real service.
 *
 *   bun test                 server signs in as domicoop_app (the safe role)
 *   TEST_AS_OWNER=1 bun test server signs in as the database owner
 *   TEST_PG=postgres://…     use a Postgres that is already running
 *
 * Needs `initdb` and `pg_ctl` on the PATH (any Postgres 15+ install).
 */
import { mock } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { startFakeAuth } from "./fakeAuth";
import { startFakePaystack } from "./fakePaystack";

const root = join(import.meta.dir, "..");

function run(cmd: string[]): void {
  const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`${cmd.join(" ")}\n${out.stderr.toString()}`);
}

function startPostgres(): string {
  const dir = mkdtempSync(join(tmpdir(), "domicoop-test-"));
  // bun test does not run "exit" handlers, so a helper waits for it to end.
  const cleanUp = `trap '' INT TERM HUP
    while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done
    pg_ctl -D "$0/pg" -m immediate stop
    rm -rf -- "$0"`;
  Bun.spawn(["sh", "-c", cleanUp, dir], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  run(["initdb", "-D", join(dir, "pg"), "-U", "postgres", "-A", "trust", "--no-sync"]);
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off`;
  run(["pg_ctl", "-D", join(dir, "pg"), "-o", options, "-l", join(dir, "log"), "-w", "start"]);
  return `postgres://postgres@127.0.0.1:${port}`;
}

const server = process.env.TEST_PG ?? startPostgres();
const url = (role: string, db: string) => {
  const u = new URL(server);
  u.username = role;
  u.pathname = `/${db}`;
  return u.toString();
};

const db = `t${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const admin = postgres(url("postgres", "postgres"), { max: 1, onnotice: () => {} });
await admin.unsafe(`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'domicoop_owner') THEN
    CREATE ROLE domicoop_owner LOGIN CREATEROLE BYPASSRLS;
  END IF; END $$`);
await admin.unsafe(`CREATE DATABASE ${db} OWNER domicoop_owner`);
await admin.end();

const owner = postgres(url("domicoop_owner", db), { max: 1, onnotice: () => {} });
await owner.unsafe(readFileSync(join(import.meta.dir, "neon_auth_stub.sql"), "utf8"));
const migrations = join(root, "db", "migrations");
await owner`CREATE TABLE public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`;
for (const file of readdirSync(migrations)
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  await owner.begin((tx) => tx.unsafe(readFileSync(join(migrations, file), "utf8")));
}
await owner`ALTER ROLE domicoop_app LOGIN`;
await owner.end();

const asOwner = process.env.TEST_AS_OWNER === "1";
const auth = await startFakeAuth();
const paystack = startFakePaystack();

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: url(asOwner ? "domicoop_owner" : "domicoop_app", db),
  DATABASE_URL_UNPOOLED: url(asOwner ? "domicoop_owner" : "domicoop_app", db),
  OWNER_DATABASE_URL: url("domicoop_owner", db),
  DATABASE_POOL_MAX: "20",
  NEON_AUTH_BASE_URL: auth.url,
  PAYSTACK_BASE_URL: paystack.url,
  PAYSTACK_SECRET_KEY: "sk_test_pretend",
  PAYSTACK_WEBHOOK_SECRET: "sk_test_pretend",
  PAYSTACK_TIMEOUT_MS: "400",
  CLIENT_ADMIN_ORIGIN:
    "http://localhost:3000,https://admin-dev.domicoop.org,https://domicoop-admin-git-dev-nexahubtechs-projects.vercel.app",
  CRON_SECRET: "cron-test",
  LOG_LEVEL: "silent",
});
delete process.env.PAYOUTS_ENABLED;

// Files and request logs are not what is being tested.
mock.module("@bogeychan/elysia-logger", () => ({
  logger: () => (app: unknown) => app,
}));
const signatures = {
  DOCUMENTS_BUCKET: "member-documents",
  uploadSignature: async (path: string) => path,
  uploadDocument: async (path: string) => path,
  signedDocumentUrl: async (path: string) => `https://files.test/${path}`,
  downloadDocument: async () => null,
};
mock.module(join(root, "src/services/signatures.ts"), () => signatures);
mock.module(join(root, "src/services/loanBond.ts"), () => ({
  renderLoanBond: async () => null,
  buildBondPdf: async () => new Uint8Array(),
}));
