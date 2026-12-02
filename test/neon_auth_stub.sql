-- The part of Neon Auth's schema the server touches. Tests only.
CREATE SCHEMA neon_auth;
CREATE TABLE neon_auth."user" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, email text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false, "createdAt" timestamptz NOT NULL DEFAULT now(), banned boolean);
CREATE TABLE neon_auth.session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "userId" uuid NOT NULL REFERENCES neon_auth."user"(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE, "createdAt" timestamptz NOT NULL DEFAULT now());
