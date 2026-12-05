/**
 * Apply db/migrations/*.sql in name order, each in its own transaction, and
 * record them in public.schema_migrations so each runs once.
 *
 *   bun --env-file=.env.dev scripts/db-migrate.ts            # apply pending
 *   bun --env-file=.env.dev scripts/db-migrate.ts --status   # list only
 *   bun ... scripts/db-migrate.ts --mark 0001_baseline.sql   # record without running
 *
 * Uses DATABASE_URL_UNPOOLED when set (DDL is happier off the pooler), else
 * DATABASE_URL.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/lib/db";

const dir = join(import.meta.dir, "..", "db", "migrations");
const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL_UNPOOLED or DATABASE_URL");

const sql = connect(url, { max: 1 });
const args = process.argv.slice(2);

await sql`
  CREATE TABLE IF NOT EXISTS public.schema_migrations (
    name       text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

const files = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const applied = new Set(
  (await sql<{ name: string }[]>`SELECT name FROM public.schema_migrations`).map((r) => r.name),
);

if (args[0] === "--mark") {
  for (const name of args.slice(1)) {
    if (!files.includes(name)) throw new Error(`No such migration: ${name}`);
    await sql`INSERT INTO public.schema_migrations (name) VALUES (${name}) ON CONFLICT DO NOTHING`;
    console.log(`marked ${name}`);
  }
} else {
  for (const file of files) {
    const done = applied.has(file);
    if (args[0] === "--status") {
      console.log(`${done ? "applied" : "pending"}  ${file}`);
      continue;
    }
    if (done) continue;
    const text = readFileSync(join(dir, file), "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`INSERT INTO public.schema_migrations (name) VALUES (${file})`;
    });
    console.log(`applied ${file}`);
  }
}

await sql.end();
