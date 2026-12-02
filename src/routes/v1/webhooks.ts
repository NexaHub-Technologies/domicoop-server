import Elysia from "elysia";
import { verifyPaystackSignature } from "@/middleware/validateWebhook";
import { processEvent, saveEvent } from "@/services/money/events";

/**
 * Messages from Paystack. Signature first, then save, then act.
 *
 * 200 means "saved and finished". Anything else makes Paystack send it again,
 * which is safe: every step can be repeated.
 */
export const webhookRoutes = new Elysia({ prefix: "/webhooks" }).post(
  "/paystack",
  async ({ body, request, set }) => {
    // The raw text: the signature covers the exact bytes Paystack sent.
    const rawBody = body as string;
    const signature = request.headers.get("x-paystack-signature");
    if (!signature || !verifyPaystackSignature(rawBody, signature)) {
      set.status = 401;
      return { error: "Invalid webhook signature" };
    }

    let payload: { event: string; data: Record<string, unknown> };
    try {
      payload = JSON.parse(rawBody);
    } catch {
      set.status = 400;
      return { error: "Invalid JSON payload" };
    }
    if (typeof payload?.event !== "string") {
      set.status = 400;
      return { error: "Invalid JSON payload" };
    }

    const id = await saveEvent(payload);
    if (!(await processEvent(id))) {
      set.status = 500;
      return { error: "Saved, but not processed yet" };
    }
    return { received: true };
  },
  { parse: ({ request }) => request.text() },
);
