/**
 * Keep-alive URL gates. The ping itself is exercised by `npm run keep-alive`
 * against local Docker; these tests lock the refusals that matter if someone
 * pastes the wrong connection string into the GitHub secret.
 *
 *   npx tsx --test src/lib/keep-alive/keep-alive.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  KeepAliveError,
  assertKeepAliveUrl,
} from "../../../scripts/supabase-keep-alive";

describe("supabase keep-alive URL gates", () => {
  it("accepts an app_user connection string", () => {
    assert.doesNotThrow(() =>
      assertKeepAliveUrl(
        "postgresql://app_user:devonly_not_a_secret@localhost:5435/funeral_suite",
      ),
    );
  });

  it("refuses a URL that looks like Supabase service_role", () => {
    assert.throws(
      () =>
        assertKeepAliveUrl(
          "postgresql://postgres.abc:service_role-key@aws-0-eu.pooler.supabase.com:6543/postgres",
        ),
      (error: unknown) => {
        assert.ok(error instanceof KeepAliveError);
        assert.match(error.message, /service_role/);
        return true;
      },
    );
  });

  it("refuses app_migrator", () => {
    assert.throws(
      () =>
        assertKeepAliveUrl(
          "postgresql://app_migrator:devonly_not_a_secret@localhost:5435/funeral_suite",
        ),
      (error: unknown) => {
        assert.ok(error instanceof KeepAliveError);
        assert.match(error.message, /app_migrator/);
        return true;
      },
    );
  });
});
