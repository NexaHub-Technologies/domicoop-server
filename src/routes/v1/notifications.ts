import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { sql, type Row } from "@/lib/db";
import {
  NotificationService,
  fromWireId,
  serializeNotification,
} from "@/services/notificationService";

const notificationService = NotificationService.getInstance();

const notificationTypeSchema = t.Union([
  t.Literal("loan"),
  t.Literal("contribution"),
  t.Literal("dividend"),
  t.Literal("security"),
  t.Literal("meeting"),
]);

async function unreadCount(userId: string): Promise<number> {
  const [{ count }] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM notifications WHERE member_id = ${userId} AND NOT read
  `;
  return count;
}

/**
 * Notification Routes (v2 REST contract)
 *
 * Inbox with pagination + unread meta, per-notification and bulk read state,
 * device (push token) registry, and notification preferences.
 *
 * @route /notifications
 */
export const notificationRoutes = new Elysia({ prefix: "/notifications" })
  .use(authenticate)

  // 1. GET /notifications/me?page&limit — paginated inbox, newest first
  .get(
    "/me",
    async ({ userId, query }) => {
      const page = Math.max(1, query.page ?? 1);
      const limit = Math.min(100, Math.max(1, query.limit ?? 20));
      const from = (page - 1) * limit;

      const [data, [{ total }], unread_count] = await Promise.all([
        sql<Row<"notifications">[]>`
          SELECT * FROM notifications
           WHERE member_id = ${userId!}
           ORDER BY created_at DESC
           LIMIT ${limit} OFFSET ${from}
        `,
        sql<{ total: number }[]>`
          SELECT count(*)::int AS total FROM notifications WHERE member_id = ${userId!}
        `,
        unreadCount(userId!),
      ]);

      return {
        notifications: data.map(serializeNotification),
        meta: {
          page,
          limit,
          total,
          total_pages: Math.ceil(total / limit),
          unread_count,
        },
      };
    },
    { query: t.Partial(t.Object({ page: t.Numeric(), limit: t.Numeric() })) },
  )

  // 3. POST /notifications/me/read-all — mark everything read
  .post("/me/read-all", async ({ userId }) => {
    await sql`UPDATE notifications SET read = true WHERE member_id = ${userId!} AND NOT read`;
    return { unread_count: 0 };
  })

  // 4. DELETE /notifications/me — clear the inbox
  .delete("/me", async ({ userId }) => {
    await sql`DELETE FROM notifications WHERE member_id = ${userId!}`;
    return new Response(null, { status: 204 });
  })

  // 2. PATCH /notifications/{id}/read — idempotent single-notification read
  .patch("/:id/read", async ({ userId, params, set }) => {
    const id = fromWireId(params.id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      set.status = 404;
      return { error: "Notification not found" };
    }

    const [data] = await sql<Row<"notifications">[]>`
      UPDATE notifications SET read = true
       WHERE id = ${id} AND member_id = ${userId!}
      RETURNING *
    `;

    if (!data) {
      set.status = 404;
      return { error: "Notification not found" };
    }

    return {
      notification: serializeNotification(data),
      unread_count: await unreadCount(userId!),
    };
  })

  // 5. POST /notifications/devices — idempotent upsert on token
  .post(
    "/devices",
    async ({ userId, body, set }) => {
      // xmax is 0 only on a freshly inserted row, so this tells a new device
      // (201) from a re-registered one (200) in the same statement.
      const [{ inserted }] = await sql<{ inserted: boolean }[]>`
        INSERT INTO notification_devices (member_id, token, platform, device_name, updated_at)
        VALUES (${userId!}, ${body.token}, ${body.platform}, ${body.device_name ?? null}, now())
        ON CONFLICT (token) DO UPDATE
          SET member_id = EXCLUDED.member_id,
              platform = EXCLUDED.platform,
              device_name = EXCLUDED.device_name,
              updated_at = EXCLUDED.updated_at
        RETURNING (xmax = 0) AS inserted
      `;

      set.status = inserted ? 201 : 200;
      return { success: true };
    },
    {
      body: t.Object({
        token: t.String({ minLength: 1 }),
        platform: t.Union([t.Literal("ios"), t.Literal("android")]),
        device_name: t.Optional(t.String()),
      }),
    },
  )

  // 6. POST /notifications/devices/unregister — POST not DELETE (Expo tokens contain [])
  .post(
    "/devices/unregister",
    async ({ body }) => {
      await sql`DELETE FROM notification_devices WHERE token = ${body.token}`;
      return new Response(null, { status: 204 });
    },
    { body: t.Object({ token: t.String({ minLength: 1 }) }) },
  )

  // 7. GET /notifications/preferences
  .get("/preferences", async ({ userId }) => {
    return notificationService.getPreferences(userId!);
  })

  // 8. PATCH /notifications/preferences — partial update, returns full object;
  //    `security` is server-enforced always-true and cannot be changed
  .patch(
    "/preferences",
    async ({ userId, body }) => {
      const current = await notificationService.getPreferences(userId!);
      const categories = { ...current.categories, ...body.categories };

      const row = {
        member_id: userId!,
        push_enabled: body.push_enabled ?? current.push_enabled,
        loan_enabled: categories.loan,
        contribution_enabled: categories.contribution,
        dividend_enabled: categories.dividend,
        meeting_enabled: categories.meeting,
      };
      await sql`
        INSERT INTO notification_preferences ${sql(row)}
        ON CONFLICT (member_id) DO UPDATE
          SET push_enabled = EXCLUDED.push_enabled,
              loan_enabled = EXCLUDED.loan_enabled,
              contribution_enabled = EXCLUDED.contribution_enabled,
              dividend_enabled = EXCLUDED.dividend_enabled,
              meeting_enabled = EXCLUDED.meeting_enabled,
              updated_at = now()
      `;

      return notificationService.getPreferences(userId!);
    },
    {
      body: t.Object({
        push_enabled: t.Optional(t.Boolean()),
        categories: t.Optional(
          t.Partial(
            t.Object({
              loan: t.Boolean(),
              contribution: t.Boolean(),
              dividend: t.Boolean(),
              security: t.Boolean(),
              meeting: t.Boolean(),
            }),
          ),
        ),
      }),
    },
  )

  // Test: send a single push notification directly via Expo API
  .use(requireAdmin)
  .post(
    "/push/test",
    async ({ body, set }) => {
      const expoApiUrl = "https://exp.host/--/api/v2/push/send";

      const payload = {
        to: body.to,
        title: body.title,
        body: body.body,
        data: body.data ?? {},
        sound: body.sound ?? "default",
        priority: body.priority ?? "high",
      };

      const response = await fetch(expoApiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(process.env.EXPO_ACCESS_TOKEN
            ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` }
            : {}),
        },
        body: JSON.stringify(payload),
      });

      const result = await response.json();

      if (!response.ok) {
        set.status = response.status;
        throw new Error(result.message ?? "Expo push API error");
      }

      return result;
    },
    {
      body: t.Object({
        to: t.String({ description: "Expo push token (e.g. ExponentPushToken[xxx])" }),
        title: t.String(),
        body: t.String(),
        data: t.Optional(t.Record(t.String(), t.Unknown())),
        sound: t.Optional(t.String()),
        priority: t.Optional(
          t.Union([t.Literal("default"), t.Literal("normal"), t.Literal("high")]),
        ),
      }),
    },
  )

  // Admin broadcast
  .post(
    "/broadcast",
    async ({ body }) => {
      // Fetch target members (no push-token filter — tokenless users still
      // get the inbox row and WebSocket frame)
      // Compared as text so a malformed id matches nothing instead of
      // failing the cast
      const members = await sql<{ id: string }[]>`
        SELECT id FROM profiles
         WHERE status = 'active'
           ${body.member_ids?.length ? sql`AND id::text = ANY(${body.member_ids}::text[])` : sql``}
      `;
      const userIds = members.map((m) => m.id);

      const { delivered } = await notificationService.notify({
        userIds,
        type: body.type ?? "meeting",
        title: body.title,
        body: body.body,
        data: { ...body.data, recipientCount: userIds.length },
        action: body.action,
        notifyAdmins: true,
      });

      return { sent: delivered };
    },
    {
      body: t.Object({
        title: t.String(),
        body: t.String(),
        type: t.Optional(notificationTypeSchema),
        member_ids: t.Optional(t.Array(t.String())),
        data: t.Optional(t.Record(t.String(), t.String())),
        action: t.Optional(t.Object({ label: t.String(), url: t.String() })),
      }),
    },
  );
