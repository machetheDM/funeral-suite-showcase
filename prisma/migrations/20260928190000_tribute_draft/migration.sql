-- Tribute words for a programme. A draft is not printed. Approval
-- records the person who accepted the wording. No model sets APPROVED.

CREATE TYPE "TributeStatus" AS ENUM (
    'DRAFT',
    'APPROVED'
);

CREATE TABLE "TributeDraft" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "status" "TributeStatus" NOT NULL DEFAULT 'DRAFT',
    "approvedByUserId" UUID,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TributeDraft_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TributeDraft_body_present" CHECK (length(btrim("body")) > 0),
    CONSTRAINT "TributeDraft_approval_shape" CHECK (
        ("status" = 'DRAFT' AND "approvedAt" IS NULL AND "approvedByUserId" IS NULL)
        OR ("status" = 'APPROVED' AND "approvedAt" IS NOT NULL AND "approvedByUserId" IS NOT NULL)
    )
);

CREATE INDEX "TributeDraft_tenantId_idx" ON "TributeDraft"("tenantId");
CREATE INDEX "TributeDraft_tenantId_caseId_idx" ON "TributeDraft"("tenantId", "caseId");

ALTER TABLE "TributeDraft"
  ADD CONSTRAINT "TributeDraft_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TributeDraft"
  ADD CONSTRAINT "TributeDraft_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TributeDraft"
  ADD CONSTRAINT "TributeDraft_approvedByUserId_fkey"
  FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('TributeDraft');
