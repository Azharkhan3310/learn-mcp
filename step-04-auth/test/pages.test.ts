import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { toolRequest } from "./mcp";
import { base, exchangeCode, randomIp, REDIRECT_URI, registerClient, startAuthorize, withToken } from "./oauth";

// The sign-in pages, driven the way a person's browser drives them: follow
// redirects, keep cookies, submit forms from our own origin.

class Browser {
  private cookies = new Map<string, string>();
  private ip = randomIp();

  async go(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", this.ip);
    if (this.cookies.size) {
      headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const response = await exports.default.fetch(
      new Request(new URL(url, base), { ...init, headers, redirect: "manual" }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const eq = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, eq), pair!.slice(eq + 1));
    }
    return response;
  }

  // Submits a form with the headers a browser adds itself. By default, what
  // Chrome and Edge send for a post from our own page under our
  // Referrer-Policy: same-origin.
  submit(path: string, fields: Record<string, string>, from: FormSource = SAME_ORIGIN): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (from.origin !== undefined) headers.Origin = from.origin;
    if (from.fetchSite !== undefined) headers["Sec-Fetch-Site"] = from.fetchSite;
    return this.go(path, { method: "POST", headers, body: new URLSearchParams(fields) });
  }
}

// What a browser says about where a form post came from: the Origin and
// Sec-Fetch-Site headers (undefined = header not sent).
type FormSource = { origin?: string; fetchSite?: string };

// Our own page, Referrer-Policy: same-origin (what the pages send now).
const SAME_ORIGIN: FormSource = { origin: base, fetchSite: "same-origin" };
// Our own page under Referrer-Policy: no-referrer: Chromium sends the literal
// "null". This is what Edge sent when sign-in broke.
const SAME_ORIGIN_NO_REFERRER: FormSource = { origin: "null", fetchSite: "same-origin" };

function location(response: Response): URL {
  const value = response.headers.get("Location");
  if (!value) throw new Error(`expected a redirect, got ${response.status}`);
  return new URL(value, base);
}

// The value of the hidden oauth_query field on a page.
function hiddenQuery(page: string): string {
  const match = /name="oauth_query" value="([^"]*)"/.exec(page);
  if (!match) throw new Error("page has no oauth_query field");
  return match[1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
}

// The consent form's hidden fields.
function consentFields(page: string) {
  const orgId = /name="org_id" value="([^"]*)"/.exec(page)?.[1];
  if (!orgId) throw new Error("page has no org_id field");
  return { oauth_query: hiddenQuery(page), org_id: orgId };
}

// Starts a connection in a fresh browser and creates an account on /sign-in.
// Returns where the flow went next.
async function signUpThroughPages(name: string) {
  const browser = new Browser();
  const client = await registerClient();
  const flow = await startAuthorize(client);

  const toSignIn = await browser.go(flow.url);
  const signInUrl = location(toSignIn);
  expect(signInUrl.pathname).toBe("/sign-in");

  const signInPage = await browser.go(signInUrl.toString());
  expect(signInPage.status).toBe(200);
  const oauthQuery = hiddenQuery(await signInPage.text());

  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const afterSignUp = await browser.submit("/sign-in", {
    oauth_query: oauthQuery,
    intent: "sign-up",
    name,
    email,
    password: "a-long-test-password",
  });
  expect(afterSignUp.status).toBe(303);
  return { browser, client, flow, email, next: location(afterSignUp) };
}

