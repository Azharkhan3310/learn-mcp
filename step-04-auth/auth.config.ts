// Used only by Better Auth's CLI (`npm run db:generate`), which runs in Node
// and reads this file to learn which tables our plugins need. It never runs in
// the Worker. D1 is SQLite, so the CLI compares the plugins' schema against an
// empty in-memory SQLite database (Node's built-in node:sqlite) and writes the
// CREATE TABLE statements D1 needs. The values below are placeholders, not
// real settings.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/auth";

export const auth = createAuth(
  {
    BETTER_AUTH_URL: "http://localhost:8787",
    BETTER_AUTH_SECRET: "cli-schema-generation-only-not-a-secret",
  },
  new DatabaseSync(":memory:"),
);
