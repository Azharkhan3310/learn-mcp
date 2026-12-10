import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { fetchClientMetadataResource } from "./cimd-fetch";

// What createAuth needs from the Worker's environment. AUTH_DB is optional
// only so the Better Auth CLI (auth.config.ts) can load this file in Node to
// generate the schema, where there is no D1 binding.
export type AuthEnv = {
  AUTH_DB?: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
};

// The MCP endpoint is the protected resource: tokens are issued for it, and
// only for it (their `aud` claim is this URL).
export function mcpResource(env: Pick<AuthEnv, "BETTER_AUTH_URL">): string {
  return `${env.BETTER_AUTH_URL}/mcp`;
}

// Better Auth falls back to a secret published in its own source code when
// none is set, and only refuses that when NODE_ENV is "production", which a
// Worker doesn't set. Anyone could forge our session cookies with it, so we
// check for ourselves and refuse to start.
function requireSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it in .dev.vars, or with `npx wrangler secret put BETTER_AUTH_SECRET` in production.",
    );
  }
  return secret;
}

// A factory rather than a module-level instance, so the same configuration
// serves the Worker (with the real D1 binding) and the CLI (without one).
// The CLI passes `schemaDatabase`, an empty in-memory SQLite database the
// generator compares against; the Worker never does.
export function createAuth(env: AuthEnv, schemaDatabase?: BetterAuthOptions["database"]) {
  const auth = betterAuth({
    // The public origin of this Worker. Better Auth builds every URL it
    // publishes from it: the issuer, the endpoints in the discovery metadata,
    // redirects. http://localhost:8787 in dev (.dev.vars), the workers.dev URL
    // in production (wrangler.jsonc vars).
    baseURL: env.BETTER_AUTH_URL,

    // Signs and encrypts cookies and internal tokens. A Worker secret, never
    // in code or git. Rotating it signs everyone out.
    secret: requireSecret(env.BETTER_AUTH_SECRET),

    // Better Auth talks to D1 natively: pass the binding and it uses SQLite
    // SQL. D1 holds auth data only (users, sessions, companies, OAuth clients
    // and tokens); business data goes to Neon from step 5.
    database: schemaDatabase ?? env.AUTH_DB,

    // How people prove who they are on our sign-in page. Email and password
    // needs no outside account; SSO can be added later (README prompt 9).
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
    },

    // The jwt() plugin adds its own /token endpoint, which hands a JWT to
    // anyone holding a browser session. An MCP server must only issue tokens
    // through the OAuth flow, so we switch that endpoint off.
    disabledPaths: ["/token"],

    // Slows down password guessing and sign-up spam. Better Auth only turns
    // this on when NODE_ENV is "production", which a Worker doesn't set, so we
    // turn it on ourselves. The counters live in D1: in memory, each isolate
    // would count on its own. Limits are per IP address and per endpoint
    // (windows in seconds); every other endpoint gets 100 requests per 10 s.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/sign-in/email": { window: 300, max: 10 },
        "/sign-up/email": { window: 300, max: 10 },
      },
    },
    advanced: {
      ipAddress: {
        // Cloudflare sets this header itself, so a caller can't fake it.
        // The default, X-Forwarded-For, can be sent by anyone.
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On sign-up, create a personal
          // one, with the new user as its admin. Invited users join an
          // existing company later through the organization plugin.
          after: async (user) => {
            const company = await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
            // Sign-up can create the user's first session before this hook
            // runs, when there was no company yet to select. Select the new
            // company on any such session.
            await env.AUTH_DB?.prepare(
              `UPDATE session SET activeOrganizationId = ? WHERE userId = ? AND activeOrganizationId IS NULL`,
            )
              .bind(company.id, user.id)
              .run();
          },
        },
      },
      session: {
        create: {
          // Start each new sign-in with a company selected (the user's first
          // one), so the OAuth flow knows which company the token is for.
          // A user in several companies picks one on /select-company.
          before: async (session) => {
            const first = await env.AUTH_DB?.prepare(
              `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /jwks,
      // so the token can be checked without a database lookup. The plugin
      // would also put a JWT in a `set-auth-jwt` response header on every
      // session request; we don't want tokens leaking that way.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. Roles are `member` and
      // `admin` (plus the plugin's `owner`, which we don't use): the creator
      // of a company becomes its admin.
      organization({
        creatorRole: "admin",
      }),

      // The OAuth 2.1 authorization server for MCP. It serves the discovery
      // metadata (/.well-known/oauth-authorization-server and
      // /.well-known/oauth-protected-resource), /oauth2/authorize,
      // /oauth2/token and /oauth2/consent. It is built on oauthProvider(), so
      // we must not add that plugin as well.
      mcp({
        // Tokens are bound to this resource (RFC 8707): their audience is our
        // /mcp URL, and a token minted for another server is refused.
        resource: mcpResource(env),

        // Where /oauth2/authorize sends a person who isn't signed in, and
        // where they approve the AI app's access. Both are our own pages.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // The scopes clients may ask for. openid, profile and email identify
        // the user; offline_access lets Claude and ChatGPT get a refresh
        // token, so the user isn't asked to sign in again every hour.
        scopes: ["openid", "profile", "email", "offline_access"],

        // Only what Claude and ChatGPT use: a person signs in and approves.
        // The default also allows client_credentials, which gives an app a
        // token with no user behind it.
        grantTypes: ["authorization_code", "refresh_token"],

        // These two are called by the AI app's own servers, so many users
        // share a few IP addresses: the defaults (20 and 5 a minute) would
        // block real sign-ins.
        rateLimit: {
          token: { window: 60, max: 300 },
          register: { window: 60, max: 30 },
        },

        // Dynamic Client Registration: only a fallback. The 2026-07-28 spec
        // prefers Client ID Metadata Documents (cimd() below) and still
        // allows DCR for clients that don't support them yet. MCP clients
        // register without a prior credential, hence "unauthenticated".
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // After sign-in and before consent: which company is this
        // connection for? A user in more than one company is sent to
        // /select-company; everyone else uses their only company.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, isContinuation }) => {
            if (isContinuation) return false;
            const row = await env.AUTH_DB?.prepare(`SELECT COUNT(*) AS n FROM member WHERE userId = ?`)
              .bind(user.id)
              .first<{ n: number }>();
            return (row?.n ?? 0) > 1;
          },
          // The consent (and every token from it) is tied to the selected
          // company. Fail if there is none, or if the user is not a member:
          // never issue a token without a company the user belongs to.
          consentReferenceId: async ({ user, session }) => {
            const orgId = session.activeOrganizationId;
            if (typeof orgId !== "string" || orgId === "") {
              throw new Error("No company selected for this connection");
            }
            const member = await env.AUTH_DB?.prepare(
              `SELECT 1 FROM member WHERE userId = ? AND organizationId = ?`,
            )
              .bind(user.id, orgId)
              .first();
            if (!member) throw new Error("You are not a member of the selected company");
            return orgId;
          },
        },

        // Put the company chosen at consent into the access token as `org_id`,
        // so the MCP server reads the tenant from the verified token and
        // never from a tool argument. The role is not put in the token: it is
        // looked up on every request, so a demotion takes effect at once.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the AI app's client_id is an https URL
      // to a JSON document describing it (name, redirect URIs). We fetch and
      // check it instead of storing a registration, and the discovery
      // metadata advertises client_id_metadata_document_supported: true.
      cimd({
        // Our Workers-safe fetcher (no redirects, https only, size and time
        // limits). The Node one in @better-auth/cimd/node can't run here.
        fetchClientMetadataResource,
        // MCP 2026-07-28 pins CIMD draft-00, which requires client_name and
        // redirect_uris in the document.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
