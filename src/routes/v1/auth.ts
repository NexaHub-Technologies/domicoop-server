import Elysia, { t } from "elysia";
import {
  ACCOUNT_CLOSED,
  AuthError,
  changePassword,
  isAccountClosed,
  refreshSession,
  requestPasswordReset,
  resetPassword,
  signInWithPassword,
  signOutAllSessions,
  verifyAccessToken,
} from "@/lib/auth";
import { sql } from "@/lib/db";
import { authenticate } from "@/middleware/authenticate";
import { authRateLimit } from "@/middleware/rateLimiter";
import { endedByClosing } from "@/services/accountClosure";
import { issueConfirmation } from "@/services/money/confirm";
import { NotificationService } from "@/services/notificationService";
import { writeAuditLog } from "@/utils/audit";

/**
 * Authentication Routes
 *
 * Handles all authentication-related endpoints for the DOMICOOP platform.
 * Both admin and member users use the same authentication flow.
 * Role-based access control is enforced via middleware and route handlers.
 * Accounts, sessions and passwords are Neon Auth's (see src/lib/auth.ts).
 *
 * @module routes/auth
 * @requires Elysia
 * @requires authenticate
 * @requires authRateLimit
 *
 * @example
 * ```typescript
 * import { authRoutes } from './routes/auth';
 * app.use(authRoutes);
 * ```
 */
