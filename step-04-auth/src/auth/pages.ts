import type { Auth } from "./auth";

// The three pages of the OAuth sign-in flow, as plain HTML served by this
// Worker. No JavaScript: each form posts back to the same path, and the
// Worker calls the matching Better Auth endpoint and redirects (303).
//
//   /oauth2/authorize ──not signed in──▶ /sign-in
//                     ──in 2+ companies─▶ /select-company
//                     ──needs consent───▶ /consent ──Allow──▶ client (with code)
//                                                  ──Deny───▶ client (access_denied)
//
// Better Auth sends each page the original authorization request as a
// *signed* query string (it ends in sig=…). The page sends it back untouched
// as `oauth_query`, and Better Auth refuses it if it was changed, so nothing
// a page shows from the URL can alter what is authorized.
//
// Safety rules for every page:
// - Everything shown from the request or the database goes through esc().
// - Every POST must come from our own origin (CSRF protection), because the
//   Worker calls Better Auth on the browser's behalf.
// - Pages can't be framed (clickjacking on the Allow button) or cached, and
//   load nothing from elsewhere.

export type PageEnv = { AUTH_DB: D1Database; BETTER_AUTH_URL: string };

export function createPages(auth: Auth, env: PageEnv) {
  const origin = new URL(env.BETTER_AUTH_URL).origin;

  // Calls a Better Auth endpoint as the signed-in browser would.
  async function callAuth(path: string, body: unknown, request: Request): Promise<Response> {
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: origin,
      Cookie: request.headers.get("Cookie") ?? "",
    });
    // Whose request this really is, so rate limits count each visitor apart.
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) headers.set("CF-Connecting-IP", ip);
    return auth.handler(
      new Request(`${origin}/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
    );
  }

  // Better Auth answers a flow step with JSON { redirect: true, url }. Turn it
  // into a real redirect, carrying any cookies it set (the session, after
  // sign-in).
  async function followAuth(response: Response): Promise<Response | { error: string; status: number }> {
    const body = await response
      .clone()
      .json<{ url?: string; message?: string; error_description?: string }>()
      .catch(() => null);
    if (!response.ok || !body?.url) {
      return { error: body?.message ?? body?.error_description ?? "Something went wrong. Please try again.", status: response.status === 429 ? 429 : 400 };
    }
    const redirect = new Response(null, { status: 303, headers: { Location: new URL(body.url, origin).toString() } });
    for (const cookie of response.headers.getSetCookie()) redirect.headers.append("Set-Cookie", cookie);
    return redirect;
  }

  async function sessionOf(request: Request) {
    return auth.api.getSession({ headers: request.headers });
  }

  // A page reached without the signed query (typed in by hand, say) has
  // nothing to continue.
  function oauthQueryOf(url: URL): string | null {
    const query = url.search.slice(1);
    return new URLSearchParams(query).has("sig") ? query : null;
  }

  // ---------------------------------------------------------------- /sign-in

  async function signIn(request: Request, url: URL): Promise<Response> {
    if (request.method === "GET") {
      const oauthQuery = oauthQueryOf(url);
      if (!oauthQuery) return noFlow();
      return signInPage({ oauthQuery });
    }

    const form = await request.formData();
    const oauthQuery = field(form, "oauth_query");
    const email = field(form, "email").trim();
    const password = field(form, "password");
    const name = field(form, "name").trim();
    const intent = field(form, "intent") === "sign-up" ? "sign-up" : "sign-in";
    if (!oauthQuery) return noFlow();
    if (!email || !password || (intent === "sign-up" && !name)) {
      return signInPage({ oauthQuery, email, name, error: "Please fill in every field." }, 400);
    }

    const response =
      intent === "sign-up"
        ? await callAuth("/sign-up/email", { name, email, password, oauth_query: oauthQuery }, request)
        : await callAuth("/sign-in/email", { email, password, oauth_query: oauthQuery }, request);
    const next = await followAuth(response);
    if (next instanceof Response) return next;
    // Never echo the password back; the error text is escaped like the rest.
    return signInPage({ oauthQuery, email, name, error: next.error }, next.status);
  }

  // ---------------------------------------------------------- /select-company

  async function selectCompany(request: Request, url: URL): Promise<Response> {
    const session = await sessionOf(request);
    if (request.method === "GET") {
      const oauthQuery = oauthQueryOf(url);
      if (!oauthQuery) return noFlow();
      if (!session) return redirect(`/sign-in?${oauthQuery}`);
      const companies = await companiesOf(session.user.id);
      return selectCompanyPage({ oauthQuery, companies, current: session.session.activeOrganizationId ?? null });
    }

    const form = await request.formData();
    const oauthQuery = field(form, "oauth_query");
    const orgId = field(form, "org_id");
    if (!oauthQuery) return noFlow();
    if (!session) return redirect(`/sign-in?${oauthQuery}`);

    // Only a company the user really belongs to. Better Auth checks this too,
    // and consentReferenceId checks it again; a page never trusts a form field.
    const companies = await companiesOf(session.user.id);
    if (!companies.some((c) => c.id === orgId)) {
      return selectCompanyPage({ oauthQuery, companies, current: null, error: "Choose one of your companies." }, 400);
    }
    const setActive = await callAuth("/organization/set-active", { organizationId: orgId }, request);
    if (!setActive.ok) {
      return selectCompanyPage({ oauthQuery, companies, current: null, error: "Couldn't select that company." }, 400);
    }
    const next = await followAuth(await callAuth("/oauth2/continue", { postLogin: true, oauth_query: oauthQuery }, request));
    if (next instanceof Response) return next;
    return selectCompanyPage({ oauthQuery, companies, current: orgId, error: next.error }, next.status);
  }

  async function companiesOf(userId: string): Promise<Company[]> {
    const rows = await env.AUTH_DB.prepare(
      `SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ? ORDER BY o.name`,
    )
      .bind(userId)
      .all<Company>();
    return rows.results;
  }

  // ---------------------------------------------------------------- /consent

  async function consent(request: Request, url: URL): Promise<Response> {
    const session = await sessionOf(request);
    if (request.method === "GET") {
      const oauthQuery = oauthQueryOf(url);
      if (!oauthQuery) return noFlow();
      if (!session) return redirect(`/sign-in?${oauthQuery}`);
      const params = new URLSearchParams(oauthQuery);
      const orgId = session.session.activeOrganizationId ?? null;
      const company = orgId
        ? await env.AUTH_DB.prepare(`SELECT name FROM organization WHERE id = ?`).bind(orgId).first<{ name: string }>()
        : null;
      return consentPage({
        oauthQuery,
        client: describeClient(params.get("client_id"), params.get("redirect_uri")),
        scopes: (params.get("scope") ?? "").split(" ").filter(Boolean),
        orgId,
        company: company?.name ?? null,
        email: session.user.email,
      });
    }

    const form = await request.formData();
    const oauthQuery = field(form, "oauth_query");
    if (!oauthQuery) return noFlow();
    if (!session) return redirect(`/sign-in?${oauthQuery}`);

    // Only an explicit Allow grants access. Anything else, including a missing
    // or unexpected value, is a Deny: Better Auth then stores no consent,
    // issues no code, and sends the client error=access_denied.
    const accept = field(form, "decision") === "allow";

    // The token is issued for the session's company. Another tab may have
    // switched it since this page was shown, so check it is still the company
    // the user read here: they never allow one and grant another.
    if (accept && field(form, "org_id") !== session.session.activeOrganizationId) {
      return errorPage("You switched company after opening this page.", 409);
    }
    const next = await followAuth(await callAuth("/oauth2/consent", { accept, oauth_query: oauthQuery }, request));
    if (next instanceof Response) return next;
    return errorPage(next.error, next.status);
  }

  // Returns a response for one of our pages, or null for any other path.
  return async function handlePage(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname as keyof typeof ROUTES];
    if (!route) return null;
    if (request.method !== "GET" && request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
    }
    // CSRF: a form post must come from one of our own pages.
    if (request.method === "POST" && !isSameOriginPost(request, origin)) {
      // A refused form post is a security event: log what the browser said
      // about where it came from (no form data, no cookies).
      console.warn(
        JSON.stringify({
          event: "form_post_refused",
          path: url.pathname,
          origin: request.headers.get("Origin"),
          secFetchSite: request.headers.get("Sec-Fetch-Site"),
        }),
      );
      return errorPage("This form must be submitted from this site.", 403);
    }
    const handlers = { signIn, selectCompany, consent };
    return handlers[route](request, url);
  };
}

const ROUTES = {
  "/sign-in": "signIn",
  "/select-company": "selectCompany",
  "/consent": "consent",
} as const;

type Company = { id: string; name: string; role: string };

// Who is asking. For a Client ID Metadata Document the client_id is the
// app's own https URL, so its host is a fact (chatgpt.com, claude.ai). The
// redirect host is where the code will be sent, so we always show it.
// Anything else the client says about itself (its name, a logo) is only a
// claim, so we don't show it as if it were proven.
function describeClient(clientId: string | null, redirectUri: string | null) {
  const hostOf = (value: string | null) => {
    try {
      return value ? new URL(value).host : null;
    } catch {
      return null;
    }
  };
  const idHost = clientId?.startsWith("https://") ? hostOf(clientId) : null;
  return { idHost, redirectHost: hostOf(redirectUri) };
}

// Did this POST come from one of our own pages? Browsers tell us in two
// headers that a page's script cannot set or change:
//
// - Origin: our origin when the page's referrer policy allows sending it.
//   Under `no-referrer`, Chromium (Chrome, Edge) sends the literal "null"
//   even for a same-origin form post, which is what broke sign-in in Edge.
// - Sec-Fetch-Site: "same-origin" for a post from our own page, whatever
//   the referrer policy; "same-site" or "cross-site" for anyone else.
//
// So: our exact origin passes. "null" or no Origin passes only when the
// browser also says Sec-Fetch-Site: same-origin. Any other origin, or a
// post the browser marks as cross-site, is refused. A sandboxed iframe
// also sends Origin "null", but its Sec-Fetch-Site is cross-site.
export function isSameOriginPost(request: Request, origin: string): boolean {
  const sentOrigin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  if (sentOrigin === origin) return true;
  return (sentOrigin === null || sentOrigin === "null") && fetchSite === "same-origin";
}

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

// ------------------------------------------------------------------- HTML

// Escapes text for HTML element content and double-quoted attributes.
export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  // Nothing loads from anywhere: no scripts at all, only our inline styles.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  // Send the referrer (and so a real Origin on our own form posts) only to
  // ourselves. Another site, such as the client we redirect to after
  // consent, never sees our URLs with their signed query strings.
  // (`no-referrer` made Chromium send "Origin: null" on our own forms.)
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

function html(body: string, status = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stockroom</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: .8rem 0 .2rem; }
  input[type=text], input[type=email], input[type=password] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .error { background: #ffebe9; border: 1px solid #ff8182; padding: .6rem; border-radius: 6px; }
  .muted { color: #59636e; font-size: .9rem; }
  .actions { display: flex; gap: .6rem; }
  fieldset { border: 1px solid #d1d9e0; border-radius: 6px; }
</style>
</head>
<body>
${body}
</body>
</html>`,
    { status, headers: SECURITY_HEADERS },
  );
}

