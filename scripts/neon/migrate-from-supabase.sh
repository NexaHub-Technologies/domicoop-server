#!/usr/bin/env bash
# Copy the Supabase database (public schema + auth users) into an EMPTY Neon
# branch. Re-run against a fresh branch for the production cutover; storage
# objects are copied separately by scripts/neon/copy-storage.ts.
#
#   SUPABASE_DB_URL=postgresql://postgres.<ref>@<pooler-host>:5432/postgres \
#   PGPASSWORD=<supabase db password> \
#   NEON_DB_URL=<target branch DATABASE_URL_UNPOOLED> \
#   scripts/neon/migrate-from-supabase.sh
#
# Steps:
#   1. table definitions from db/migrations/0001_baseline.sql (pre-data half)
#   2. public-schema rows from Supabase (no triggers or FKs exist yet, so the
#      rows land exactly as they are, with no trigger side effects)
#   3. indexes, constraints and triggers (post-data half), which validates
#      every FK against the copied rows
#   4. auth users → neon_auth."user", keeping their UUIDs so every member_id
#      still matches. Passwords cannot move (different hashing), so users have
#      no credential until they reset their password
#   5. the remaining db/migrations via scripts/db-migrate.ts
set -euo pipefail

: "${SUPABASE_DB_URL:?set SUPABASE_DB_URL}"
: "${NEON_DB_URL:?set NEON_DB_URL}"

root="$(cd "$(dirname "$0")/../.." && pwd)"
baseline="$root/db/migrations/0001_baseline.sql"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

neon() { PGPASSWORD= psql "$NEON_DB_URL" -X -v ON_ERROR_STOP=1 -q "$@"; }

if [ "$(neon -At -c "select count(*) from pg_tables where schemaname = 'public'")" != "0" ]; then
  echo "Target already has tables in public; use an empty branch." >&2
  exit 1
fi

echo "1/5 table definitions"
sed '/^-- @@ post-data @@$/,$d' "$baseline" > "$work/pre.sql"
sed -n '/^-- @@ post-data @@$/,$p' "$baseline" > "$work/post.sql"
neon -1 -f "$work/pre.sql"

echo "2/5 data"
pg_dump "$SUPABASE_DB_URL" --data-only --schema=public --no-owner --no-privileges \
  | grep -v -E '^\\(un)?restrict ' > "$work/data.sql"
neon -1 -f "$work/data.sql"

echo "3/5 indexes, constraints, triggers"
neon -1 -f "$work/post.sql"

echo "4/5 auth users"
psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -q -c "\copy (
  select u.id,
         lower(u.email),
         coalesce(nullif(p.full_name, ''), nullif(a.full_name, ''),
                  u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name',
                  split_part(u.email, '@', 1)),
         u.email_confirmed_at is not null,
         u.created_at,
         coalesce(u.updated_at, u.created_at)
    from auth.users u
    left join public.profiles p on p.id = u.id
    left join public.admin_profiles a on a.id = u.id
   where u.email is not null and u.deleted_at is null
) to '$work/users.csv' with (format csv)"
neon <<SQL
create temp table import_users (id uuid, email text, name text, verified boolean, created timestamptz, updated timestamptz);
\copy import_users from '$work/users.csv' with (format csv)
-- role 'user' for everyone, admins included: DOMICOOP admins are rows in
-- admin_profiles. Neon Auth's own 'admin' role would let them call its admin
-- endpoints (set passwords, impersonate) directly.
insert into neon_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt", role, banned)
select id, name, email, verified, created, updated, 'user', false from import_users
on conflict (id) do nothing;
SQL
echo "   $(neon -At -c 'select count(*) from neon_auth."user"') auth users"

echo "5/5 remaining migrations"
DATABASE_URL="$NEON_DB_URL" DATABASE_URL_UNPOOLED="$NEON_DB_URL" bun "$root/scripts/db-migrate.ts" --mark 0001_baseline.sql
DATABASE_URL="$NEON_DB_URL" DATABASE_URL_UNPOOLED="$NEON_DB_URL" bun "$root/scripts/db-migrate.ts"

echo "Done. Row counts:"
neon -c "select relname as table, n_live_tup as rows from pg_stat_user_tables where schemaname = 'public' order by relname"
