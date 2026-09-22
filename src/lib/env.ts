let attempted = false;

/**
 * Make sure `.env` has been read, once per process.
 *
 * Next.js loads .env itself, so in the application this is a no-op. Scripts
 * and the test runner have no such thing, and the alternative — relying on
 * whichever module happens to be imported first to have loaded it — is a
 * failure that looks like a missing database rather than a missing file.
 *
 * Node has read .env natively since 20.12, so this needs no dependency. A
 * missing file is not an error: CI supplies real environment variables.
 */
export function loadEnvOnce(): void {
  if (attempted) return;
  attempted = true;

  if (process.env.DATABASE_URL && process.env.MIGRATE_DATABASE_URL) return;

  try {
    process.loadEnvFile();
  } catch {
    // No .env — expected in CI, and in any deployment using a secret store.
  }
}