const errorBox = (error?: string) => (error ? `<p class="error" role="alert">${esc(error)}</p>` : "");
const hiddenQuery = (oauthQuery: string) => `<input type="hidden" name="oauth_query" value="${esc(oauthQuery)}">`;

function signInPage(
  p: { oauthQuery: string; email?: string; name?: string; error?: string },
  status = 200,
): Response {
  return html(
    `<h1>Sign in to Stockroom</h1>
${errorBox(p.error)}
<form method="post" action="/sign-in">
  ${hiddenQuery(p.oauthQuery)}
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${esc(p.email)}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12">
  <label for="name">Your name <span class="muted">(only when creating an account)</span></label>
  <input id="name" name="name" type="text" autocomplete="name" value="${esc(p.name)}">
  <div class="actions">
    <button type="submit" name="intent" value="sign-in">Sign in</button>
    <button type="submit" name="intent" value="sign-up">Create account</button>
  </div>
</form>`,
    status,
  );
}

function selectCompanyPage(
  p: { oauthQuery: string; companies: Company[]; current: string | null; error?: string },
  status = 200,
): Response {
  const options = p.companies
    .map(
      (c) => `<label><input type="radio" name="org_id" value="${esc(c.id)}"${c.id === p.current ? " checked" : ""} required>
    ${esc(c.name)} <span class="muted">(${esc(c.role)})</span></label>`,
    )
    .join("\n    ");
  return html(
    `<h1>Choose a company</h1>
${errorBox(p.error)}
<p>You belong to more than one company. Which one is this connection for? The AI app will only see that company's data.</p>
<form method="post" action="/select-company">
  ${hiddenQuery(p.oauthQuery)}
  <fieldset>
    <legend>Company</legend>
    ${options}
  </fieldset>
  <button type="submit">Continue</button>
</form>`,
    status,
  );
}

