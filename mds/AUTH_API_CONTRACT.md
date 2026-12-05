# DOMICOP Auth API Contract (Mobile & Admin Clients)

The contract clients build against for the `/auth` route after the
**email/password-only migration** (July 2026). Shapes are taken from the route
handlers in `src/routes/v1/auth.ts`, not aspirational.

Authentication is now **email + password only**. Google Sign-In and email
verification have been removed — see §2 for the full list of breaking changes
and what clients must do about them.

---

## 1. Conventions

| Aspect | Value |
| --- | --- |
| Base URL | `https://<api-host>/v1` (legacy unversioned `/auth/*` paths also resolve) |
| Auth | `Authorization: Bearer <supabase_access_token>` where marked below |
| Content type | `application/json` |
| Timestamps | ISO-8601 UTC strings |
| IDs | UUID strings |
| Token lifetime | `expires_in` is in **seconds** (3600 = 1 hour) |

### Rate limiting

The entire `/auth` group is limited to **10 requests per minute per IP**.
Exceeding it returns:

```json
// 429
{ "error": "Too many auth attempts. Wait 1 minute." }
```

Clients must back off on 429 — do not auto-retry login/register in a loop.

### Error envelope

All errors return `{ "error": string }` with an appropriate status.
Validation failures additionally include `details`:

```json
// 422 Unprocessable Entity
{ "error": "Validation failed", "details": "<which field and why>" }
```

| Status | Meaning |
| --- | --- |
| 400 | Request rejected by Supabase Auth (e.g. email already registered, weak password) |
| 401 | Invalid credentials, or missing/invalid/expired token on authenticated routes |
| 404 | Route not found — **this is what the removed Google/verification endpoints now return** |
| 422 | Body failed schema validation |
| 429 | Auth rate limit exceeded |
| 500 | Unhandled server error |

### User object

Returned by `POST /auth/login`:

```ts
type AuthUser = {
  id: string;              // UUID
  email: string;
  role: "admin" | "member"; // admin iff the user has an admin_profiles row
  email_verified: boolean;  // informational only — never blocks login
};
```

---

## 2. Breaking changes in this revision

Clients built against the previous contract **must** remove the following
integrations. All removed endpoints now return
`404 { "error": "Route not found" }`.

| Change | Was | Now |
| --- | --- | --- |
| `POST /auth/oauth/google` | Google ID-token login | **Removed** — login is `POST /auth/login` only |
| `POST /auth/link/google` | Link Google identity to account | **Removed** |
| `POST /auth/resend-verification` | Resend confirmation email | **Removed** — no verification emails exist |
| Email verification | Sign-up sent a confirmation email; login could return 403 "verify your email" | **Off** — accounts are auto-confirmed; login never returns the verification 403 |
| Register success `message` | `"Registration successful. Please check your email to verify your account."` | `"Registration successful. Your application is pending admin approval."` |

### Required client migration

1. **Remove the Google Sign-In button and SDK** (e.g.
   `@react-native-google-signin/google-signin`) and any calls to
   `/auth/oauth/google` and `/auth/link/google`.
2. **Remove all "verify your email" UI**: verification-pending screens, the
   "Resend Email" action, and the login error branch matching
   `verify your email` — that error can no longer occur.
3. **After registration, route users to the pending-approval flow**, not an
   email-verification flow. Account activation is by admin approval
   (`profiles.status: "pending" → "active"`), not email confirmation.
4. **Do not key any logic off `email_verified`** in the login response. It is
   informational; with auto-confirm on it is `true` for new accounts, but
   pre-migration accounts may vary.
5. **Users who only ever signed in with Google have no password.** They must
   use `POST /auth/reset-password` to set one before they can log in again.
   Consider a "Can't log in? Reset your password" affordance on the login
   screen during the transition.

---

## 3. `POST /auth/login` — email/password login

Public. The only way to obtain a session.

```json
// request
{ "email": "user@example.com", "password": "password123" }
```

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `email` | string | yes | valid email |
| `password` | string | yes | min 8 chars |

```json
// 200
{
  "access_token": "eyJhbGciOiJIUzI1NiIs...",
  "refresh_token": "xxx",
  "expires_in": 3600,
  "user": {
    "id": "uuid",
    "email": "user@example.com",
    "role": "member",
    "email_verified": true
  }
}
```

### Failure statuses

| Status | Body | Meaning |
| --- | --- | --- |
| 401 | `{ "error": "Invalid login credentials" }` | wrong email/password (message comes from Supabase) |
| 422 | `{ "error": "Validation failed", "details": "…" }` | malformed email or password < 8 chars |

Login does **not** check approval status — a `pending` member can log in but
other endpoints gate on `profiles.status`. Route pending users to the
pending-approval screen after login.

