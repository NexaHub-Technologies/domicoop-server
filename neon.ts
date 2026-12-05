// Neon services every branch of the `domicoop` project should have.
// Apply with `neon deploy --no-env-pull` on the linked branch; `neon checkout
// <name> --create` applies it to new branches.
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Managed Better Auth: users and sessions live in the branch's `neon_auth`
  // schema. The server talks to it over HTTP (src/lib/auth.ts).
  auth: true,

  buckets: {
    // Signatures and generated loan bonds. Private: reads go through
    // short-lived presigned URLs (src/services/signatures.ts).
    "member-documents": { access: "private" },
  },
});
