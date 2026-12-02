# DOMICOOP API Server

> **Elysia on Bun — Backend API Server for DOMICOOP (Dominion Co-operative Society) Platform**

[![Bun](https://img.shields.io/badge/Bun-1.3+-black?style=flat&logo=bun)](https://bun.sh)
[![Elysia](https://img.shields.io/badge/Elysia-1.4+-black?style=flat)](https://elysiajs.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue?style=flat&logo=typescript)](https://typescriptlang.org)
[![Neon](https://img.shields.io/badge/Neon-Postgres%2017-00E599?style=flat)](https://neon.com)

A high-performance backend API server built with [Elysia](https://elysiajs.com) on [Bun](https://bun.sh) for the DOMICOOP (Dominion Cooperative society platform). This server serves as the single point of communication between all clients (Expo mobile app and Next.js admin portal) and all data services (Neon and Paystack).

## Table of Contents

- [Features](#features)
- [Tech Stack](#tech-stack)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Environment Variables](#environment-variables)
- [Database Setup](#database-setup)
- [Email Configuration](#email-configuration)
- [Running the Server](#running-the-server)
- [API Documentation](#api-documentation)
- [Project Structure](#project-structure)
- [Deployment](#deployment)
- [Security](#security)
- [Contributing](#contributing)

## Features

### Core Functionality
- **Authentication & Authorization**: JWT-based auth with Neon Auth (managed Better Auth), role-based access control
- **Member Management**: Registration, profile management, KYC, onboarding workflow
- **Financial Operations**:
  - Monthly contributions tracking
  - Savings account management
  - Loan applications and repayment scheduling
  - Dividend distribution via Paystack Transfer
- **Payment Processing**: Paystack integration for secure payments
- **Communication**: Expo push notifications, in-app messaging, announcements
- **Admin Dashboard**: Member approval, contribution verification, loan processing, financial reports

### Key Features
- ✅ **Server-only data access**: clients never reach the database; authorization is enforced in Elysia middleware and route handlers
- ✅ **Email authentication**: Secure email/password auth with verification
- ✅ **Paystack webhook HMAC-SHA512 signature verification**
- ✅ **Server-gated onboarding**: Tracks and enforces 3-step onboarding completion
- ✅ **Type-safe**: Full TypeScript with strict mode
- ✅ **Rate limiting**: Per-endpoint rate limiting for auth, payments, and general routes
- ✅ **Audit logging**: Complete audit trail for admin actions
- ✅ **Expo Push Notifications**: Real-time notifications to mobile devices
- ✅ **Account status enforcement**: Pending users blocked from financial operations

## Tech Stack

| Category | Technology |
|----------|------------|
| **Runtime** | [Bun](https://bun.sh) |
| **Framework** | [Elysia](https://elysiajs.com) |
| **Language** | [TypeScript](https://typescriptlang.org) |
| **Database** | [Neon](https://neon.com) (Postgres 17), via [postgres.js](https://github.com/porsager/postgres) |
| **Auth** | Neon Auth (managed Better Auth) |
| **File storage** | Neon Object Storage (S3-compatible, via Bun's `S3Client`) |
| **Payments** | [Paystack](https://paystack.com) |
| **Push Notifications** | Expo Push Notifications |
| **API Docs** | Swagger/OpenAPI (via @elysiajs/swagger) |

## Prerequisites

- [Bun](https://bun.sh) v1.3.10 or higher
- A [Neon](https://neon.com) project with Auth and Object Storage (see `neon.ts`), and the [Neon CLI](https://neon.com/docs/cli/install)
- [Paystack](https://paystack.com) business account
- [Expo](https://expo.dev) account (for push notifications)

## Installation

1. **Clone the repository**:
```bash
git clone https://github.com/YOUR_USERNAME/domicop-server.git
cd domicop-server
```

2. **Install dependencies**:
```bash
bun install
```

3. **Set up environment variables**:
```bash
cp .env.example .env
# Edit .env with your Paystack, Expo and app settings

neon link                                    # pick the project and the dev branch
neon env pull --file .env.dev                # database, auth and storage settings
```

## Environment Variables

Settings are split across two files. `bun run dev` loads both, `.env.dev`
last, so it wins:

- **`.env`**: Paystack, Expo and app settings (see `.env.example`).
- **`.env.dev`**: the Neon branch's database, auth and storage settings,
  written by `neon env pull --file .env.dev`. Pull it again after switching
  branches. Never commit either file.

```env
# Neon: database (from `neon env pull`)
DATABASE_URL=postgresql://...-pooler.../domicoop?sslmode=require     # pooled, for queries
DATABASE_URL_UNPOOLED=postgresql://.../domicoop?sslmode=require      # direct, for LISTEN and migrations

# Neon Auth (from `neon env pull`)
NEON_AUTH_BASE_URL=https://ep-....neonauth.../domicoop/auth
NEON_AUTH_JWKS_URL=https://ep-....neonauth.../domicoop/auth/.well-known/jwks.json
NEON_AUTH_ORIGIN=http://localhost:3000   # must be a trusted domain of the branch (see Email and auth)

# Neon Object Storage (from `neon env pull`; bucket: member-documents)
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_ENDPOINT_URL_S3=https://...
AWS_REGION=eu-central-1

# Paystack
PAYSTACK_SECRET_KEY=sk_test_xxxx
PAYSTACK_PUBLIC_KEY=pk_test_xxxx
PAYSTACK_WEBHOOK_SECRET=your-webhook-secret

# Expo Push Notifications
EXPO_ACCESS_TOKEN=your-expo-access-token

# App
PORT=3000
NODE_ENV=development
API_BASE_URL=https://api.domicop.com
CLIENT_MOBILE_ORIGIN=exp://
CLIENT_ADMIN_ORIGIN=https://admin.domicop.com
CRON_SECRET=random-string-of-16-or-more-characters
```

Optional: `DATABASE_POOL_MAX` (default 5), `DATABASE_PREPARE=false` (only
for a pooler without prepared-statement support), `WS_RELAY` (`postgres` or
`local`, see Deployment), `REQUIRE_EMAIL_VERIFICATION`.

### Getting the Credentials

- **Neon**: `neon env pull` writes everything above for the linked branch.
  Storage keys are scoped to a branch and its children.
- **Paystack**: Get from Settings → API Keys & Webhooks in your Paystack dashboard
- **Expo**: 
  1. Go to https://expo.dev/accounts/[username]/settings/access-tokens
  2. Click "Create Token"
  3. Copy the generated token

## Database Setup

The schema lives in `db/migrations/`, applied in name order and recorded in
`public.schema_migrations`:

- `0001_baseline.sql`: the schema as it was on Supabase (tables, indexes,
  constraints, triggers, functions), minus Supabase-only parts: RLS
  policies, `auth.*` references and the signup trigger. `provision_account()`
  replaces that trigger; the server calls it after creating a login.
- `0002_shared_rate_limits.sql`: rate-limit counters shared by all instances.
- `0003_audit_actor_fk.sql`: lets the audit log record admin actions.
- `0004_protect_money_records.sql`: saves payments of ₦1,000,000 or more, and
  refuses to delete a member who has money records.

```bash
bun run db:status     # what is applied
bun run db:migrate    # apply pending migrations (uses DATABASE_URL_UNPOOLED)
```

Add a change as the next numbered file (`0005_...sql`). Test it on a branch
first: `neon branches create --name my-change --parent dev`, pull that
branch's env, migrate, test, then apply to `dev` and `main`.

The server connects as the database owner, so RLS is not involved:
authorization is enforced in route handlers, and clients never reach the
database.

### Branches

| Neon branch | Git branch | Use |
|-------------|-----------|-----|
| `main` | `main` | Production data |
| `dev` | `dev` | Testing. A copy of `main` taken at migration time, files included |

Reset `dev` to a fresh copy of production with `neon branches reset dev --parent`.
`dev` holds real member emails and Expo push tokens: anything that emails or
pushes to real members (announcements, broadcasts, password resets) reaches
them from `dev` too.

### Moving data from Supabase

`scripts/neon/migrate-from-supabase.sh` copies the schema and data from a
Supabase database into an empty Neon branch, and imports Supabase Auth users
into Neon Auth with the same ids. `scripts/neon/copy-storage.ts` copies the
`member-documents` bucket. Both are safe to re-run against a fresh branch.
Password hashes can't be carried over: imported users set a password with
the reset flow below.

## Email and auth

Neon Auth sends the emails. Passwords are reset with an emailed one-time
code, not a link:

1. `POST /v1/auth/reset-password` `{ email }` emails a code.
2. `POST /v1/auth/confirm-reset` `{ email, otp, password }` sets the new password.

Before production:

- **Trusted domain.** Neon Auth only accepts requests from trusted origins.
  Add the server's public origin (`neon neon-auth domain add https://api.domicop.com`)
  and set `NEON_AUTH_ORIGIN` to it. Localhost is trusted by default.
- **Custom SMTP.** Configure your own email provider for the production
  branch in the Neon Console (Auth → Email), so codes come from your domain.
- **Email verification.** Set `REQUIRE_EMAIL_VERIFICATION=true` to refuse
  sign-in until the address is confirmed.

Access tokens are Neon Auth JWTs that expire after 15 minutes and are
verified locally against the branch's JWKS. The refresh token is the Neon
Auth session, valid for 7 days without use. Logout ends every session the
user has, but an access token already issued keeps working until it expires.

## Running the Server

### Development Mode (with hot reload)
```bash
bun run dev          # .env + .env.dev (the Neon dev branch)
```

Bootstrap the first admin on a branch with
`bun run create-admin <email> <password> "<full name>" [phone]`.

### Production Mode
```bash
bun run start
```

The server will start on `http://localhost:3000` (or the port specified in your `.env`).

### Verify Installation
```bash
curl http://localhost:3000/health
```

Expected response:
```json
{
  "status": "ok",
  "timestamp": "2026-04-11T12:00:00.000Z",
  "env": "development"
}
```

## API Documentation

Once the server is running, visit:
- **Swagger UI**: `http://localhost:3000/swagger`
- **OpenAPI JSON**: `http://localhost:3000/swagger/json`

### API Endpoints Overview

#### Authentication (`/auth`)
- `POST /auth/register` - Create new account with email/password
- `POST /auth/login` - Member login with email/password
- `POST /auth/refresh` - Refresh access token
- `POST /auth/logout` - Logout
- `POST /auth/reset-password` - Email a password-reset code
- `POST /auth/confirm-reset` - Set a new password with the emailed code (`{ email, otp, password }`)
- `POST /auth/change-password` - Change password (authenticated, requires current password)
- `POST /auth/expo-token` - Store Expo push notification token

#### Members (`/members`)
- `POST /members/register` - Register new member
- `GET /members/me` - Get current member profile
- `PATCH /members/me` - Update profile
- `GET /members/me/security` - Get security info
- `PATCH /members/me/preferences` - Update preferences

#### Admins (`/admins`)
Admin accounts live in the dedicated `admin_profiles` table, separate from member `profiles`. **A row in `admin_profiles` is what grants admin authorization** (the old `profiles.role = 'admin'` flag no longer does). All `/admins` routes require an existing admin.
- `GET /admins` - List all admins
- `POST /admins` - Create an admin `{ email, password, full_name, phone? }`
- `DELETE /admins/:id` - Revoke an admin (deletes the auth user; cannot revoke yourself)

Bootstrap the **first** admin (the API requires an existing admin, so this can't be done over HTTP):
```bash
bun run scripts/create-admin.ts <email> <password> "<full name>" [phone]
```

#### Dashboard (`/dashboard`)
- `GET /dashboard/summary` - Dashboard summary data

#### Contributions (`/contributions`)
- `GET /contributions/me` - List member contributions with balance summary & transactions
- `POST /contributions` - Add new contribution (non-admin submissions are stored as `pending`)
- `POST /contributions/verify` - Verify a Paystack payment server-side and record the contribution. Body: `{ reference, year, month, member_no?, member_email?, notes? }` — amount and status come from Paystack, never the client. Idempotent per reference (`already_processed: true` on replay).
- `GET /contributions/:id` - Get contribution details

#### Payments (`/payments`)
- `POST /payments/initiate` - Initiate payment
- `GET /payments/:ref/status` - Check payment status
- `GET /payments/me` - Get payment history

#### Loans (`/loans`)
- `GET /loans/me` - List member loans
- `POST /loans/apply` - Apply for loan
- `GET /loans/:id` - Get loan details
- `POST /loans/:id/repayment` - Apply a Paystack payment to the loan. Body: `{ reference }` only — the server verifies the transaction with Paystack and uses the verified amount. Replay-safe (unique `paystack_ref`).

#### Messages (`/messages`)
- `GET /messages/me` - Get support tickets
- `POST /messages` - Create support ticket
- `POST /messages/:id/reply` - Reply to ticket

#### Notifications (`/notifications`)
- `GET /notifications/me` - Get notifications
- `PATCH /notifications/me/read` - Mark as read

#### Announcements (`/announcements`)
- `GET /announcements` - Get published announcements

#### Webhook
- `POST /v1/webhooks/paystack` - Paystack webhook handler (HMAC-SHA512 signature required). Handles `charge.success` (confirms pending contributions independently of the app) and `transfer.success/failed/reversed` (loan disbursements). Set `PAYSTACK_WEBHOOK_SECRET` to the Paystack secret key — Paystack signs webhooks with it — and register the URL in the Paystack dashboard.

> **Payment verification is server-side.** Clients never send amounts or payment statuses for paid flows; they send only the Paystack `reference`, and this server verifies it with Paystack using the secret key. The Paystack secret key must never ship in a client bundle.

## Project Structure

```
domicop-server/
├── src/
│   ├── server.ts                # Entry point: Bun.serve() (local, Railway, Vercel)
│   ├── httpApp.ts               # Elysia app (no listener)
│   ├── realtime/
│   │   ├── notificationSocket.ts  # /v1/ws/notifications upgrade + handlers
│   │   └── socketHub.ts           # Socket registry + cross-instance relay (Postgres LISTEN/NOTIFY)
│   ├── lib/
│   │   ├── db.ts                # postgres.js client (Neon)
│   │   ├── auth.ts              # Neon Auth: sessions, tokens, users
│   │   └── paystack.ts          # Paystack API integration
│   ├── middleware/
│   │   ├── authenticate.ts      # JWT authentication
│   │   ├── requireAdmin.ts      # Admin authorization
│   │   ├── validateWebhook.ts   # Paystack webhook validation
│   │   └── rateLimiter.ts       # Rate limiting
│   ├── routes/
│   │   ├── auth.ts              # Authentication routes
│   │   ├── members.ts           # Member management
│   │   ├── onboarding.ts        # Onboarding flow
│   │   ├── dashboard.ts         # Dashboard data
│   │   ├── savings.ts           # Savings operations
│   │   ├── contributions.ts     # Contributions management
│   │   ├── payments.ts          # Payment processing
│   │   ├── loans.ts             # Loan management
│   │   ├── dividends.ts         # Dividend distribution
│   │   ├── messages.ts          # Support tickets
│   │   ├── notifications.ts     # Push notifications
│   │   ├── announcements.ts     # Announcements
│   │   └── reports.ts           # Financial reports
│   ├── types/
│   │   ├── database.ts          # Database types
│   │   └── index.ts             # Shared types
│   └── utils/
│       ├── audit.ts             # Audit logging
│       └── validators.ts        # Validation helpers
├── db/migrations/               # SQL migrations (bun run db:migrate)
├── scripts/                     # create-admin, db-migrate, Supabase → Neon migration
├── neon.ts                      # Neon config: Auth on, member-documents bucket
├── .env                         # App settings (not committed)
├── .env.dev                     # Neon dev branch settings (neon env pull; not committed)
├── .env.example                 # Environment template
├── package.json                 # Dependencies
├── tsconfig.json                # TypeScript config
├── railway.toml                 # Railway deployment config
└── vercel.json                  # Vercel deployment config (Bun runtime, cron)
```

## Deployment

The same entry point, `src/server.ts`, runs everywhere. The one behaviour
that differs is how the notification WebSocket reaches sockets on other
instances (`WS_RELAY`, below).

### Deploy to Vercel

`vercel.json` selects Vercel's Bun runtime (`"framework": "bun"`,
`"bunVersion": "1.4.x"`), pins functions to `fra1` (Frankfurt, next to the
Neon database in `aws-eu-central-1`) and schedules the daily cleanup cron.

1. **Migrate the target branch**: `bun run db:migrate` with that branch's env.
2. **Create the project** and import the repository. Leave Framework Preset, Build Command and Output Directory at their defaults; `vercel.json` sets them.
3. **Set environment variables** (Settings → Environment Variables), from `neon env pull` for the branch the environment uses (`main` for Production):

   | Variable | Notes |
   |----------|-------|
   | `DATABASE_URL` | Pooled connection string |
   | `DATABASE_URL_UNPOOLED` | Direct connection string; the WebSocket relay LISTENs on it |
   | `NEON_AUTH_BASE_URL`, `NEON_AUTH_JWKS_URL` | Neon Auth endpoint and keys |
   | `NEON_AUTH_ORIGIN` | The deployment's public origin, added as a trusted domain |
   | `NEON_STORAGE_ACCESS_KEY_ID`, `NEON_STORAGE_SECRET_ACCESS_KEY`, `NEON_STORAGE_ENDPOINT_URL_S3`, `NEON_STORAGE_REGION` | The `AWS_*` storage values under these names: Vercel reserves some `AWS_*` names |
   | `PAYSTACK_SECRET_KEY` | |
   | `PAYSTACK_WEBHOOK_SECRET` | Same value as `PAYSTACK_SECRET_KEY` |
   | `EXPO_ACCESS_TOKEN` | Expo push |
   | `CLIENT_ADMIN_ORIGIN` | Admin portal origin, for CORS |
   | `CRON_SECRET` | Random string, at least 16 characters. Vercel sends it to the cron route; without it the route refuses every call |
   | `REQUIRE_EMAIL_VERIFICATION`, `PAYSTACK_BASE_URL` | Optional, same as before |

   `WS_RELAY` needs no value on Vercel: it defaults to `postgres` there.
4. **Deploy**, then point the Paystack webhook and the clients at the new domain.

**WebSocket on Vercel.** `/v1/ws/notifications` keeps the same URL, auth and
frames. Two things differ from a single long-lived server:

- **Connections are spread across function instances.** `notify()` sends every frame with one `pg_notify` on the database. Each instance holding sockets LISTENs on a direct connection and delivers to its own sockets; an instance with no sockets holds no connection.
- **Connections close when the function hits its max duration**: 300s by default, up to 800s on Pro (Settings → Functions → Max Duration). Clients must reconnect with backoff, then refetch `GET /v1/notifications` to catch up. A client that already handles deploys and restarts needs no change.

**Request bodies are capped at 4.5 MB** on Vercel. That covers base64 signatures easily, but not much larger uploads.

**Cron.** `GET /v1/cron/cleanup-notifications` runs daily at 03:00 UTC. It prunes
old notification logs and expired rate-limit counters, and authenticates with
`Authorization: Bearer $CRON_SECRET`. On other hosts, call it from any
scheduler the same way.

### Deploy to Railway

Railway runs one long-lived process (`bun src/server.ts`), so WebSocket frames
are delivered in-process (`WS_RELAY=local`, the default off Vercel). Set
`WS_RELAY=postgres` if you ever run more than one replica. Set `CRON_SECRET`
and call the cron route from a scheduler if you want the cleanup job.

1. **Install Railway CLI**:
```bash
npm install -g @railway/cli
```

2. **Login to Railway**:
```bash
railway login
```

3. **Initialize project**:
```bash
railway init
```

4. **Add environment variables** in Railway dashboard:
   - Go to your project → Variables
   - Add all variables from `.env`

5. **Deploy**:
```bash
railway up
```

6. **Configure custom domain** (optional):
   - Go to Settings → Domains
   - Add `api.domicop.com`

### Configure Paystack Webhook

After deployment, configure the webhook URL in your Paystack dashboard:

**URL**: `https://api.domicop.com/payments/webhook`

## Security

- **Database credentials**: `DATABASE_URL` connects as the database owner. It is server-only; clients never talk to the database or to Neon Auth directly.
- **Webhook Validation**: Always verify Paystack webhook signatures using HMAC-SHA512.
- **Authorization**: Enforced in middleware (`authenticate`, `requireAdmin`, `requireActive`, `requireOfficer`) and in route handlers, not by RLS.
- **Rate Limiting**: Auth (10/min), Payments (30/min), General (100/min).
- **Environment Variables**: Sensitive credentials are stored in environment variables, never committed to git.

## Development Workflow

### Type Checking
```bash
bun run lint
```

### Running Tests
```bash
bun test
```

### Code Style
- Follow existing code patterns
- Use TypeScript strict mode
- All routes must be fully typed
- Use Elysia's built-in validation with TypeBox

## License

[MIT](LICENSE)

## Support

For support, email nexahubt@gmail.com or open an issue on GitHub.

---

Built with ❤️ by Codex Technologies
