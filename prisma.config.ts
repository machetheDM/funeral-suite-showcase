import { defineConfig, env } from "@prisma/config";

/**
 * Prisma 7 configuration.
 *
 * WHY THIS FILE EXISTS AT ALL
 *
 * Prisma 7 removed `url` and `directUrl` from schema.prisma. Connection
 * details for the migration and introspection commands live here; the
 * PrismaClient gets its connection from a driver adapter instead, which it
 * constructs itself (see src/lib/db/client.ts).
 *
 * That split happens to be exactly the one this project needs, and it is now
 * structural rather than a convention somebody has to remember:
 *
 *   this file          app_migrator — owns the schema, runs migrations
 *   the client adapter app_user     — cannot bypass row-level security
 *
 * The client does not read this file. There is no code path by which a request
 * ends up on the migrating role's connection. Under Prisma 6 that separation
 * was two entries in one datasource block and a hope; here the two halves do
 * not know about each other.
 */

// Prisma 7 does not implicitly load .env on every path, and the test harness
// needs the same values. Node has read it natively since 20.12. A missing file
// is not an error: CI supplies real environment variables and has no .env.
if (!process.env.MIGRATE_DATABASE_URL) {
  try {
    process.loadEnvFile();
  } catch {
    // No .env — expected in CI.
  }
}

export default defineConfig({
  schema: "prisma/schema.prisma",

  datasource: {
    // MIGRATIONS ONLY. app_migrator owns every table, which is precisely why
    // it must never serve a request: a table's owner is exempt from its own
    // row-level security policies.
    url: env("MIGRATE_DATABASE_URL"),
  },

  migrations: {
    // Seeding the fictional demo parlour. The script itself refuses to run
    // without ALLOW_DEMO_SEED, previews with --dry-run, and will not write to
    // a tenant whose kind is not DEMO.
    seed: "tsx prisma/seed-demo.ts --write",
  },
});
