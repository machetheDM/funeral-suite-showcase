/**
 * The TLS ending of the live app's database string.
 *
 *   npx tsx --test src/lib/db/database-tls.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROOT_CERT_IN_IMAGE, endsWith, readTls, withTls } from "./database-tls";

const LIVE_TODAY = "postgresql://app_user.abcref:Passw0rdLettersDigits@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=no-verify";

describe("reading the ending of the database string", () => {
  it("says the mode and where it connects, and never the user or the password", () => {
    const reading = readTls(LIVE_TODAY);
    assert.deepEqual(reading, { sslmode: "no-verify", sslrootcert: null, where: "aws-0-eu-west-1.pooler.supabase.com:5432", others: [] });
    assert.doesNotMatch(JSON.stringify(reading), /app_user|Passw0rd/);
  });

  it("refuses something that is not a postgres string, rather than rewrite it", () => {
    assert.throws(() => readTls("https://example.com/?sslmode=no-verify"), /not a postgres connection string/);
    assert.throws(() => withTls("", "verify-full"));
  });
});

describe("changing the ending", () => {
  it("asks for verify-full with the root certificate the image carries", () => {
    assert.equal(
      withTls(LIVE_TODAY, "verify-full"),
      `postgresql://app_user.abcref:Passw0rdLettersDigits@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=${ROOT_CERT_IN_IMAGE}`,
    );
  });

  it("goes back to exactly the string it came from", () => {
    assert.equal(withTls(withTls(LIVE_TODAY, "verify-full"), "no-verify"), LIVE_TODAY);
  });

  it("carries every other parameter over as written, escapes and all", () => {
    const given = "postgres://u:p%40ss@h:6543/db?pgbouncer=true&sslmode=no-verify&connection_limit=1&application_name=parlour%20suite";
    const changed = withTls(given, "verify-full");
    assert.ok(changed.startsWith("postgres://u:p%40ss@h:6543/db?pgbouncer=true&connection_limit=1&application_name=parlour%20suite&"));
    assert.deepEqual(readTls(changed).others, ["pgbouncer", "connection_limit", "application_name"]);
    // The path is written as it is, not as a URL encoder would write it.
    assert.match(changed, /sslrootcert=\/app\/security\/supabase-root-2021\.crt$/);
  });

  it("knows whether a string already ends as asked, so a second write changes nothing", () => {
    assert.equal(endsWith(LIVE_TODAY, "no-verify"), true);
    assert.equal(endsWith(LIVE_TODAY, "verify-full"), false);
    assert.equal(endsWith(withTls(LIVE_TODAY, "verify-full"), "verify-full"), true);
    // verify-full against some other certificate is not the ending this writes.
    assert.equal(endsWith(LIVE_TODAY.replace("no-verify", "verify-full&sslrootcert=/tmp/x.crt"), "verify-full"), false);
  });
});