---

## 4. `POST /auth/register` — create account

Public. Creates the auth user and all profile fields in one call. The profile
row is auto-created by a database trigger; admins are notified of the new
pending application. **No email is sent.**

```json
// request
{
  "email": "newuser@example.com",
  "password": "password123",
  "full_name": "John Doe",
  "phone": "+2348012345678",
  "address": "123 Main Street, City",
  "bank_name": "First National Bank",
  "bank_account": "1234567890",
  "bank_code": "058",
  "avatar_url": "https://example.com/avatars/user.jpg",
  "next_of_kin": "Jane Doe - +2348098765432"
}
```

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `email` | string | yes | valid email |
| `password` | string | yes | min 8 chars |
| `full_name` | string | yes | min 2 chars |
| `phone` | string | yes | — |
| `address` | string | yes | — |
| `bank_name` | string | yes | — |
| `bank_account` | string | yes | — |
| `bank_code` | string | yes | — |
| `avatar_url` | string | no | — |
| `next_of_kin` | string | no | — |

```json
// 200
{
  "message": "Registration successful. Your application is pending admin approval.",
  "user_id": "uuid",
  "email": "newuser@example.com"
}
```

### Post-registration flow

Registration does **not** return a session. The intended flow:

1. Register → show the pending-approval message.
2. The user may log in immediately (`POST /auth/login`) — no email
   verification step exists.
3. Full access begins once an admin approves the application
   (`profiles.status` becomes `active`).

### Failure statuses

| Status | Body | Meaning |
| --- | --- | --- |
| 400 | `{ "error": "…" }` | Supabase rejection — e.g. `"User already registered"` |
| 422 | `{ "error": "Validation failed", "details": "…" }` | missing/invalid fields |

---

## 5. `POST /auth/refresh` — refresh session

Public. Exchange a refresh token for new tokens. Refresh-token rotation is
enabled: the old refresh token is invalidated — **always store the new pair**.

```json
// request
{ "refresh_token": "xxx" }
```

```json
// 200
{
  "access_token": "eyJhbGciOiJIUzI1NiIs...",
  "refresh_token": "yyy",
  "expires_in": 3600
}
```

| Status | Body | Meaning |
| --- | --- | --- |
| 401 | `{ "error": "…" }` | refresh token invalid, expired, or already rotated → force re-login |

---

## 6. `POST /auth/logout` — end session

**Requires Bearer token.** Invalidates the session server-side. Clients must
also clear stored tokens regardless of the response.

```json
// 200
{ "success": true }
```

---

## 7. `POST /auth/reset-password` — request password reset

Public. Sends a password-reset email. Always returns 200 to prevent email
enumeration.

```json
// request
{ "email": "user@example.com" }
```

```json
// 200 — same body whether or not the email exists
{ "message": "If that email is registered, a reset link has been sent." }
```

This is the **only** email the auth flow ever sends, and the recovery path for
former Google-only users (§2.5).

---

## 8. `POST /auth/confirm-reset` — set new password

Public path, but requires the **recovery token from the reset email** as the
Bearer token.

```
POST /v1/auth/confirm-reset
Authorization: Bearer <recovery-token-from-email-link>
```

```json
// request
{ "password": "newpassword123" }
```

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `password` | string | yes | min 8 chars |

```json
// 200
{ "success": true }
```

| Status | Body | Meaning |
| --- | --- | --- |
| 400 | `{ "error": "…" }` | recovery token invalid/expired, or password rejected |

---

## 9. `POST /auth/change-password` — change password

**Requires Bearer token.** Verifies the current password before updating. Send
the current device's refresh token to keep that session; every other session
ends. If `refresh_token` is missing or belongs to another user, every session
ends, including this device. Access tokens already issued may still work until
they expire (at most 15 minutes). This applies to admins too.

```json
// request
{
  "current_password": "oldpassword123",
  "new_password": "newpassword123",
  "refresh_token": "current-device-refresh-token"
}
```

| Field | Type | Required | Constraint |
| --- | --- | --- | --- |
| `current_password` | string | yes | min 1 char |
| `new_password` | string | yes | min 8 chars |
| `refresh_token` | string | no | this user's session to keep |

```json
// 200
{ "success": true, "message": "Password changed successfully" }
```

| Status | Body | Meaning |
| --- | --- | --- |
| 403 | `{ "error": "Your current password is not correct.", "reason": "wrong_password" }` | current password is wrong; this is not an expired-login response |
| 422 | `{ "error": "The new password must be different from the current one.", "reason": "same_password" }` | new password matches current password |
| 400 | `{ "error": "…", "reason": "password_not_accepted" }` | auth service rejected the new password |
| 502 | `{ "error": "…", "reason": "auth_unavailable" }` | auth service could not confirm the password change |
| 500 | `{ "error": "…", "reason": "sessions_not_ended" }` | password changed, but the server could not end sessions |

