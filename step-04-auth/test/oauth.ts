import { env, exports } from "cloudflare:workers";

// Test helper: runs the real OAuth flow against the Worker, the way Claude
// or ChatGPT does, and returns an access token for /mcp. No shortcuts: the
// token comes from our own /oauth2/token endpoint, so the tests exercise the
// same verification production uses.
//
// The flow: sign up (gets a session cookie and a personal company) ->
// register a client (Dynamic Client Registration, the fallback; CIMD would
// need a public https URL) -> /oauth2/authorize with PKCE -> consent ->
// exchange the code at /oauth2/token.

export const base = env.BETTER_AUTH_URL;
const REDIRECT_URI = "https://client.example/callback";

// A made-up client IP address, so the tests don't share one rate limit.
export const randomIp = () => `10.${[...crypto.getRandomValues(new Uint8Array(3))].join(".")}`;

const call = (path: string, init: RequestInit = {}) => {
  const request = new Request(new URL(path, base), { redirect: "manual", ...init });
  request.headers.set("CF-Connecting-IP", randomIp());
  return exports.default.fetch(request);
};

export type TestUser = { email: string; userId: string; orgId: string; cookie: string };

export async function signUp(name = "Test User"): Promise<TestUser> {
  const email = `${name.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID()}@example.com`;
  const response = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ name, email, password: "a-long-test-password" }),
  });
  if (response.status !== 200) throw new Error(`sign-up failed: ${response.status} ${await response.text()}`);
  const cookie = cookiesFrom(response);
  const row = await env.AUTH_DB.prepare(
    `SELECT u.id AS userId, m.organizationId AS orgId FROM "user" u JOIN member m ON m.userId = u.id WHERE u.email = ?`,
  )
    .bind(email)
    .first<{ userId: string; orgId: string }>();
  if (!row) throw new Error("sign-up created no membership");
  return { email, cookie, ...row };
}

// Returns an access token for `user`, for the company selected on their
// session (their personal company unless the test changed it).
export async function accessToken(user: TestUser, resource = `${base}/mcp`): Promise<string> {
  const client = await registerClient(resource);
  const flow = await startAuthorize(client, resource);

  // Signed in, so authorize sends us to the consent page with the request.
  const toConsent = await call(flow.url, { headers: { Cookie: user.cookie } });
  const consentUrl = new URL(locationOf(toConsent), base);
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`expected a redirect to /consent, got ${consentUrl} (${toConsent.status} ${await toConsent.text()})`);
  }

  // What the consent page's Allow button does, called on Better Auth
  // directly (test/pages.test.ts goes through the page itself).
  const consent = await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: user.cookie, Origin: base },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  });
  if (!consent.ok) throw new Error(`consent failed: ${consent.status} ${await consent.text()}`);
  const { url: callback } = await consent.json<{ url: string }>();
  const code = new URL(callback).searchParams.get("code");
  if (!code) throw new Error(`consent returned no code: ${callback}`);

  const token = await exchangeCode(client, flow, code, resource);
  if (!token.ok) throw new Error(`token failed: ${token.status} ${await token.text()}`);
  const { access_token } = await token.json<{ access_token: string }>();
  return access_token;
}

export type TestClient = { clientId: string };
export type AuthorizeFlow = { url: string; verifier: string };

// Dynamic Client Registration, as an MCP client without CIMD would do.
export async function registerClient(resource = `${base}/mcp`): Promise<TestClient> {
  const register = await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (!register.ok) throw new Error(`register failed: ${register.status} ${await register.text()}`);
  const { client_id: clientId } = await register.json<{ client_id: string }>();

  // A token for some other resource (to test the audience check): register
  // that resource and link this client to it, as an admin would for a second
  // server sharing our auth server.
  if (resource !== `${base}/mcp`) {
    const now = Date.now();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO oauthResource (id, identifier, name, createdAt, updatedAt) VALUES (?, ?, 'Other server', ?, ?)`,
      ).bind(crypto.randomUUID(), resource, now, now),
      env.AUTH_DB.prepare(
        `INSERT INTO oauthClientResource (id, clientId, resourceId, createdAt) VALUES (?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), clientId, resource, now),
    ]);
  }
  return { clientId };
}

// The /oauth2/authorize URL a client opens in the browser, with PKCE.
export async function startAuthorize(client: TestClient, resource = `${base}/mcp`): Promise<AuthorizeFlow> {
  const verifier = randomString();
  const authorize = new URL("/api/auth/oauth2/authorize", base);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: randomString(),
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
    resource,
  }).toString();
  return { url: authorize.toString(), verifier };
}

// What the client does with the code once it is sent back.
export function exchangeCode(client: TestClient, flow: AuthorizeFlow, code: string, resource = `${base}/mcp`) {
  return call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
      code_verifier: flow.verifier,
      resource,
    }),
  });
}

export { REDIRECT_URI };

// One signed-in user per test file, for tests that only need *a* valid
// caller (the notes tests). Their token is fetched once, on first use.
let sharedToken: Promise<string> | undefined;

// Sends a request to the Worker as that user: the same request, plus an
// Authorization header.
export async function authed(request: Request): Promise<Response> {
  sharedToken ??= signUp("Notes Tester").then((user) => accessToken(user));
  return withToken(request, await sharedToken);
}

export function withToken(request: Request, token: string): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return exports.default.fetch(new Request(request, { headers }));
}

function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

function locationOf(response: Response): string {
  const location = response.headers.get("Location");
  if (location) return location;
  throw new Error(`expected a redirect, got ${response.status}`);
}

function randomString(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
