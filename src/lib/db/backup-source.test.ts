import { strict as assert } from "node:assert";
import { test } from "node:test";
import { backupSource } from "./backup-source";

const POOLER = "aws-1-eu-west-1.pooler.supabase.com:5432/postgres";

test("node-postgres's no-verify becomes libpq's require, which also encrypts without verifying", () => {
  const source = backupSource(`postgresql://postgres.abc:pw@${POOLER}?sslmode=no-verify`);
  assert.ok("url" in source);
  assert.equal(new URL(source.url).searchParams.get("sslmode"), "require");
});

test("Prisma's schema parameter is dropped, because libpq refuses parameters it does not know", () => {
  const source = backupSource(`postgresql://postgres.abc:pw@${POOLER}?schema=public&sslmode=verify-full`);
  assert.ok("url" in source);
  const params = new URL(source.url).searchParams;
  assert.equal(params.get("schema"), null);
  assert.equal(params.get("sslmode"), "verify-full");
});

test("a string with no sslmode still encrypts", () => {
  const source = backupSource(`postgresql://postgres.abc:pw@${POOLER}`);
  assert.ok("url" in source);
  assert.equal(new URL(source.url).searchParams.get("sslmode"), "require");
});

test("app_user is refused, because row-level security would leave its backup short of rows", () => {
  const source = backupSource(`postgresql://app_user.abc:pw@${POOLER}?sslmode=no-verify`);
  assert.ok("refused" in source);
  assert.match(source.refused, /row-level security/);
});

test("app_migrator is refused for the same reason, since the boundary is forced on the owner too", () => {
  assert.ok("refused" in backupSource(`postgresql://app_migrator:pw@localhost:5432/funeral_suite`));
});

test("service_role is refused", () => {
  assert.ok("refused" in backupSource(`postgresql://service_role:pw@${POOLER}`));
});

test("something that is not a Postgres connection string is refused without echoing it", () => {
  const source = backupSource("https://example.com/secret-token");
  assert.ok("refused" in source);
  assert.doesNotMatch(source.refused, /secret-token/);
});