All change-password errors include both `error` and `reason`. A short wrong
current password is checked and receives the same 403 `wrong_password` reply.
The route audits `change_password`, clears outstanding money-confirm passes,
and attempts a `security` notification for members. Notification failure does
not fail the password change. Admin clients currently send only the two
password fields, so their request ends every admin session; the app should ask
the admin to sign in again. The admin client's `authedRequest` will see a 403
for a wrong password, rather than its prior 401 expired-login signal.

Note: verifying the current password counts as a login attempt against the
10/min auth rate limit.

---

## 10. `POST /auth/expo-token` — store push token (legacy)

**Requires Bearer token.** Stores the Expo push token. This endpoint is
**legacy** — new builds should use `POST /notifications/devices` instead (see
`NOTIFICATION_SYSTEM.md`).

```json
// request
{ "expo_push_token": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]" }
```

```json
// 200
{ "success": true }
```

---

## 11. Member account closure

Members can ask to close an account with a valid `x-money-confirm` token. An
accepted request does not suspend the account; an admin must close it after
settlement. The account retains its profile and all money records. A request
may include a reason up to 500 characters:

```http
POST /v1/members/me/closure-request
Authorization: Bearer <access-token>
x-money-confirm: <confirm-token>
Content-Type: application/json
```

```json
{ "reason": "I am moving away" }
```

```json
// 201
{ "request": { "id": "uuid", "status": "pending" }, "blockers": [] }
```

The complete request object contains its id, member, reason, status and
timestamps. Blockers explain outstanding loans, balances, payouts, requests,
payments or guarantor obligations. If ledger balances are not authoritative,
`balance_unconfirmed` blocks closing. A second pending request returns
`409 { "error": "You have already asked to close your account.", "reason": "already_requested" }`.
Admins receive `403` with reason `members_only`.

`GET /v1/members/me/closure-request` returns `{ "request": null, "blockers": [...] }`
when there is no request. `DELETE` cancels a pending request. Admins list
requests at `GET /v1/members/closure-requests`; close with
`POST /v1/members/closure-requests/:id/close` and `x-money-confirm`, or reject
with `POST /v1/members/closure-requests/:id/reject` and `{ "note": "…" }`.
Closing returns 409 `blocked` with a `blockers` array until every blocker is
settled. Once closed, login and refresh return 403 `account_closed` only after
valid credentials, and signed-in API and WebSocket access is refused.

---

## 12. Quick reference

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/auth/login` | public | Email/password login → tokens + user |
| POST | `/auth/register` | public | Create account (no session, no email) |
| POST | `/auth/refresh` | public | Rotate tokens |
| POST | `/auth/logout` | Bearer | Invalidate session |
| POST | `/auth/reset-password` | public | Send reset email (always 200) |
| POST | `/auth/confirm-reset` | recovery token | Set new password |
| POST | `/auth/change-password` | Bearer | Change password (verifies current) |
| POST | `/auth/expo-token` | Bearer | Store push token (legacy) |
| POST | `/members/me/closure-request` | Member + confirmation | Ask to close account |
| GET | `/members/me/closure-request` | Member | Get latest request and blockers |
| DELETE | `/members/me/closure-request` | Member | Cancel pending request |
| GET | `/members/closure-requests` | Admin | List requests and blockers |
| POST | `/members/closure-requests/:id/close` | Admin + confirmation | Close an account |
| POST | `/members/closure-requests/:id/reject` | Admin | Reject with a note |

Removed (now 404): `POST /auth/oauth/google`, `POST /auth/link/google`,
`POST /auth/resend-verification`.

---

## 13. Notes for implementers

- **One login path.** There is no OAuth of any kind. If the app still shows a
  Google button, it is calling a dead endpoint.
- **No verification emails.** The only email the system sends from auth is the
  password-reset email. Do not build UI that waits for a confirmation email.
- **Registration ≠ access.** New accounts are `pending` until admin approval.
  Design the post-register and post-login flows around `profiles.status`, not
  `email_verified`.
- **Rotation means single-use refresh tokens.** After `/auth/refresh`, the old
  refresh token is dead (with a 10s reuse grace window). Persist the new pair
  atomically; a stale stored token forces re-login.
- **Rate limit is per IP across all `/auth` endpoints combined** — login,
  register, refresh, and change-password share the 10/min budget.
- **Former Google-only accounts** keep their user ID, profile, and data. They
  regain access via the reset-password flow; nothing needs re-registering.
