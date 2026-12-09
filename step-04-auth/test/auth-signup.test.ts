import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const base = env.BETTER_AUTH_URL;

describe("sign-up", () => {
  it("creates a personal company with the new user as its admin, and selects it", async () => {
    const email = `ayesha-${crypto.randomUUID()}@example.com`;
    const response = await exports.default.fetch(
      new Request(`${base}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ name: "Ayesha", email, password: "a-long-test-password" }),
      }),
    );
    expect(response.status).toBe(200);

    const member = await env.AUTH_DB.prepare(
      `SELECT m.role, m.organizationId, o.name FROM member m
         JOIN organization o ON o.id = m.organizationId
         JOIN "user" u ON u.id = m.userId
       WHERE u.email = ?`,
    )
      .bind(email)
      .all<{ role: string; organizationId: string; name: string }>();
    expect(member.results).toHaveLength(1);
    expect(member.results[0]).toMatchObject({ role: "admin", name: "Ayesha's company" });

    const session = await env.AUTH_DB.prepare(
      `SELECT s.activeOrganizationId FROM session s JOIN "user" u ON u.id = s.userId WHERE u.email = ?`,
    )
      .bind(email)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBe(member.results[0]!.organizationId);
  });
});