function consentPage(p: {
  oauthQuery: string;
  client: { idHost: string | null; redirectHost: string | null };
  scopes: string[];
  orgId: string | null;
  company: string | null;
  email: string;
}): Response {
  const who = p.client.idHost
    ? `The app at <strong>${esc(p.client.idHost)}</strong>`
    : `An app that registered itself (its name is unverified)`;
  const scopes = p.scopes.length
    ? `<ul>${p.scopes.map((s) => `<li>${esc(SCOPE_TEXT[s] ?? s)}</li>`).join("")}</ul>`
    : "<p>No extra permissions.</p>";
  return html(
    `<h1>Allow access?</h1>
<p>${who} wants to use the Stockroom server as <strong>${esc(p.email)}</strong>${
      p.company ? ` for <strong>${esc(p.company)}</strong>` : ""
    }.</p>
<p>It asks to:</p>
${scopes}
<p class="muted">If you allow, you'll be sent back to <strong>${esc(p.client.redirectHost ?? "an unknown address")}</strong>. Only allow apps you started connecting yourself.</p>
<form method="post" action="/consent">
  ${hiddenQuery(p.oauthQuery)}
  <input type="hidden" name="org_id" value="${esc(p.orgId)}">
  <div class="actions">
    <button type="submit" name="decision" value="allow">Allow</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </div>
</form>`,
  );
}

const SCOPE_TEXT: Record<string, string> = {
  openid: "Know who you are (your user ID)",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without asking you to sign in again",
};

function errorPage(message: string, status: number): Response {
  return html(`<h1>Can't continue</h1>${errorBox(message)}<p>Go back to the AI app and start connecting again.</p>`, status);
}

function noFlow(): Response {
  return errorPage("This page is part of connecting an AI app to Stockroom. Start from the app, not here.", 400);
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}
