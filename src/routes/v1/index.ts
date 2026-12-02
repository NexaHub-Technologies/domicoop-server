import Elysia from "elysia";
import { authRoutes } from "./auth";
import { registrationRoutes } from "./registration";
import { memberRoutes } from "./members";
import { adminRoutes } from "./admins";
import { dashboardRoutes } from "./dashboard";
import { contributionRoutes } from "./contributions";
import { paymentRoutes } from "./payments";
import { loanRoutes } from "./loans";
import { moneyRoutes } from "./money";
import { dividendRoutes } from "./dividends";
import { messageRoutes } from "./messages";
import { notificationRoutes } from "./notifications";
import { announcementRoutes } from "./announcements";
import { reportRoutes } from "./reports";
import { bankRoutes } from "./banks";
import { webhookRoutes } from "./webhooks";
import { cronRoutes } from "./cron";

export const v1Routes = new Elysia({ prefix: "/v1" })
  .use(authRoutes)
  .use(registrationRoutes)
  .use(memberRoutes)
  .use(adminRoutes)
  .use(dashboardRoutes)
  .use(contributionRoutes)
  .use(paymentRoutes)
  .use(loanRoutes)
  .use(moneyRoutes)
  .use(dividendRoutes)
  .use(messageRoutes)
  .use(notificationRoutes)
  .use(announcementRoutes)
  .use(reportRoutes)
  .use(bankRoutes)
  .use(webhookRoutes)
  .use(cronRoutes);

// The notification WebSocket (/v1/ws/notifications) is not an Elysia route:
// src/server.ts upgrades it before requests reach the app. See
// src/realtime/notificationSocket.ts.
