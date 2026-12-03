/**
 * Removes notification logs older than 60 days. Scheduled through
 * GET /v1/cron/cleanup-notifications (a Vercel cron, see vercel.json), or run
 * by hand with `bun run cleanup:notifications`.
 */

import { sql } from "../lib/db";

export async function cleanupOldNotifications(): Promise<{
  success: boolean;
  deletedCount: number;
  error?: string;
}> {
  try {
    console.log("[Cleanup] Starting notification cleanup job...");

    const [{ deleted }] = await sql<{ deleted: number }[]>`
      SELECT cleanup_old_notifications() AS deleted
    `;

    console.log(`[Cleanup] Deleted ${deleted} old notifications`);

    return { success: true, deletedCount: deleted || 0 };
  } catch (error) {
    console.error("[Cleanup] Unexpected error:", error);
    return {
      success: false,
      deletedCount: 0,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

// If this file is run directly (`bun run cleanup:notifications`). Also
// imported by routes/v1/cron.ts, where this block must not run.
if (import.meta.main) {
  cleanupOldNotifications().then((result) => {
    if (result.success) {
      console.log(`[Cleanup] Job completed. Deleted ${result.deletedCount} notifications.`);
      process.exit(0);
    } else {
      console.error("[Cleanup] Job failed:", result.error);
      process.exit(1);
    }
  });
}
