Live MCP URL: https://learn-mcp-step-04.azharkhan-mcp.workers.dev/mcp

# Step 04 notes

The notes server from step 3, now behind sign-in. Every user belongs to a company and has a role (`member` or `admin`), and sees only their own notes. Two tools are new: `whoami`, and the admin-only `list_company_members`.

## Project defence

Video link:

## How sign-in works

Better Auth runs inside the same Worker as the MCP server and acts as its OAuth server. Its data (users, sessions, companies, members, OAuth clients and tokens) lives in Cloudflare D1. The notes stay in Workers KV.

1. Claude or ChatGPT calls `/mcp` without a token and gets a 401. The `WWW-Authenticate` header tells the app where to find the sign-in details.
2. The app sends the user's browser to `/sign-in`, where they sign in or create an account with an email and password. A new account gets a personal company, with that user as its admin.
3. A user in more than one company chooses one on `/select-company`. Everyone else skips this page.
4. `/consent` shows which app is asking, for which company, and what it wants. Only **Allow** gives the app access. Anything else counts as **Deny**.
5. The app gets an access token that works only on this server's `/mcp`, plus a refresh token if it asked to stay connected.

### How the app identifies itself: CIMD and DCR

- **Client ID Metadata Document (CIMD):** the app's client ID is a web address, such as `https://chatgpt.com/oauth/client.json`. Our server fetches that document to learn the app's name and the addresses it may send users back to. Claude and ChatGPT use this.
- **Dynamic Client Registration (DCR):** the app registers itself with our server first. It is on only as a fallback for older apps that don't support CIMD.

Workers can't use Better Auth's own CIMD fetcher, so `src/auth/cimd-fetch.ts` is ours. It accepts https only, has size and time limits, and refuses redirects (301, 302, 303, 307 and 308). It lets 304 through, because that means the saved copy is still good.

### The pages

`/sign-in`, `/select-company` and `/consent` are plain HTML with no JavaScript (`src/auth/pages.ts`). They escape everything they show, can't be put in a frame, and refuse forms posted from another site. If the user switches company in another tab while the consent page is open, Allow is refused.

## Where the user, company and role come from

| What | Where it comes from |
|---|---|
| User | The `sub` claim in the verified token |
| Company | The `org_id` claim in the verified token, chosen when the user connected |
| Role | The `member` table in D1, looked up on every request |

None of them ever comes from a tool argument, so the model can't ask for another user's or company's data. Because the role isn't stored in the token, demoting or removing someone takes effect on their next call, without reconnecting.

## How notes are kept per user

Every note's key in KV starts with its owner:

```text
org:<orgId>:user:<userId>:note:<noteId>
```

`src/notes/store.ts` builds every key from the verified identity, and lists only that prefix. Another user's note is simply "not found", even for someone in the same company.

`list_company_members` checks the role on every call and lists only the caller's own company. Better Auth's own `/api/auth/organization/*` endpoints return 404, because some of them would let a member read the same list.

## Run it locally

Copy `.dev.vars.example` to `.dev.vars`, then replace the placeholder with a secret from Node's secure generator (not PowerShell's `Get-Random`, which isn't secure):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

```powershell
npm install
```

```powershell
npm run db:migrate:local
```

```powershell
npm run dev
```

The server runs at `http://localhost:8787/mcp`, with local copies of D1 and KV.

## Test it

```powershell
npm test
```

```powershell
npm run typecheck
```

The tests run inside the Workers runtime and sign in through the real OAuth flow.

## Migrate the database

The D1 tables are in `migrations/`. Apply new ones locally with `npm run db:migrate:local`, and to the live database with:

```powershell
npm run db:migrate:remote
```

After changing Better Auth's plugins, `npm run db:generate` writes the full schema to `.wrangler/better-auth-schema.sql`. Copy only what is new into the next numbered file in `migrations/`. Never edit a migration that has already been applied.

## Deploy it

Set the production secret once:

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
```

Apply any new migrations first (see above), then deploy:

```powershell
npm run deploy
```

## What I tested

On the live server:

- **Claude sign-in:** connected and signed in.
- **ChatGPT sign-in:** connected and signed in.
- **A second user:** saw 0 notes, so the first user's notes stayed private.
- **A demoted member:** got a 403 error from `list_company_members` without reconnecting.

The automated tests (103, all passing) cover the same rules and more, including one person in two companies, expired and forged tokens, and password-guessing limits.

## The bug we found in Edge

**What happened:** on the live site in Edge, **Create account** failed with "This form must be submitted from this site."

**Why:** our pages sent `Referrer-Policy: no-referrer`. With that setting, the browser sends `Origin: null` even when a form is posted from our own page. Our cross-site check accepted only our exact address, so it refused our own form. The tests missed it because they set `Origin` to our address themselves.

**How it was fixed:**

- The pages now send `Referrer-Policy: same-origin`, so the browser sends our real address.
- `Origin: null` is accepted only if the browser also says `Sec-Fetch-Site: same-origin`, which another site can't fake. Posts from other sites are still refused.
- The tests now post forms with the headers a real browser sends.

## Known limits

- Sign-in limits are per IP address, so an attacker with many addresses gets more guesses.
- Email addresses aren't verified, and signing up with a used address says so.
- A Worker can't pin the IP address it fetches a client's metadata document from.
- When anyone's notes change, every app listening for changes is told that the list changed. The message carries no note data.

## Practice questions

Practice: 1 D, 2 C, 3 D, 4 B, 5 B, 6 C ,7 B, 8 D, 9 B, 10 A, 11 B, 12 D, 13 A, 14 D, 15 A

## Reflection

What I learned: I learned how the login feature works in MCP.

What was hard and how I got past it: All my tests passed, but I got stuck when I tried to log in from the Edge browser to connect MCP. The browser sent a null origin, and our own security check stopped me from logging in. I guessed that our Referrer-Policy setting was the cause, asked Claude to check it, and we fixed the setting and added tests for it.

What I will learn next on my own: I want to learn about CIMD.