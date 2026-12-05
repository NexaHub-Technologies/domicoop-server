import { describe, expect, test } from "bun:test";
import { app } from "@/httpApp";

describe("admin CORS origins", () => {
  for (const origin of [
    "https://admin-dev.domicoop.org",
    "https://domicoop-admin-git-dev-nexahubtechs-projects.vercel.app",
  ]) {
    test(`allows ${origin}`, async () => {
      const response = await app.handle(
        new Request("http://localhost/v1/auth/reset-password", {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type",
          },
        }),
      );

      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    });
  }
});
