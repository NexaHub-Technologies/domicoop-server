import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { setWithTimestamp, sql } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { uuidParam } from "@/utils/validators";
import { NotificationService } from "@/services/notificationService";

const notificationService = NotificationService.getInstance();

export interface Announcement {
  id: string;
  title: string;
  body: string;
  author_id: string | null;
  published: boolean;
  created_at: string;
  updated_at: string;
}

/** Broadcast a newly published announcement to all active members */
async function notifyAnnouncementPublished(announcement: {
  id: string;
  title: string;
  body: string;
}): Promise<void> {
  const userIds = await notificationService.getTargetUserIds({ role: "member" });
  await notificationService.notify({
    userIds,
    type: "meeting",
    title: announcement.title,
    body: announcement.body.slice(0, 120),
    data: { event: "announcement_published", announcement_id: announcement.id },
    action: { label: "View Announcement", url: "/announcements" },
  });
}

export const announcementRoutes = new Elysia({ prefix: "/announcements" })

  // welcome.tsx → GET /announcements (public - latest 3 published)
  .get("/", async () => {
    return await sql`
      SELECT id, title, body, created_at
        FROM announcements
       WHERE published
       ORDER BY created_at DESC
       LIMIT 3
    `;
  })

  // Admin routes
  .use(authenticate)
  .use(requireAdmin)

  // GET /announcements/all — admin view all
  .get("/all", async () => {
    return await sql`
      SELECT id, title, body, author_id, published, created_at, updated_at
        FROM announcements
       ORDER BY created_at DESC
    `;
  })

  // POST /announcements — create new
  .post(
    "/",
    async ({ body, userId }) => {
      const [data] = await sql<Announcement[]>`
        INSERT INTO announcements (title, body, author_id, published)
        VALUES (${body.title}, ${body.body}, ${userId!}, ${body.published ?? false})
        RETURNING id, title, body, author_id, published, created_at, updated_at
      `;
      await writeAuditLog({
        actor_id: userId!,
        action: "create_announcement",
        entity: "announcements",
        entity_id: data.id,
      });

      if (data.published) {
        await notifyAnnouncementPublished(data);
      }

      return data;
    },
    {
      body: t.Object({
        title: t.String({ minLength: 3 }),
        body: t.String({ minLength: 10 }),
        published: t.Optional(t.Boolean()),
      }),
    },
  )

  // PATCH /announcements/:id — update
  .patch(
    "/:id",
    async ({ params, body, userId, set }) => {
      // Pre-read so we only broadcast on the unpublished → published transition
      const [previous] = await sql<{ published: boolean }[]>`
        SELECT published FROM announcements WHERE id = ${params.id}
      `;

      const [data] = await sql<Announcement[]>`
        UPDATE announcements ${setWithTimestamp(sql, body)}
         WHERE id = ${params.id}
        RETURNING id, title, body, author_id, published, created_at, updated_at
      `;
      if (!data) {
        set.status = 404;
        throw new Error("Announcement not found");
      }
      await writeAuditLog({
        actor_id: userId!,
        action: "update_announcement",
        entity: "announcements",
        entity_id: params.id,
      });

      if (data.published && previous && !previous.published) {
        await notifyAnnouncementPublished(data);
      }

      return data;
    },
    {
      params: uuidParam,
      body: t.Partial(
        t.Object({
          title: t.String({ minLength: 3 }),
          body: t.String({ minLength: 10 }),
          published: t.Boolean(),
        }),
      ),
    },
  )

  // DELETE /announcements/:id
  .delete(
    "/:id",
    async ({ params, userId }) => {
      await sql`DELETE FROM announcements WHERE id = ${params.id}`;
      await writeAuditLog({
        actor_id: userId!,
        action: "delete_announcement",
        entity: "announcements",
        entity_id: params.id,
      });
      return { success: true };
    },
    { params: uuidParam },
  );
