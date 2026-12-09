import { z } from "zod";

// Who is calling, as every tool handler sees it. Built once per request in
// src/index.ts, after the access token has been verified, and handed to the
// MCP handler inside authInfo.extra.
//
// - userId: the token's `sub`, set by our auth server at sign-in.
// - orgId: the company the user chose when they connected, from the token's
//   `org_id` claim. Never from a tool argument, a header or anything the
//   model sends.
// - role: looked up in D1's member table on *this* request, not stored in the
//   token, so removing or demoting someone takes effect on their next call.
export const Role = z.enum(["member", "admin"]);
export type Role = z.infer<typeof Role>;

export const Identity = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: Role,
});
export type Identity = z.infer<typeof Identity>;

// The claims we rely on from a verified access token. Better Auth has already
// checked the signature, issuer, audience and expiry; this checks their shape.
const TokenClaims = z.object({
  sub: z.string().min(1),
  org_id: z.string().min(1),
});

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: "missing_claims" | "not_a_member" };

// Turns verified token claims into an Identity, checking the membership in
// the database on every call.
export async function resolveIdentity(db: D1Database, claims: unknown): Promise<IdentityResult> {
  const parsed = TokenClaims.safeParse(claims);
  if (!parsed.success) return { ok: false, reason: "missing_claims" };
  const { sub: userId, org_id: orgId } = parsed.data;

  const row = await db
    .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  // No row: removed from the company since connecting. An unknown role (such
  // as the organization plugin's "owner", which we never assign) is refused
  // too, rather than guessed at.
  const role = Role.safeParse(row?.role);
  if (!role.success) return { ok: false, reason: "not_a_member" };

  return { ok: true, identity: { userId, orgId, role: role.data } };
}

// What tool, resource and prompt handlers call to learn who is calling. The
// SDK passes the request's authInfo as ctx.http.authInfo. It throws rather than
// returning a default: /mcp never reaches a handler without a verified
// identity, so a missing one is a bug, and failing closed is the safe answer.
export function identityFrom(ctx: { http?: { authInfo?: { extra?: Record<string, unknown> } } }): Identity {
  return Identity.parse(ctx.http?.authInfo?.extra?.identity);
}
