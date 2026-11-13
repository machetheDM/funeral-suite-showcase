-- Phase 2: certificates, claims, monthly statements.
--
-- A certificate freezes who was on cover when it was printed. The QR
-- carries a token. Checking it happens before any tenant context exists,
-- so the lookup is a postgres-owned SECURITY DEFINER function that returns
-- one snapshot, the same shape of exception as login. Widening it is the
-- boundary failing open.
--
-- A claim is not decided by this software. decidedByUserId, decidedAt and
-- basis are written together, by a person. slaDueAt is the clock the
-- parlour set when they opened it.
--
-- A statement freezes one month's premium events. A receipt recorded
-- afterwards does not rewrite the paper already handed over.

CREATE TYPE "ClaimStatus" AS ENUM (
    'OPEN',
    'APPROVED',
    'DECLINED'
);

CREATE TABLE "Claim" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "caseId" UUID,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "slaDueAt" TIMESTAMP(3) NOT NULL,
    "status" "ClaimStatus" NOT NULL DEFAULT 'OPEN',
    "decidedAt" TIMESTAMP(3),
    "decidedByUserId" UUID,
    "basis" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Claim_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Claim_decision_complete" CHECK (
        ("status" = 'OPEN' AND "decidedAt" IS NULL AND "decidedByUserId" IS NULL AND "basis" IS NULL)
        OR
        ("status" <> 'OPEN' AND "decidedAt" IS NOT NULL AND "decidedByUserId" IS NOT NULL AND length(btrim("basis")) > 0)
    )
);

CREATE INDEX "Claim_tenantId_idx" ON "Claim"("tenantId");
CREATE INDEX "Claim_tenantId_memberId_idx" ON "Claim"("tenantId", "memberId");
CREATE INDEX "Claim_tenantId_caseId_idx" ON "Claim"("tenantId", "caseId");

ALTER TABLE "Claim"
  ADD CONSTRAINT "Claim_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Claim"
  ADD CONSTRAINT "Claim_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Claim"
  ADD CONSTRAINT "Claim_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Claim"
  ADD CONSTRAINT "Claim_decidedByUserId_fkey"
  FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "Certificate" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedByUserId" UUID,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "Certificate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Certificate_token_key" ON "Certificate"("token");
CREATE INDEX "Certificate_tenantId_idx" ON "Certificate"("tenantId");
CREATE INDEX "Certificate_tenantId_memberId_idx" ON "Certificate"("tenantId", "memberId");

ALTER TABLE "Certificate"
  ADD CONSTRAINT "Certificate_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Certificate"
  ADD CONSTRAINT "Certificate_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Certificate"
  ADD CONSTRAINT "Certificate_issuedByUserId_fkey"
  FOREIGN KEY ("issuedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "MemberStatement" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedByUserId" UUID,

    CONSTRAINT "MemberStatement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberStatement_period_month" CHECK ("period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

CREATE INDEX "MemberStatement_tenantId_idx" ON "MemberStatement"("tenantId");
CREATE INDEX "MemberStatement_tenantId_memberId_idx" ON "MemberStatement"("tenantId", "memberId");

ALTER TABLE "MemberStatement"
  ADD CONSTRAINT "MemberStatement_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberStatement"
  ADD CONSTRAINT "MemberStatement_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberStatement"
  ADD CONSTRAINT "MemberStatement_issuedByUserId_fkey"
  FOREIGN KEY ("issuedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Claim');
SELECT app_secure_tenant_table('Certificate');
SELECT app_secure_tenant_table('MemberStatement');

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_certificate_for_verify(p_token text)
  RETURNS TABLE (
    snapshot jsonb,
    "issuedAt" timestamp,
    "revokedAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT c.snapshot, c."issuedAt", c."revokedAt"
    FROM "Certificate" c
    WHERE c.token = p_token
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a certificate QR: one token in, at most one frozen snapshot out, before any tenant context exists. The caller has the paper and no account. Owned by postgres because FORCE RLS means an app_migrator-owned definer sees nothing. Returns the snapshot already printed, not the live book. Widening it is the boundary failing open.'
);
