/**
 * The connection string the hosted-backup proof hands to pg_dump.
 *
 * The strings this project keeps are written for node-postgres, and libpq
 * (pg_dump, pg_restore, psql) reads two parts of them differently.
 * `sslmode=no-verify` is node-postgres only: libpq refuses it as an
 * invalid sslmode, so it becomes `require`, which libpq treats the same way
 * (encrypt, do not verify the server). `?schema=public` is Prisma's, and
 * libpq refuses any query parameter it does not know. Everything except
 * sslmode is dropped for that reason.
 *
 * It refuses the two roles that cannot make a whole backup. app_user is
 * held to one parlour by row-level security, and app_migrator is too
 * (FORCE ROW LEVEL SECURITY applies to the owner): pg_dump stops on the
 * first table rather than write a backup with rows missing, which is
 * right, but the reason should come before the error. service_role is the
 * Supabase API key's role and has no business on a desktop.
 */

const LIBPQ_SSLMODES = new Set(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]);

export type BackupSource = { url: string } | { refused: string };

export function backupSource(raw: string): BackupSource {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { refused: "That is not a connection string this script can read." };
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    return { refused: "That is not a Postgres connection string." };
  }
  // A Supabase pooler user is "role.projectref"; the role is the part before the dot.
  const role = decodeURIComponent(parsed.username).split(".")[0];
  if (role === "app_user" || role === "app_migrator") {
    return {
      refused:
        `${role} sees one parlour at a time through row-level security, so its backup would be missing rows. ` +
        "Use the hosted database's postgres connection string (docs/DEPLOY.md, step 2).",
    };
  }
  if (role === "service_role") {
    return { refused: "service_role is the web API's key, not a database login. Use postgres." };
  }

  const given = parsed.searchParams.get("sslmode");
  const sslmode = given === "no-verify" ? "require" : given && LIBPQ_SSLMODES.has(given) ? given : "require";
  parsed.search = "";
  parsed.searchParams.set("sslmode", sslmode);
  return { url: parsed.toString() };
}
