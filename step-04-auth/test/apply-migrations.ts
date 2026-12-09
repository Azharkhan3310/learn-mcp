import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Better Auth checks its tables exist before serving anything, so the test
// D1 needs the same schema as production. Already-applied migrations are
// skipped, so running this before every test file is cheap.
const { AUTH_DB, TEST_MIGRATIONS } = env as unknown as { AUTH_DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(AUTH_DB, TEST_MIGRATIONS);
