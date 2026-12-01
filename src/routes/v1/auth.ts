import Elysia, { t } from "elysia";
import { waitUntil } from "@vercel/functions";
import {
  AuthError,
  changePassword,
  createUser,
  deleteUser,
  provisionAccount,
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
import { NotificationService } from "@/services/notificationService";
import {
  assertRegistrationOpen,
  RegistrationClosedError,
} from "@/services/registrationWindow";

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

      if (!session.user.email_verified && process.env.REQUIRE_EMAIL_VERIFICATION === "true") {
        set.status = 403;
        throw new Error(
          "Please verify your email before logging in. Check your inbox for the verification link.",
        );
      }

      const [adminRow] = await sql`SELECT id FROM admin_profiles WHERE id = ${session.user.id}`;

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
   * Register new account
   *
   * @deprecated Superseded by `POST /v1/registration/apply`, which collects the
   * full MEM membership form and requires the registration and social fees to
   * be paid and verified before an account exists. This route is kept only for
   * app builds already in the field, and creates a member with
   * `registration_fee_paid = false` so admins can see who still owes.
   *
   * It is now gated on the same registration window as the new route: an
   * always-open back door would defeat the point of a time-boxed intake.
   *
   * Creates a new user account with email, password, and complete profile information.
   * All profile fields are collected in a single registration call.
   * Sends verification email if email confirmation is enabled.
   *
   * @route POST /auth/register
   * @group Authentication
   * @param {Object} body - Request body
   * @param {string} body.email - User's email address
   * @param {string} body.password - User's password (min 8 characters)
   * @param {string} body.full_name - User's full name (min 2 characters)
   * @param {string} body.phone - User's phone number
   * @param {string} body.address - User's physical address
   * @param {string} body.bank_name - Name of the user's bank
   * @param {string} body.bank_account - User's bank account number
   * @param {string} body.bank_code - Bank identification code
   * @param {string} [body.avatar_url] - Optional URL to user's profile photo
   * @param {string} [body.next_of_kin] - Optional next of kin contact information
   * @returns {Object} 200 - Success response
   * @returns {string} 200.message - Success message
   * @returns {string} 200.user_id - Created user UUID
   * @returns {string} 200.email - User email
   * @returns {Error} 400 - Validation error or email already exists
   * @returns {Error} 403 - Registration is not currently open (body carries `reason`)
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/register
   * {
   *   "email": "newuser@example.com",
   *   "password": "password123",
   *   "full_name": "John Doe",
   *   "phone": "+1234567890",
   *   "address": "123 Main Street, City",
   *   "bank_name": "First National Bank",
   *   "bank_account": "1234567890",
   *   "bank_code": "FNB001",
   *   "avatar_url": "https://example.com/avatars/user.jpg",
   *   "next_of_kin": "Jane Doe - +0987654321"
   * }
   *
   * // Success Response
   * {
   *   "message": "Registration successful. Your application is pending admin approval.",
   *   "user_id": "uuid",
   *   "email": "newuser@example.com"
   * }
   * ```
   */
  .post(
    "/register",
    async ({ body, set }) => {
      try {
        await assertRegistrationOpen();
      } catch (err) {
        if (err instanceof RegistrationClosedError) {
          set.status = 403;
          return { error: err.message, reason: err.reason };
        }
        throw err;
      }

      let user;
      try {
        user = await createUser({
          email: body.email,
          password: body.password,
          name: body.full_name,
        });
      } catch (err) {
        set.status = 400;
        throw new Error(err instanceof AuthError ? err.message : "Could not create the account");
      }

      try {
        await provisionAccount(sql, user, "member", {
          full_name: body.full_name,
          phone: body.phone,
          address: body.address,
          bank_name: body.bank_name,
          bank_account: body.bank_account,
          bank_code: body.bank_code,
          avatar_url: body.avatar_url,
          next_of_kin: body.next_of_kin,
        });
      } catch (err) {
        // No profile means no usable account: remove the login so the
        // applicant can try again with the same email.
        console.error(`[Register] Could not create the profile for ${user.id}:`, err);
        await deleteUser(user.id).catch(() => {});
        set.status = 500;
        throw new Error("Could not create the account");
      }

      // Surface the new pending application on the admin dashboard;
      // never let a notification failure fail registration
      // Not awaited, so the response isn't held up. On Vercel, waitUntil keeps
      // the instance alive until it settles. Elsewhere it is a no-op.
      waitUntil(
        NotificationService.getInstance()
          .notify({
            userIds: [],
            type: "security",
            title: "New member application",
            body: `${body.full_name} has registered and is awaiting approval.`,
            data: { event: "member_registered", member_id: user.id },
            notifyAdmins: true,
            pushAdmins: true,
          })
          .catch((err) => console.error("Failed to notify admins of registration:", err)),
      );

      return {
        message: "Registration successful. Your application is pending admin approval.",
        user_id: user.id,
        email: user.email,
      };
    },
    {
      body: t.Object({
        email: t.String({ format: "email" }),
        password: t.String({ minLength: 8 }),
        full_name: t.String({ minLength: 2 }),
        phone: t.String(),
        address: t.String(),
        bank_name: t.String(),
        bank_account: t.String(),
        bank_code: t.String(),
        avatar_url: t.Optional(t.String()),
        next_of_kin: t.Optional(t.String()),
      }),
    },
  )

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
      try {
        const session = await refreshSession(body.refresh_token);
        return {
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_in: session.expires_in,
        };
      } catch (err) {
        set.status = 401;
        throw new Error(err instanceof AuthError ? err.message : "Invalid or expired refresh token");
      }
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
        throw new Error(err instanceof AuthError ? err.message : "Invalid or expired reset code");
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
   * Changes the user's password. Requires the current password for verification.
   * Both admin and member users can use this endpoint.
   *
   * @route POST /auth/change-password
   * @group Authentication
   * @security Bearer
   * @param {Object} body - Request body
   * @param {string} body.current_password - Current password
   * @param {string} body.new_password - New password (min 8 characters)
   * @returns {Object} 200 - Success response
   * @returns {boolean} 200.success - Always true
   * @returns {string} 200.message - Success message
   * @returns {Error} 401 - Current password is incorrect
   * @returns {Error} 400 - New password doesn't meet requirements
   *
   * @example
   * ```typescript
   * // Request
   * POST /auth/change-password
   * Authorization: Bearer <token>
   * {
   *   "current_password": "oldpassword123",
   *   "new_password": "newpassword123"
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
    async ({ body, set, user }) => {
      try {
        await changePassword(user!.email, body.current_password, body.new_password);
      } catch (err) {
        set.status = err instanceof AuthError ? err.status : 400;
        throw new Error(err instanceof AuthError ? err.message : "Could not change password");
      }
      return { success: true, message: "Password changed successfully" };
    },
    {
      body: t.Object({
        current_password: t.String({ minLength: 8 }),
        new_password: t.String({ minLength: 8 }),
      }),
    },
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
