/**
 * Bootstrap an admin account.
 *
 * Admins live in the `admin_profiles` table; a row there grants admin access.
 * The /admins API requires an existing admin, so the FIRST admin must be
 * created here, straight against the database and Neon Auth.
 *
 * Run: bun run scripts/create-admin.ts <email> <password> "<full name>" [phone]
 * (with DATABASE_URL, NEON_AUTH_BASE_URL and NEON_AUTH_ORIGIN in the env)
 */

import { createUser, deleteUser, provisionAccount } from "@/lib/auth";
import { sql } from "@/lib/db";

async function createAdmin() {
  const [email, password, fullName, phone] = process.argv.slice(2);

  if (!email || !password || !fullName) {
    console.error(
      'Usage: bun run scripts/create-admin.ts <email> <password> "<full name>" [phone]',
    );
    process.exit(1);
  }
  if (password.length < 8) {
    console.error("Password must be at least 8 characters.");
    process.exit(1);
  }

  console.log(`Creating admin ${email}...`);

  let userId: string;
  try {
    const user = await createUser({ email, password, name: fullName, emailVerified: true });
    userId = user.id;
  } catch (error) {
    console.error("Failed to create the login:", (error as Error).message);
    process.exit(1);
  }

  try {
    await provisionAccount(sql, { id: userId, email }, "admin", { full_name: fullName, phone });
    // Someone has to be able to make the other admins.
    await sql`
      UPDATE admin_profiles SET is_super_admin = true
       WHERE id = ${userId} AND NOT EXISTS (SELECT 1 FROM admin_profiles WHERE is_super_admin)
    `;
  } catch (error) {
    await deleteUser(userId).catch(() => {});
    console.error("admin_profiles insert failed; login removed:", (error as Error).message);
    process.exit(1);
  }

  console.log(`✓ Admin created: ${email} (${userId})`);
}

createAdmin().finally(() => sql.end());