async function consentCount(email: string): Promise<number> {
  const row = await env.AUTH_DB.prepare(
    `SELECT COUNT(*) AS n FROM oauthConsent c JOIN "user" u ON u.id = c.userId WHERE u.email = ?`,
  )
    .bind(email)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("sign-in pages", () => {
  it("each page loads, with safe headers", async () => {
    const { browser, next } = await signUpThroughPages("Loads");
    expect(next.pathname).toBe("/consent");
    const consent = await browser.go(next.toString());
    expect(consent.status).toBe(200);
    expect(consent.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(consent.headers.get("X-Frame-Options")).toBe("DENY");
    expect(consent.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(consent.headers.get("Cache-Control")).toBe("no-store");
    const page = await consent.text();
    expect(page).toContain('value="allow"');
    expect(page).toContain('value="deny"');
  });

  it("/select-company loads and lists the user's companies when they have more than one", async () => {
    const { browser, client, email } = await signUpThroughPages("Twocos");
    // Give the user a second company, as an invitation would.
    const user = await env.AUTH_DB.prepare(`SELECT id FROM "user" WHERE email = ?`).bind(email).first<{ id: string }>();
    const secondOrg = crypto.randomUUID();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Al-Noor <Traders>', ?, ?)`).bind(
        secondOrg,
        `al-noor-${secondOrg}`,
        Date.now(),
      ),
      env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`).bind(
        crypto.randomUUID(),
        secondOrg,
        user!.id,
        Date.now(),
      ),
    ]);

    // A new connection: signed in, two companies, so the picker comes first.
    const flow = await startAuthorize(client);
    const toPicker = location(await browser.go(flow.url));
    expect(toPicker.pathname).toBe("/select-company");
    const picker = await browser.go(toPicker.toString());
    expect(picker.status).toBe(200);
    const html = await picker.text();
    expect(html).toContain("Al-Noor &lt;Traders&gt;"); // escaped, never raw
    expect(html).not.toContain("<Traders>");

    // Choose the second company, Allow, and the token is for that company.
    const toConsent = location(
      await browser.submit("/select-company", { oauth_query: hiddenQuery(html), org_id: secondOrg }),
    );
    expect(toConsent.pathname).toBe("/consent");
    const consentPage = await (await browser.go(toConsent.toString())).text();
    expect(consentPage).toContain("Al-Noor &lt;Traders&gt;");
    const callback = location(await browser.submit("/consent", { ...consentFields(consentPage), decision: "allow" }));
    const token = await exchangeCode(client, flow, callback.searchParams.get("code")!);
    const { access_token } = await token.json<{ access_token: string }>();
    const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { org_id: string };
    expect(claims.org_id).toBe(secondOrg);
  });

  it("/select-company refuses a company the user doesn't belong to", async () => {
    const { browser, client, email } = await signUpThroughPages("Picker");
    const user = await env.AUTH_DB.prepare(`SELECT id FROM "user" WHERE email = ?`).bind(email).first<{ id: string }>();
    const second = crypto.randomUUID();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Second', ?, ?)`).bind(second, `s-${second}`, Date.now()),
      env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`).bind(
        crypto.randomUUID(),
        second,
        user!.id,
        Date.now(),
      ),
    ]);
    const flow = await startAuthorize(client);
    const picker = await browser.go(location(await browser.go(flow.url)).toString());
    const response = await browser.submit("/select-company", {
      oauth_query: hiddenQuery(await picker.text()),
      org_id: "someone-elses-company",
    });
    expect(response.status).toBe(400);
  });

  it("escapes anything from the request it shows", async () => {
    // /sign-in keeps the query in a hidden field: it must stay inside the quotes.
    const signIn = await new Browser().go(`/sign-in?client_id=%3Cscript%3Ealert(1)%3C%2Fscript%3E&x=%22%3E%3Cimg&sig=x`);
    expect(signIn.status).toBe(200);
    const signInHtml = await signIn.text();
    expect(signInHtml).not.toContain("<script>");
    expect(signInHtml).not.toContain('"><img');

    // /consent decodes the request and shows parts of it (scopes, the redirect
    // host): everything it shows must be escaped.
    const { browser } = await signUpThroughPages("Escape");
    const consent = await browser.go(
      `/consent?client_id=x&redirect_uri=${encodeURIComponent("https://a.example/cb")}&scope=${encodeURIComponent(
        '<script>alert(1)</script> "><img src=x>',
      )}&sig=x`,
    );
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).not.toContain("<script>");
    expect(consentHtml).not.toContain("<img");
    expect(consentHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("says so when a page is opened outside a connection", async () => {
    for (const path of ["/sign-in", "/consent", "/select-company"]) {
      expect((await new Browser().go(path)).status, path).toBe(400);
    }
  });

  it("sends Referrer-Policy: same-origin, so browsers send our real Origin", async () => {
    const page = await new Browser().go("/sign-in?sig=x");
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
  });

  it("accepts the whole flow from a browser that sends Origin: null with Sec-Fetch-Site: same-origin", async () => {
    // Edge's real request, as seen in the dev server's log, for every form.
    const browser = new Browser();
    const client = await registerClient();
    const flow = await startAuthorize(client);
    const signInPage = await browser.go(location(await browser.go(flow.url)).toString());
    const afterSignUp = await browser.submit(
      "/sign-in",
      {
        oauth_query: hiddenQuery(await signInPage.text()),
        intent: "sign-up",
        name: "Edge",
        email: `edge-${crypto.randomUUID()}@example.com`,
        password: "a-long-test-password",
      },
      SAME_ORIGIN_NO_REFERRER,
    );
    expect(afterSignUp.status).toBe(303);
    const consentUrl = location(afterSignUp);
    expect(consentUrl.pathname).toBe("/consent");

    const consentPage = await (await browser.go(consentUrl.toString())).text();
    const callback = location(
      await browser.submit("/consent", { ...consentFields(consentPage), decision: "allow" }, SAME_ORIGIN_NO_REFERRER),
    );
    expect(callback.searchParams.get("code")).toBeTruthy();
  });

  it("still refuses every cross-site form post", async () => {
    const refused: Array<[string, FormSource]> = [
      ["another site", { origin: "https://evil.example", fetchSite: "cross-site" }],
      ["another site, without Sec-Fetch-Site (an older browser)", { origin: "https://evil.example" }],
      ["a sandboxed iframe on another site (Origin: null)", { origin: "null", fetchSite: "cross-site" }],
      ["a sibling subdomain", { origin: "https://other.workers.dev", fetchSite: "same-site" }],
      ["our Origin but marked cross-site", { origin: base, fetchSite: "cross-site" }],
      ["Origin: null with no Sec-Fetch-Site", { origin: "null" }],
      ["no Origin and no Sec-Fetch-Site", {}],
    ];
    for (const [name, from] of refused) {
      for (const path of ["/sign-in", "/select-company", "/consent"]) {
        const response = await new Browser().submit(path, { oauth_query: "sig=x", decision: "allow" }, from);
        expect(response.status, `${name} → ${path}`).toBe(403);
      }
    }
  });
});

describe("consent", () => {
  it("issues a working token only after Allow", async () => {
    const { browser, client, flow, email, next } = await signUpThroughPages("Allow");
    const page = await (await browser.go(next.toString())).text();
    // Nothing granted while the user is still looking at the page.
    expect(await consentCount(email)).toBe(0);

    const callback = location(await browser.submit("/consent", { ...consentFields(page), decision: "allow" }));
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();
    expect(await consentCount(email)).toBe(1);

    const token = await exchangeCode(client, flow, code!);
    expect(token.status).toBe(200);
    const { access_token } = await token.json<{ access_token: string }>();
    const mcp = await withToken(toolRequest("whoami"), access_token);
    expect(mcp.status).toBe(200);
  });

  it("Deny sends access_denied, with no code, no consent and no token", async () => {
    const { browser, email, next } = await signUpThroughPages("Deny");
    const page = await (await browser.go(next.toString())).text();

    const callback = location(await browser.submit("/consent", { ...consentFields(page), decision: "deny" }));
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.has("code")).toBe(false);
    expect(await consentCount(email)).toBe(0);
    const tokens = await env.AUTH_DB.prepare(
      `SELECT COUNT(*) AS n FROM oauthAccessToken t JOIN "user" u ON u.id = t.userId WHERE u.email = ?`,
    )
      .bind(email)
      .first<{ n: number }>();
    expect(tokens?.n).toBe(0);
  });

  it("treats anything other than an explicit Allow as Deny", async () => {
    const { browser, email, next } = await signUpThroughPages("Tamper");
    const page = await (await browser.go(next.toString())).text();
    const callback = location(await browser.submit("/consent", { ...consentFields(page), decision: "yes please" }));
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(await consentCount(email)).toBe(0);
  });

  it("refuses Allow if the session's company changed after the page was shown", async () => {
    const { browser, email, next } = await signUpThroughPages("Switched");
    const page = await (await browser.go(next.toString())).text();
    // As if the user picked another company in a second tab.
    await env.AUTH_DB.prepare(
      `UPDATE session SET activeOrganizationId = 'another-company' WHERE userId = (SELECT id FROM "user" WHERE email = ?)`,
    )
      .bind(email)
      .run();
    const response = await browser.submit("/consent", { ...consentFields(page), decision: "allow" });
    expect(response.status).toBe(409);
    expect(await consentCount(email)).toBe(0);
  });

  it("refuses a changed request: the signed query can't be edited", async () => {
    const { browser, next } = await signUpThroughPages("Edited");
    const page = await (await browser.go(next.toString())).text();
    const edited = hiddenQuery(page).replace(/scope=[^&]*/, "scope=openid%20offline_access%20email");
    const response = await browser.submit("/consent", { ...consentFields(page), oauth_query: edited, decision: "allow" });
    expect(response.status).toBe(400);
    expect(response.headers.has("Location")).toBe(false);
  });
});
