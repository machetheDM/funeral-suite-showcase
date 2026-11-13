/**
 * The lookup installer runs what it is given as the role that sees past
 * row-level security. These are the ways a migration could hand it more
 * than one lookup. A second statement is refused before anything runs; a
 * function of the wrong shape is made, found wrong, and rolled back with
 * the refusal.
 *
 *   npx tsx --test src/lib/db/lookup-installer.test.ts
 *
 * As app_migrator, the only role that may call it, inside a transaction
 * that is always rolled back. That it still installs a real lookup is shown
 * by every migration that calls it, on every fresh database CI builds.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { adminPool, closeAdminPool } from "./test-support";

/**
 * Raises with the role it ran as. If this text ever comes back, the
 * installer ran a second statement as its owner.
 */
const SMUGGLED = `DO $x$ BEGIN RAISE EXCEPTION 'smuggled statement ran as %', current_user; END $x$`;

/** An overload, so CREATE FUNCTION itself never fails first on a name already taken. */
const HEADER = `CREATE FUNCTION app_lookup_member_session(p int) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public`;

async function install(sql: string): Promise<string> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT app_install_auth_lookup($1, 'test')", [sql]);
    return "installed";
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

after(async () => {
  await closeAdminPool();
});

describe("the lookup installer", () => {
  it("refuses a second statement after the function", async () => {
    const message = await install(`${HEADER} AS $fn$ SELECT 1 $fn$; ${SMUGGLED}`);
    assert.doesNotMatch(message, /smuggled/);
    assert.match(message, /one CREATE FUNCTION/);
  });

  it("refuses a second statement hidden behind a comment that holds the body's tag", async () => {
    const message = await install(`${HEADER} AS /* $y$ */ $fn$ SELECT 1 $fn$; ${SMUGGLED}; /* $y$ */`);
    assert.doesNotMatch(message, /smuggled/);
    assert.match(message, /one CREATE FUNCTION/);
  });

  it("refuses a second statement hidden behind a string that holds the body's tag", async () => {
    const message = await install(
      `CREATE FUNCTION app_lookup_member_session(p text DEFAULT '$y$') RETURNS int
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
        AS $fn$ SELECT 1 $fn$; ${SMUGGLED}; SELECT '$y$'`,
    );
    assert.doesNotMatch(message, /smuggled/);
    assert.match(message, /one CREATE FUNCTION/);
  });

  it("refuses a second statement hidden behind a quoted name that holds the body's tag", async () => {
    const message = await install(
      `CREATE FUNCTION app_lookup_member_session(p text) RETURNS "a$y$b" AS $fn$ SELECT 1 $fn$; ${SMUGGLED}; SELECT "c$y$d"`,
    );
    assert.doesNotMatch(message, /smuggled/);
    assert.match(message, /one CREATE FUNCTION/);
  });

  it("refuses a body that is not dollar-quoted", async () => {
    const message = await install(`${HEADER} AS 'SELECT 1'; ${SMUGGLED}`);
    assert.doesNotMatch(message, /smuggled/);
    assert.match(message, /one CREATE FUNCTION/);
  });

  it("refuses a lookup that does not take one text argument, whose grants would miss it", async () => {
    const message = await install(`${HEADER} AS $fn$ SELECT 1 $fn$`);
    assert.match(message, /makes one app_lookup_member_session\(text\)/);
  });

  it("refuses a lookup written in another language", async () => {
    const message = await install(
      `CREATE FUNCTION app_lookup_member_session(p int) RETURNS int
        LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
        AS $fn$ BEGIN RETURN 1; END $fn$`,
    );
    assert.match(message, /no other shape/);
  });
});
