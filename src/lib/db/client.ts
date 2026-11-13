import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { loadEnvOnce } from "@/lib/env";
import { oneAtATime } from "./one-at-a-time";

/**
 * The application's database connection.
 *
 * This connects as app_user, which cannot bypass row-level security and owns
 * no table. The role that owns the schema — app_migrator — is configured in
 * prisma.config.ts and is reachable only by the Prisma CLI. There is no code
 * path from a request to that connection, which is the point.
 *
 * Nothing here should be imported by a Client Component. The generated client
 * would not work in a browser, but more importantly a module that reaches the
 * database has no business in a bundle that ships to one.
 *
 * ---------------------------------------------------------------------------
 * WHY IT IS BUILT LAZILY
 * ---------------------------------------------------------------------------
 *
 * Constructing the client at module load reads DATABASE_URL the instant
 * anything imports this file — before a script or the test runner has had a
 * chance to read .env. The symptom is "DATABASE_URL is not set" from a process
 * that has a perfectly good .env sitting next to it, and the cause is import
 * order, which is not where anybody looks first.
 */

function connectionString(): string {
  loadEnvOnce();

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env for local development.",
    );
  }
  if (url.includes("app_migrator")) {
    // Cheap, and it catches the exact mistake that makes every policy in
    // migration 0002 ornamental: the schema owner is exempt from its own
    // row-level security unless FORCE is set, and nobody notices for months.
    throw new Error(
      "DATABASE_URL is pointing at app_migrator. The application connects as " +
        "app_user — see db/init/01-roles.sql for why that distinction exists.",
    );
  }
  return url;
}

/**
 * The Postgres adapter, with each transaction's queries kept in a line.
 * one-at-a-time.ts says why. Only transactions are touched: a query outside
 * one takes its own connection from the pool and has nothing to wait behind.
 */
class OneAtATimePg extends PrismaPg {
  async connect() {
    const adapter = await super.connect();
    const start = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (isolationLevel) => oneAtATime(await start(isolationLevel));
    return adapter;
  }
}

// Next.js reloads modules on every edit in development; without this the
// process accumulates one connection pool per save until Postgres refuses.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

let instance: PrismaClient | undefined;

export function getPrisma(): PrismaClient {
  if (globalForPrisma.prisma) return globalForPrisma.prisma;

  instance ??= new PrismaClient({
    adapter: new OneAtATimePg({ connectionString: connectionString() }),
  });

  if (process.env.NODE_ENV !== "production") {
    globalForPrisma.prisma = instance;
  }
  return instance;
}

/** Closes the pool. For scripts and test teardown; the server keeps it open. */
export async function disconnect(): Promise<void> {
  const open = globalForPrisma.prisma ?? instance;
  globalForPrisma.prisma = undefined;
  instance = undefined;
  await open?.$disconnect();
}
