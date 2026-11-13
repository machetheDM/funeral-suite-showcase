-- The parlour's waiting period, in days. Null means they have not set one.
-- A claim screen may show whether cover is still inside that period.
-- The column is not a decision. Approving or declining stays a person.

ALTER TABLE "TenantBranding"
  ADD COLUMN "waitingPeriodDays" INTEGER;

ALTER TABLE "TenantBranding"
  ADD CONSTRAINT "TenantBranding_waitingPeriodDays_nonnegative"
  CHECK ("waitingPeriodDays" IS NULL OR "waitingPeriodDays" >= 0);

ALTER TABLE "Member"
  ADD COLUMN "coverStartedOn" DATE;
