-- A person asked to be reminded of one funeral's anniversary.
-- The row is that permission. It is not the informant's phone and not
-- marketing consent. Withdrawing keeps the row and takes them off the list.
-- Nothing here sends a message.
-- Handwritten. New tenant tables go through app_secure_tenant_table.

CREATE TABLE "AnniversaryOptIn" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "caseId" UUID NOT NULL,
  "fullName" TEXT NOT NULL,
  "phone" TEXT,
  "monthDay" TEXT NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "recordedByUserId" UUID,
  "withdrawnAt" TIMESTAMP(3),
  CONSTRAINT "AnniversaryOptIn_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AnniversaryOptIn_name_present" CHECK (length(btrim("fullName")) > 0),
  CONSTRAINT "AnniversaryOptIn_phone_present" CHECK ("phone" IS NULL OR length(btrim("phone")) > 0),
  CONSTRAINT "AnniversaryOptIn_month_day" CHECK (
    "monthDay" ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
    AND "monthDay" !~ '^(02-30|02-31|04-31|06-31|09-31|11-31)$'
  )
);

CREATE INDEX "AnniversaryOptIn_tenantId_idx" ON "AnniversaryOptIn"("tenantId");
CREATE INDEX "AnniversaryOptIn_tenantId_caseId_idx" ON "AnniversaryOptIn"("tenantId", "caseId");
CREATE INDEX "AnniversaryOptIn_tenantId_monthDay_idx" ON "AnniversaryOptIn"("tenantId", "monthDay");

ALTER TABLE "AnniversaryOptIn"
  ADD CONSTRAINT "AnniversaryOptIn_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AnniversaryOptIn"
  ADD CONSTRAINT "AnniversaryOptIn_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AnniversaryOptIn"
  ADD CONSTRAINT "AnniversaryOptIn_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('AnniversaryOptIn');
