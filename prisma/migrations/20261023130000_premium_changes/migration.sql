-- Changing a member's premium, from a month (docs/PLAN.md §4, milestone 3,
-- "Not built: changing a member's premium: what is due is that one figure
-- for every month since they joined, so changing it would change what
-- every past month owed").
--
-- Member."monthlyPremiumCents" stays the figure owed now, and every page
-- that reads it keeps reading it. What changes is that it can no longer be
-- typed over. A change is a row here, from the parlour month it is
-- recorded in and no earlier, with the figure it replaced, in a person's
-- name, at the database's time; writing the row is what moves the figure.
-- A month before the change still owes what it owed then: whoever works
-- out a past month reads the earliest later change's previousCents
-- (src/lib/book-position.ts, premiumOwedFor). Same rule as money and
-- stock: the events are recorded, the figure is derived from them.
--
-- From this month, not a later one. A change dated ahead would need
-- something to move the figure on the day; nothing here runs on a timer.
-- The office records an increase in the month it starts.
--
-- Why it was: the reason is the office's words and goes in the audit trail
-- with the change, not on this row, which the member's own phone reads.

CREATE TABLE "PremiumChange" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    -- "YYYY-MM", the parlour month the new figure is owed from.
    "fromPeriod" TEXT NOT NULL,
    -- Set by the database from the member's row, never by the caller.
    "previousCents" INTEGER NOT NULL DEFAULT 0,
    "amountCents" INTEGER NOT NULL,
    "recordedByUserId" UUID NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PremiumChange_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PremiumChange_period_shape" CHECK ("fromPeriod" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "PremiumChange_amount_positive" CHECK ("amountCents" > 0),
    CONSTRAINT "PremiumChange_previous_nonnegative" CHECK ("previousCents" >= 0),
    CONSTRAINT "PremiumChange_changes_something" CHECK ("amountCents" <> "previousCents")
);

CREATE INDEX "PremiumChange_tenantId_idx" ON "PremiumChange"("tenantId");
CREATE INDEX "PremiumChange_tenantId_memberId_fromPeriod_idx" ON "PremiumChange"("tenantId", "memberId", "fromPeriod");

ALTER TABLE "PremiumChange"
  ADD CONSTRAINT "PremiumChange_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PremiumChange"
  ADD CONSTRAINT "PremiumChange_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PremiumChange"
  ADD CONSTRAINT "PremiumChange_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('PremiumChange');
-- A member's own phone reads their changes, to say what each past month owed.
SELECT app_secure_member_table('PremiumChange', 'memberId');

-- What was changed stays as it was changed. A mistake is put right with
-- another change, so the record says both.
REVOKE UPDATE, DELETE ON "PremiumChange" FROM app_user;

-- Writing a change moves the member's figure, from the member's own row.
CREATE FUNCTION app_premium_change_applies() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  m record;
  this_month text;
BEGIN
  this_month := to_char(now() AT TIME ZONE 'Africa/Johannesburg', 'YYYY-MM');
  IF NEW."fromPeriod" <> this_month THEN
    RAISE EXCEPTION 'A premium changes from this month, %. A month already owed keeps what it owed, and nothing here changes it later by itself.', this_month;
  END IF;
  -- FOR UPDATE: two changes at once queue, and the second records the
  -- figure the first one left.
  SELECT "monthlyPremiumCents" INTO m
  FROM "Member"
  WHERE "id" = NEW."memberId" AND "tenantId" = NEW."tenantId"
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A premium change names a member of its own parlour.';
  END IF;
  IF m."monthlyPremiumCents" = NEW."amountCents" THEN
    RAISE EXCEPTION 'That is already their premium.';
  END IF;
  NEW."previousCents" := m."monthlyPremiumCents";
  NEW."recordedAt" := app_now_utc();
  UPDATE "Member" SET "monthlyPremiumCents" = NEW."amountCents"
  WHERE "id" = NEW."memberId" AND "tenantId" = NEW."tenantId";
  RETURN NEW;
END;
$$;

CREATE TRIGGER "PremiumChange_applies"
  BEFORE INSERT ON "PremiumChange"
  FOR EACH ROW EXECUTE FUNCTION app_premium_change_applies();

-- The figure moves only from inside that trigger (depth 2), or as the
-- operator, who sets up fixtures and the demo's book before any change
-- exists. Enrolment sets it on INSERT, which this does not ask about.
CREATE FUNCTION app_member_premium_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."monthlyPremiumCents" IS DISTINCT FROM OLD."monthlyPremiumCents"
     AND pg_trigger_depth() < 2
     AND current_user <> 'app_migrator' THEN
    RAISE EXCEPTION 'A premium changes only with a premium change, from a month, in a person''s name.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Member_premium_guard"
  BEFORE UPDATE ON "Member"
  FOR EACH ROW EXECUTE FUNCTION app_member_premium_guard();
