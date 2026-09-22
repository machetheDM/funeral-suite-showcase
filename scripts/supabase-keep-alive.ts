/**
 * Weekly ping so a free Supabase project does not pause.
 *
 * WHY THIS EXISTS
 *
 * Supabase free projects pause after roughly a week of insufficient database
 * activity (docs, 21 September 2026). A paused project is a cold-outreach miss
 * until someone restores it. This script is the mitigation: one cheap read as
 * app_user. It is not a health dashboard, not a migrator, and never uses the
 * service_role key — that credential bypasses RLS by design, and must never
 * reach a request path or a scheduled job.
 *
 * Without it, the cost-table row about pause is documentation of a live risk
 * rather than a control. "Never ship a technology that exists only in a
 * README."
 *
 * READ-ONLY. `SELECT 1` is enough activity for the free-tier idle detector.
 *
 *   npm run keep-alive
 *
 * Locally this hits DATABASE_URL (the throwaway Docker Postgres is fine for a
 * smoke test). In GitHub Actions the same script runs on a weekly schedule
 * with DATABASE_URL from repository secrets — the app_user connection string
 * to Supabase, never service_role, never app_migrator.
 */
import { Pool } from "pg";
import { loadEnvOnce } from "@/lib/env";

export class KeepAliveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeepAliveError";
  }
}

/**
 * Refuse anything that is not the application role.
 *
 * Without this check, a mis-pasted MIGRATE_DATABASE_URL or a service_role
 * connection string would "keep the project awake" by connecting as a role
 * that can ignore the tenant boundary — the exact failure HANDOVER §7 names.
 */
export function assertKeepAliveUrl(url: string): void {
  const lower = url.toLowerCase();
  if (lower.includes("service_role") || lower.includes("service-role")) {
    throw new KeepAliveError(
      "Refusing DATABASE_URL: looks like a Supabase service_role credential. " +
        "That key bypasses RLS. Keep-alive must use app_user only.",
    );
  }
  if (url.includes("app_migrator")) {
    throw new KeepAliveError(
      "Refusing DATABASE_URL: points at app_migrator. Keep-alive connects as " +
        "app_user — the same role the application uses.",
    );
  }
}

export type KeepAliveResult = {
  ok: true;
  serverTime: string;
};

export async function pingDatabase(url: string): Promise<KeepAliveResult> {
  assertKeepAliveUrl(url);

  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    const { rows } = await pool.query<{ now: Date }>("SELECT now() AS now");
    const serverTime = rows[0]?.now;
    if (!serverTime) {
      throw new KeepAliveError("Keep-alive query returned no row.");
    }
    return { ok: true, serverTime: serverTime.toISOString() };
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  loadEnvOnce();
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new KeepAliveError(
      "DATABASE_URL is not set. Locally: copy .env.example to .env. " +
        "In CI: set the repository secret DATABASE_URL to the Supabase " +
        "app_user connection string (never service_role).",
    );
  }

  const result = await pingDatabase(url);
  console.log(`keep-alive ok  server_time=${result.serverTime}`);
}

const isDirectRun = (() => {
  const entry = process.argv[1]?.replace(/\\/g, "/");
  if (!entry) return false;
  return (
    entry.endsWith("/supabase-keep-alive.ts") ||
    entry.endsWith("/scripts/supabase-keep-alive.ts")
  );
})();

if (isDirectRun) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  });
}
