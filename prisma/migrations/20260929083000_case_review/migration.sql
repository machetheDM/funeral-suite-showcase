-- Words the family already gave, written by a person after the service.
-- The row stays on the case. It is not a family-page field. A referral
-- phone without a name is refused: a number on its own is not a person
-- who asked to be contacted. The informant's number is not copied here.
-- Handwritten. New tenant tables go through app_secure_tenant_table.

CREATE TABLE "CaseReview" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "caseId" UUID NOT NULL,
  "body" TEXT NOT NULL,
  "referralName" TEXT,
  "referralPhone" TEXT,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "recordedByUserId" UUID,
  CONSTRAINT "CaseReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CaseReview_body_present" CHECK (length(btrim("body")) > 0),
  CONSTRAINT "CaseReview_referral_name_present" CHECK (
    "referralName" IS NULL OR length(btrim("referralName")) > 0
  ),
  CONSTRAINT "CaseReview_referral_phone_present" CHECK (
    "referralPhone" IS NULL OR length(btrim("referralPhone")) > 0
  ),
  CONSTRAINT "CaseReview_referral_phone_has_name" CHECK (
    "referralPhone" IS NULL OR "referralName" IS NOT NULL
  )
);

CREATE INDEX "CaseReview_tenantId_idx" ON "CaseReview"("tenantId");
CREATE INDEX "CaseReview_tenantId_caseId_idx" ON "CaseReview"("tenantId", "caseId");

ALTER TABLE "CaseReview"
  ADD CONSTRAINT "CaseReview_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CaseReview"
  ADD CONSTRAINT "CaseReview_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CaseReview"
  ADD CONSTRAINT "CaseReview_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('CaseReview');