export const authRoutes = new Elysia({ prefix: "/auth" })
  .use(authRateLimit)

  /**
   * Login with email and password
   *
   * Authenticates a user (admin or member) with their email and password.
   * Returns JWT tokens and user information including role.
   * If email verification is enabled, users must verify their email before logging in.
   *
   * @route POST /auth/login
   * @group Authentication
   * @param {Object} body - Request body
   * @param {string} body.email - User's email address
   * @param {string} body.password - User's password (min 8 characters)
   * @returns {Object} 200 - Success response
   * @returns {string} 200.access_token - JWT access token (15 minutes)
   * @returns {string} 200.refresh_token - Opaque refresh token (the Neon Auth session)
   * @returns {number} 200.expires_in - Token expiration time in seconds
   * @returns {Object} 200.user - User information
   * @returns {string} 200.user.id - User UUID
   * @returns {string} 200.user.email - User email
   * @returns {string} 200.user.role - User role ('admin' | 'member')
   * @returns {boolean} 200.user.email_verified - Whether email is verified
   * @returns {Error} 401 - Invalid credentials
   * @returns {Error} 403 - Email not verified (if REQUIRE_EMAIL_VERIFICATION=true)
   * @returns {Error} 403 - `account_closed`, only when the password is right
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/login
   * {
   *   "email": "user@example.com",
   *   "password": "password123"
   * }
   *
   * // Success Response
   * {
   *   "access_token": "eyJhbGciOiJFZERTQSIs...",
   *   "refresh_token": "xxx",
   *   "expires_in": 900,
   *   "user": {
   *     "id": "uuid",
   *     "email": "user@example.com",
   *     "role": "member",
   *     "email_verified": true
   *   }
   * }
   * ```
   */
  .post(
    "/login",
    async ({ body, set }) => {
      let session;
      try {
        session = await signInWithPassword(body.email, body.password);
      } catch (err) {
        set.status = err instanceof AuthError ? err.status : 401;
        throw new Error(err instanceof AuthError ? err.message : "Invalid login credentials");
      }

      if (await isAccountClosed(session.user.id)) {
        await signOutAllSessions(session.user.id);
        set.status = 403;
        return ACCOUNT_CLOSED;
      }

      if (!session.user.email_verified && process.env.REQUIRE_EMAIL_VERIFICATION === "true") {
        set.status = 403;
        throw new Error(
          "Please verify your email before logging in. Check your inbox for the verification link.",
        );
      }

      const [adminRow] =
        await sql`SELECT id FROM admin_profiles WHERE id = ${session.user.id}`;

      return {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: session.expires_in,
        user: {
          id: session.user.id,
          email: session.user.email,
          role: adminRow ? "admin" : "member",
          email_verified: session.user.email_verified,
        },
      };
    },
    {
      body: t.Object({
        email: t.String({ format: "email" }),
        password: t.String({ minLength: 8 }),
      }),
    },
  )

  /**
   * Retired. It made members without a paid fee. Use POST /v1/registration/intent
   * and then /v1/registration/apply.
   *
   * @deprecated
   * @route POST /auth/register
   * @returns {Error} 410 - Always
   */
  .post("/register", ({ set }) => {
    set.status = 410;
    return {
      error:
        "Please update the app to register. Registration now starts with the fee payment.",
      reason: "update_required",
    };
  })

  /**
   * Refresh access token
   *
   * Refreshes an expired access token using a valid refresh token.
   * Returns new access and refresh tokens.
   *
   * @route POST /auth/refresh
   * @group Authentication
   * @param {Object} body - Request body
   * @param {string} body.refresh_token - Valid refresh token
   * @returns {Object} 200 - Success response with new tokens
   * @returns {string} 200.access_token - New JWT access token
   * @returns {string} 200.refresh_token - Refresh token to use next time (may be unchanged)
   * @returns {number} 200.expires_in - Token expiration time in seconds
   * @returns {Error} 401 - Invalid or expired refresh token
   * @returns {Error} 403 - `account_closed`
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/refresh
   * {
   *   "refresh_token": "xxx"
   * }
   *
   * // Success Response
   * {
   *   "access_token": "eyJhbGciOiJFZERTQSIs...",
   *   "refresh_token": "xxx",
   *   "expires_in": 900
   * }
   * ```
   */
  .post(
    "/refresh",
    async ({ body, set }) => {
      let session;
      try {
        session = await refreshSession(body.refresh_token);
      } catch (err) {
        if (await endedByClosing(body.refresh_token)) {
          set.status = 403;
          return ACCOUNT_CLOSED;
        }
        set.status = 401;
        throw new Error(
          err instanceof AuthError ? err.message : "Invalid or expired refresh token",
        );
      }
      if (await isAccountClosed(session.user.id)) {
        await signOutAllSessions(session.user.id);
        set.status = 403;
        return ACCOUNT_CLOSED;
      }
      return {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: session.expires_in,
      };
    },
    { body: t.Object({ refresh_token: t.String() }) },
  )

  /**
   * Logout user
   *
   * Ends every session the user has (all devices), so no refresh token works
   * afterwards. An access token already issued stays valid until it expires
   * (at most 15 minutes): clients must discard it.
   *
   * @route POST /auth/logout
   * @group Authentication
   * @param {Object} headers - Request headers
   * @param {string} headers.authorization - Bearer token
   * @returns {Object} 200 - Success response
   * @returns {boolean} 200.success - Always true
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/logout
   * Authorization: Bearer <token>
   *
   * // Success Response
   * {
   *   "success": true
   * }
   * ```
   */
  .post("/logout", async ({ headers }) => {
    const token = headers["authorization"]?.replace("Bearer ", "").trim();
    const user = token ? await verifyAccessToken(token) : null;
    if (user) {
      await signOutAllSessions(user.id).catch((err) =>
        console.error(`[Logout] Could not end sessions for ${user.id}:`, err),
      );
    }
    return { success: true };
  })

  /**
   * Request password reset
   *
   * Emails a one-time reset code to the specified address. The client then
   * calls POST /auth/confirm-reset with the email, the code and the new
   * password. Always returns success to prevent email enumeration attacks.
   *
   * @route POST /auth/reset-password
   * @group Authentication
   * @param {Object} body - Request body
   * @param {string} body.email - User's email address
   * @returns {Object} 200 - Success response (even if email doesn't exist)
   * @returns {string} 200.message - Success message
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/reset-password
   * {
   *   "email": "user@example.com"
   * }
   *
   * // Success Response (same regardless of email existence)
   * {
   *   "message": "If that email is registered, a reset code has been sent."
   * }
   * ```
   */
  .post(
    "/reset-password",
    async ({ body }) => {
      try {
        await requestPasswordReset(body.email);
      } catch (err) {
        // Logged, not surfaced: the answer must not depend on the address
        console.error("[ResetPassword] Could not send a reset code:", err);
      }
      // Always return success — never leak whether email exists
      return { message: "If that email is registered, a reset code has been sent." };
    },
    { body: t.Object({ email: t.String({ format: "email" }) }) },
  )

  /**
   * Confirm password reset
   *
   * Sets a new password with the code emailed by POST /auth/reset-password.
   * This is also how accounts migrated from Supabase get a password: their
   * old password hashes could not be carried over.
   *
   * @route POST /auth/confirm-reset
   * @group Authentication
   * @param {Object} body - Request body
   * @param {string} body.email - The address the code was sent to
   * @param {string} body.otp - The code from the email
   * @param {string} body.password - New password (min 8 characters)
   * @returns {Object} 200 - Success response
   * @returns {boolean} 200.success - Always true
   * @returns {Error} 400 - Wrong or expired code, or weak password
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/confirm-reset
   * {
   *   "email": "user@example.com",
   *   "otp": "123456",
   *   "password": "newpassword123"
   * }
   *
   * // Success Response
   * {
   *   "success": true
   * }
   * ```
   */
  .post(
    "/confirm-reset",
    async ({ body, set }) => {
      try {
        await resetPassword(body.email, body.otp, body.password);
      } catch (err) {
        set.status = 400;
        throw new Error(
          err instanceof AuthError ? err.message : "Invalid or expired reset code",
        );
      }
      return { success: true };
    },
    {
      body: t.Object({
        email: t.String({ format: "email" }),
        otp: t.String({ minLength: 4, maxLength: 12 }),
        password: t.String({ minLength: 8 }),
      }),
    },
  )

  /**
   * Authenticated routes middleware
   *
   * All routes after this point require a valid JWT token in the Authorization header.
   * The authenticate middleware validates the token and adds user context.
   */
  .use(authenticate)

  /**
   * Change password
   *
   * Checks the current password, sets the new one, then ends every other
   * session and every x-money-confirm pass. Members and admins can use it.
   *
   * Send this device's `refresh_token` to keep it signed in. Without it, or
   * with someone else's, every session ends. An access token already given
   * out keeps working until it expires, at most 15 minutes later.
   *
   * @route POST /auth/change-password
   * @group Authentication
   * @security Bearer
   * @param {Object} body - Request body
   * @param {string} body.current_password - Current password
   * @param {string} body.new_password - New password (min 8 characters)
   * @param {string} [body.refresh_token] - The session to keep
   * @returns {Object} 200 - Success response
   * @returns {boolean} 200.success - Always true
   * @returns {string} 200.message - Success message
   * @returns {Error} 400 - `password_not_accepted`
   * @returns {Error} 401 - `not_signed_in`
   * @returns {Error} 403 - `wrong_password` or `account_closed`
   * @returns {Error} 422 - `same_password` or `invalid_input`
   * @returns {Error} 429 - `too_many_attempts`
   * @returns {Error} 500 - `sessions_not_ended` (the password did change) or `server_error`
   * @returns {Error} 502 - `auth_unavailable`
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/change-password
   * Authorization: Bearer <token>
   * {
   *   "current_password": "oldpassword123",
   *   "new_password": "newpassword123",
   *   "refresh_token": "xxx"
   * }
   *
   * // Success Response
   * {
   *   "success": true,
   *   "message": "Password changed successfully"
   * }
   * ```
   */
  .post(
    "/change-password",
    async ({ body, set, user, isAdmin }) => {
      try {
        await changePassword(user!.email, body.current_password, body.new_password);
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
        set.status = err.status;
        return { error: err.message, reason: err.code };
      }

      try {
        await sql.begin(async (tx) => {
          const ended = await signOutAllSessions(user!.id, body.refresh_token, tx);
          await tx`DELETE FROM money_confirmations WHERE user_id = ${user!.id}`;
          await writeAuditLog(
            {
              actor_id: user!.id,
              action: "change_password",
              entity: isAdmin ? "admin_profiles" : "profiles",
              entity_id: user!.id,
              metadata: { sessions_ended: ended.length },
            },
            tx,
          );
        });
      } catch (err) {
        console.error(`[ChangePassword] Changed for ${user!.id}, sessions not ended:`, err);
        set.status = 500;
        return {
          error:
            "Your password was changed, but your other devices could not be signed out. Sign out to end every session.",
          reason: "sessions_not_ended",
        };
      }

      // Notifications belong to a member profile, which most admins do not have.
      try {
        const [profile] = await sql`SELECT 1 FROM profiles WHERE id = ${user!.id}`;
        if (profile) {
          await NotificationService.getInstance().notify({
            userIds: [user!.id],
            type: "security",
            title: "Your password was changed",
            body: "If you did not do this, call the office now.",
            data: { event: "password_changed", member_id: user!.id },
          });
        }
      } catch (err) {
        console.error(`[ChangePassword] Could not notify ${user!.id}:`, err);
      }
      return { success: true, message: "Password changed successfully" };
    },
    {
      body: t.Object({
        current_password: t.String({ minLength: 1 }),
        new_password: t.String({ minLength: 8 }),
        refresh_token: t.Optional(t.String()),
      }),
    },
  )

  /**
   * Enter the password again before an action that moves money or power.
   * Send the returned token in the x-money-confirm header for five minutes.
   *
   * @route POST /auth/confirm-password
   * @group Authentication
   * @security Bearer
   * @returns {string} 200.confirm_token
   * @returns {Error} 403 - Wrong password
   */
  .post(
    "/confirm-password",
    async ({ body, user, set }) => {
      try {
        return await issueConfirmation({
          id: user!.id,
          email: user!.email,
          password: body.password,
        });
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
        set.status = err.status;
        return { error: err.message, reason: err.code ?? "wrong_password" };
      }
    },
    { body: t.Object({ password: t.String({ minLength: 1 }) }) },
  )

  /**
   * Store Expo Push Token
   *
   * Stores the Expo Push Notification token for push notifications.
   * Should be called after login or when the token changes.
   * Both admin and member users can receive push notifications.
   *
   * @route POST /auth/expo-token
   * @group Authentication
   * @security Bearer
   * @param {Object} body - Request body
   * @param {string} body.expo_push_token - Expo Push Token
   * @returns {Object} 200 - Success response
   * @returns {boolean} 200.success - Always true
   * @returns {Error} 401 - Unauthorized (invalid or missing token)
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/expo-token
   * Authorization: Bearer <token>
   * {
   *   "expo_push_token": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]"
   * }
   *
   * // Success Response
   * {
   *   "success": true
   * }
   * ```
   */
  .post(
    "/expo-token",
    async ({ userId, body }) => {
      await sql`UPDATE profiles SET expo_push_token = ${body.expo_push_token} WHERE id = ${userId!}`;
      // Push delivery reads from notification_devices — mirror the token
      // there so app builds still using this legacy endpoint keep working.
      // New builds should use POST /notifications/devices instead.
      await sql`
        INSERT INTO notification_devices (member_id, token, updated_at)
        VALUES (${userId!}, ${body.expo_push_token}, now())
        ON CONFLICT (token) DO UPDATE
          SET member_id = EXCLUDED.member_id, updated_at = EXCLUDED.updated_at
      `;
      return { success: true };
    },
    { body: t.Object({ expo_push_token: t.String() }) },
  );
