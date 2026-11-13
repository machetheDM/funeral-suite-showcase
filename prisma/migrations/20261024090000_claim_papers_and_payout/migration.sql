-- A claim's papers, and what was paid out on it (docs/PLAN.md §3, "Claims:
-- intake, required documents, SLA clock, payout record — decided by a named
-- human, always").
--
-- Papers. Each one the office has in hand is a row: which paper, in whose
-- name, at the database's time. The list of kinds is the papers a funeral
-- claim usually needs. Which of them this parlour or its underwriter
-- insists on is their rule, so the page says what is not yet in and never
-- what that means for the claim. A paper ticked by mistake may be taken
-- off while the claim is open; the audit trail keeps both. Once a person
-- has decided, the papers stay as they were when the decision was made,
-- because that is what the decision was made on.
--
-- Payout. We never hold money (AGENTS.md, refusal 3). The payment provider
-- pays the family from the parlour's own account, and this row is the
-- office's record of that: how much, to whom, on which day, and the
-- provider's reference, in a person's name. One per claim, only on an
-- approved claim, never rewritten. A wrong entry is a matter for the
-- parlour's books and the provider, not an UPDATE here.

CREATE TYPE "ClaimPaperKind" AS ENUM (
    'DEATH_CERTIFICATE',
    'NOTICE_OF_DEATH',
    'DECEASED_ID',
    'CLAIMANT_ID',
    'BANK_CONFIRMATION'
);

-- The composite foreign keys below name a claim of the same parlour.
CREATE UNIQUE INDEX "Claim_tenantId_id_key" ON "Claim"("tenantId", "id");

CREATE TABLE "ClaimPaper" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "claimId" UUID NOT NULL,
    "kind" "ClaimPaperKind" NOT NULL,
    "receivedByUserId" UUID NOT NULL,
    -- Set by the database's own clock.
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClaimPaper_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ClaimPaper_tenantId_idx" ON "ClaimPaper"("tenantId");
-- One tick per paper per claim.
CREATE UNIQUE INDEX "ClaimPaper_tenantId_claimId_kind_key" ON "ClaimPaper"("tenantId", "claimId", "kind");

ALTER TABLE "ClaimPaper"
  ADD CONSTRAINT "ClaimPaper_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClaimPaper"
  ADD CONSTRAINT "ClaimPaper_tenantId_claimId_fkey"
  FOREIGN KEY ("tenantId", "claimId") REFERENCES "Claim"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClaimPaper"
  ADD CONSTRAINT "ClaimPaper_receivedByUserId_fkey"
  FOREIGN KEY ("receivedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ClaimPaper');

-- A tick is never edited: it is taken off and ticked again.
REVOKE UPDATE ON "ClaimPaper" FROM app_user;

CREATE TABLE "ClaimPayout" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "claimId" UUID NOT NULL,
    "amountCents" INTEGER NOT NULL,
    -- Who the provider paid, as the office recorded it.
    "paidTo" TEXT NOT NULL,
    -- The parlour day the provider paid, from the provider's confirmation.
    "paidOn" DATE NOT NULL,
    -- The provider's own reference for the payment.
    "providerReference" TEXT NOT NULL,
    "recordedByUserId" UUID NOT NULL,
    -- Set by the database's own clock.
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClaimPayout_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ClaimPayout_amount_positive" CHECK ("amountCents" > 0),
    CONSTRAINT "ClaimPayout_paid_to_named" CHECK (length(btrim("paidTo")) BETWEEN 1 AND 200),
    CONSTRAINT "ClaimPayout_reference_given" CHECK (length(btrim("providerReference")) BETWEEN 1 AND 100)
);

CREATE INDEX "ClaimPayout_tenantId_idx" ON "ClaimPayout"("tenantId");
-- One payout per claim.
CREATE UNIQUE INDEX "ClaimPayout_tenantId_claimId_key" ON "ClaimPayout"("tenantId", "claimId");

ALTER TABLE "ClaimPayout"
  ADD CONSTRAINT "ClaimPayout_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClaimPayout"
  ADD CONSTRAINT "ClaimPayout_tenantId_claimId_fkey"
  FOREIGN KEY ("tenantId", "claimId") REFERENCES "Claim"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClaimPayout"
  ADD CONSTRAINT "ClaimPayout_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ClaimPayout');

-- What was paid stays as it was recorded.
REVOKE UPDATE, DELETE ON "ClaimPayout" FROM app_user;

-- Papers move only while a person has not yet decided. FOR SHARE: a
-- decision being written at the same moment waits for this tick, or this
-- tick waits for it and is then refused.
CREATE FUNCTION app_claim_paper_while_open() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  row_tenant uuid;
  row_claim uuid;
  claim_status "ClaimStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_tenant := OLD."tenantId";
    row_claim := OLD."claimId";
  ELSE
    row_tenant := NEW."tenantId";
    row_claim := NEW."claimId";
  END IF;
  SELECT "status" INTO claim_status
  FROM "Claim"
  WHERE "id" = row_claim AND "tenantId" = row_tenant
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A claim''s paper names a claim of its own parlour.';
  END IF;
  IF claim_status <> 'OPEN' AND current_user <> 'app_migrator' THEN
    RAISE EXCEPTION 'This claim has a decision. Its papers stay as they were when it was decided.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  NEW."receivedAt" := app_now_utc();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ClaimPaper_while_open"
  BEFORE INSERT OR DELETE ON "ClaimPaper"
  FOR EACH ROW EXECUTE FUNCTION app_claim_paper_while_open();

-- A payout follows an approval by a person, and is not dated ahead.
CREATE FUNCTION app_claim_payout_on_approved() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  claim_status "ClaimStatus";
  today date;
BEGIN
  SELECT "status" INTO claim_status
  FROM "Claim"
  WHERE "id" = NEW."claimId" AND "tenantId" = NEW."tenantId"
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A payout names a claim of its own parlour.';
  END IF;
  IF claim_status <> 'APPROVED' THEN
    RAISE EXCEPTION 'A payout is recorded only on a claim a person approved.';
  END IF;
  today := (now() AT TIME ZONE 'Africa/Johannesburg')::date;
  IF NEW."paidOn" > today THEN
    RAISE EXCEPTION 'A payout is recorded once the provider has paid, not before.';
  END IF;
  NEW."paidTo" := btrim(NEW."paidTo");
  NEW."providerReference" := btrim(NEW."providerReference");
  NEW."recordedAt" := app_now_utc();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ClaimPayout_on_approved"
  BEFORE INSERT ON "ClaimPayout"
  FOR EACH ROW EXECUTE FUNCTION app_claim_payout_on_approved();
