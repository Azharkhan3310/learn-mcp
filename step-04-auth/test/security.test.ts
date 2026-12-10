import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import { accessToken, base, randomIp, signUp, withToken } from "./oauth";

// Regression tests for the step 4 security review.

const post = (path: string, body: unknown, ip = randomIp()) =>
  exports.default.fetch(
    new Request(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, "CF-Connecting-IP": ip },
      body: JSON.stringify(body),
    }),
  );

const toolsList = (headers: Record<string, string> = {}) =>
  new Request(`${base}/mcp`, {
    method: "POST",
    headers: {
      Host: new URL(base).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

describe("access tokens", () => {
  it("accepts only an unexpired token from our issuer, for this server, with an unbroken signature", async () => {
    const user = await signUp("Token Tester");
    const real = await accessToken(user);
    const [header, payload, signature] = real.split(".") as [string, string, string];
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

    // Signs any claims with our real key: the strongest forgery there is.
    const sign = async (changes: Record<string, unknown>) => {
      const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claims, ...changes } } });
      return token as string;
    };
    const status = async (token: string) => (await withToken(toolsList(), token)).status;

    expect(await status(real), "the real token").toBe(200);
    expect(await status(await sign({})), "re-signed, unchanged").toBe(200);

    const past = Math.floor(Date.now() / 1000) - 3600;
    expect(await status(await sign({ exp: past, iat: past - 60 })), "expired").toBe(401);
    expect(await status(await sign({ iss: "https://evil.example" })), "another issuer").toBe(401);
    expect(await status(await sign({ aud: "https://evil.example/mcp" })), "another audience").toBe(401);
    expect(await status(await sign({ org_id: undefined })), "no company").toBe(403);

    const forged = btoa(JSON.stringify({ ...claims, org_id: "another-company" }))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await status(`${header}.${forged}.${signature}`), "edited payload").toBe(401);
    const none = btoa(JSON.stringify({ alg: "none" })).replace(/=+$/, "");
    expect(await status(`${none}.${payload}.`), "alg none").toBe(401);
  });

  it("isn't accepted in the URL", async () => {
    const token = await accessToken(await signUp("Url Token"));
    const response = await exports.default.fetch(new Request(`${base}/mcp?access_token=${token}`, toolsList()));
    expect(response.status).toBe(401);
  });

  it("can't be had without a user (client_credentials is off)", async () => {
    const response = await exports.default.fetch(
      new Request(`${base}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": randomIp() },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: "y" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("unsupported_grant_type");
  });
});

describe("redirect URIs of self-registered clients", () => {
  it.each(["javascript:alert(1)", "data:text/html,x", "http://evil.example/cb", "https://app.example/cb#fragment"])(
    "refuses %s",
    async (uri) => {
      const response = await post("/api/auth/oauth2/register", {
        client_name: "Bad",
        redirect_uris: [uri],
        token_endpoint_auth_method: "none",
      });
      expect(response.status).toBe(400);
    },
  );
});

describe("the secret", () => {
  it.each([undefined, "", "replace-with-a-generated-secret"])("refuses to start with %s", (secret) => {
    expect(() => createAuth({ ...env, BETTER_AUTH_SECRET: secret as string })).toThrow("BETTER_AUTH_SECRET");
  });
});

describe("CORS", () => {
  it("lets no other site read /mcp or the auth endpoints", async () => {
    const token = await accessToken(await signUp("Cors Tester"));
    const ours = await withToken(toolsList(), token);
    expect(ours.status).toBe(200);
    expect(ours.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const theirs = await withToken(toolsList({ Origin: "https://evil.example" }), token);
    expect(theirs.status).toBe(403);
    expect(theirs.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const session = await exports.default.fetch(
      new Request(`${base}/api/auth/get-session`, { headers: { Origin: "https://evil.example" } }),
    );
    expect(session.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("rate limits", () => {
  const guess = { email: "nobody@example.com", password: "a-wrong-password" };

  it("stops password guessing after 10 tries, for that IP address only", async () => {
    const ip = randomIp();
    for (let i = 0; i < 10; i++) expect((await post("/api/auth/sign-in/email", guess, ip)).status).toBe(401);
    expect((await post("/api/auth/sign-in/email", guess, ip)).status).toBe(429);
    expect((await post("/api/auth/sign-in/email", guess)).status).toBe(401);
  });

  it("also covers our own sign-in page", async () => {
    const ip = randomIp();
    const submit = () =>
      exports.default.fetch(
        new Request(`${base}/sign-in`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: base,
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": ip,
          },
          body: new URLSearchParams({ oauth_query: "sig=x", intent: "sign-in", ...guess }),
        }),
      );
    for (let i = 0; i < 10; i++) expect((await submit()).status).toBe(400);
    const blocked = await submit();
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain("Too many requests");
  });

  it("can't be dodged by sending X-Forwarded-For", async () => {
    const ip = randomIp();
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const response = await exports.default.fetch(
        new Request(`${base}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base, "CF-Connecting-IP": ip, "X-Forwarded-For": randomIp() },
          body: JSON.stringify(guess),
        }),
      );
      last = response.status;
    }
    expect(last).toBe(429);
  });
});
