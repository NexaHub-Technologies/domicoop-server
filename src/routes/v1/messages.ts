import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { sql, type Row } from "@/lib/db";
import { uuidParam } from "@/utils/validators";
import { NotificationService } from "@/services/notificationService";

const notificationService = NotificationService.getInstance();

/** A thread's replies as a JSON array, oldest first (the PostgREST embed it replaces). */
const replies = () => sql`
  COALESCE((
    SELECT json_agg(
             json_build_object('id', r.id, 'body', r.body, 'sender_id', r.sender_id, 'created_at', r.created_at)
             ORDER BY r.created_at
           )
      FROM message_replies r
     WHERE r.message_id = m.id
  ), '[]'::json) AS message_replies
`;

export const messageRoutes = new Elysia({ prefix: "/messages" })
  .use(authenticate)

  // support/index.tsx → GET /messages/me
  .get("/me", async ({ userId }) => {
    return await sql`
      SELECT m.*, ${replies()}
        FROM messages m
       WHERE m.member_id = ${userId!}
       ORDER BY m.updated_at DESC
    `;
  })

  // support/index.tsx → POST /messages (new ticket)
  .post(
    "/",
    async ({ userId, body }) => {
      const data = await sql.begin(async (tx) => {
        const [message] = await tx<Row<"messages">[]>`
          INSERT INTO messages (member_id, subject, status)
          VALUES (${userId!}, ${body.subject}, 'open')
          RETURNING *
        `;
        await tx`
          INSERT INTO message_replies (message_id, sender_id, body)
          VALUES (${message.id}, ${userId!}, ${body.body})
        `;
        return message;
      });

      // Let admins know a new support ticket arrived (admin-only channels)
      await notificationService.notify({
        userIds: [],
        type: "security",
        title: "New support ticket",
        body: body.subject,
        data: { event: "message_created", message_id: data.id, member_id: userId },
        notifyAdmins: true,
        pushAdmins: true,
      });

      return data;
    },
    {
      body: t.Object({
        subject: t.String({ minLength: 3 }),
        body: t.String({ minLength: 10 }),
      }),
    },
  )

  .post(
    "/:id/reply",
    async ({ params, userId, body, role }) => {
      if (role !== "admin") {
        const [thread] = await sql`SELECT member_id FROM messages WHERE id = ${params.id}`;
        if (thread?.member_id !== userId)
          throw new Error("Not authorised to reply to this thread");
      }
      const { data, thread } = await sql.begin(async (tx) => {
        const [reply] = await tx<Row<"message_replies">[]>`
          INSERT INTO message_replies (message_id, sender_id, body)
          VALUES (${params.id}, ${userId!}, ${body.body})
          RETURNING *
        `;
        const [message] = await tx<{ member_id: string }[]>`
          UPDATE messages
             SET updated_at = now(),
                 status = ${role === "admin" ? "in_progress" : "open"}
           WHERE id = ${params.id}
          RETURNING member_id
        `;
        return { data: reply, thread: message };
      });

      // Notify the other party
      if (thread && role === "admin") {
        await notificationService.notify({
          userIds: [thread.member_id],
          type: "security",
          title: "New reply from admin",
          body: body.body.slice(0, 80),
          data: { event: "message_reply", message_id: params.id },
          action: { label: "View Message", url: "/messages" },
        });
      } else if (thread) {
        // Member replied — surface it on the admin dashboard
        await notificationService.notify({
          userIds: [],
          type: "security",
          title: "New reply on support ticket",
          body: body.body.slice(0, 80),
          data: { event: "message_reply", message_id: params.id, member_id: thread.member_id },
          notifyAdmins: true,
          pushAdmins: true,
        });
      }
      return data;
    },
    {
      params: uuidParam,
      body: t.Object({ body: t.String({ minLength: 1 }) }),
    },
  )

  .use(requireAdmin)

  .get(
    "/",
    async ({ query }) => {
      return await sql`
        SELECT m.*,
               (SELECT json_build_object('full_name', p.full_name, 'member_no', p.member_no)
                  FROM profiles p WHERE p.id = m.member_id) AS profiles,
               ${replies()}
          FROM messages m
         ${query.status ? sql`WHERE m.status = ${query.status}` : sql``}
         ORDER BY m.updated_at DESC
      `;
    },
    { query: t.Partial(t.Object({ status: t.String() })) },
  )

  .patch(
    "/:id/status",
    async ({ params, body, set }) => {
      const [data] = await sql`
        UPDATE messages SET status = ${body.status}, updated_at = now()
         WHERE id = ${params.id}
        RETURNING *
      `;
      if (!data) {
        set.status = 404;
        throw new Error("Message not found");
      }
      return data;
    },
    {
      params: uuidParam,
      body: t.Object({
        status: t.Union([
          t.Literal("open"),
          t.Literal("in_progress"),
          t.Literal("resolved"),
          t.Literal("closed"),
        ]),
      }),
    },
  );
