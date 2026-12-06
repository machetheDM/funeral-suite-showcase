-- Paying a premium from the member's app, as an option each parlour's
-- owner switches on (owner's decision, 17 November 2026; docs/PLAN.md §4,
-- "Paying the premium from the member's app").
--
-- WHAT THIS MAKES
--
--   PaymentSettings   one row per parlour: which licensed payment provider
--                     its own merchant account is with, that account's id
--                     at the provider, and whether members may pay from the
--                     app. Off until the owner switches it on.
--   AppPayment        a member setting out to pay one month from their
--                     phone: the month, the amount, and the merchant
--                     account the money was sent to. Its id is the
--                     reference the provider hands back.
--   AppPaymentNotice  what the provider told us happened to it: PAID,
--                     FAILED or REVERSED, once each, with the provider's
--                     own reference. A PAID notice names the premium it
--                     recorded; a REVERSED one names the refund.
--
-- THE LINE THAT DOES NOT MOVE
--
-- We never hold money (AGENTS.md, refusal 3). Nothing here is a balance,
-- a wallet or an account of ours. The member's browser leaves for the
-- provider's own page with the parlour's merchant account named on it, the
-- provider settles into the parlour's bank, and what lands here is the
-- provider's signed word of what happened, recorded as premium events like
-- any other receipt. A card number never reaches this database.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. Members pay from the app only in a parlour whose owner switched it
--      on, and it can be on only while a merchant account is connected.
--   2. The DEMONSTRATION provider, which moves no money, is for a DEMO or
--      TRIAL parlour and never a LIVE one. No real provider is named yet:
--      one is added to the enum, with its own adapter, when it is chosen
--      (docs/PLAN.md §8).
--   3. A payment is started from a phone signed in now, in a parlour whose
--      member app is open, with the payment option on, to the merchant
--      account connected at that moment.
--   4. What was started and what the provider said are never changed and
--      never deleted. A failure or a reversal is a notice of its own, never
--      an edit; a reversal follows a payment, and each outcome is recorded
--      once however many times the provider sends it.
--
-- Handwritten. New tables go through app_secure_tenant_table.

CREATE TYPE "PaymentProvider" AS ENUM ('DEMONSTRATION');
CREATE TYPE "AppPaymentOutcome" AS ENUM ('PAID', 'FAILED', 'REVERSED');

-- ---------------------------------------------------------------------------
-- PaymentSettings
-- ---------------------------------------------------------------------------

CREATE TABLE "PaymentSettings" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "provider" "PaymentProvider",
    "merchantAccount" TEXT,
    "connectedAt" TIMESTAMP(3),
    "connectedByUserId" UUID,
    "memberPaymentsOn" BOOLEAN NOT NULL DEFAULT false,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedByUserId" UUID NOT NULL,

    CONSTRAINT "PaymentSettings_pkey" PRIMARY KEY ("id"),
    -- Connected is all four together, or none of them.
    CONSTRAINT "PaymentSettings_connected_whole" CHECK (
      ("provider" IS NULL) = ("merchantAccount" IS NULL)
      AND ("provider" IS NULL) = ("connectedAt" IS NULL)
      AND ("provider" IS NULL) = ("connectedByUserId" IS NULL)
    ),
    -- Rule 1.
    CONSTRAINT "PaymentSettings_on_needs_an_account" CHECK (
      NOT "memberPaymentsOn" OR "merchantAccount" IS NOT NULL
    ),
    CONSTRAINT "PaymentSettings_account_bounded" CHECK (
      "merchantAccount" IS NULL OR "merchantAccount" ~ '^[A-Za-z0-9._-]{1,64}$'
    )
);

CREATE UNIQUE INDEX "PaymentSettings_tenantId_key" ON "PaymentSettings"("tenantId");
CREATE INDEX "PaymentSettings_tenantId_idx" ON "PaymentSettings"("tenantId");

ALTER TABLE "PaymentSettings"
  ADD CONSTRAINT "PaymentSettings_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentSettings"
  ADD CONSTRAINT "PaymentSettings_connectedByUserId_fkey"
  FOREIGN KEY ("connectedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentSettings"
  ADD CONSTRAINT "PaymentSettings_changedByUserId_fkey"
  FOREIGN KEY ("changedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 2, and the database's own clock on every change.
CREATE FUNCTION app_payment_settings_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."provider" = 'DEMONSTRATION' AND EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'LIVE'
  ) THEN
    RAISE EXCEPTION 'The demonstration provider moves no money. A live parlour connects its own merchant account with a licensed provider.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."changedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "PaymentSettings_guard"
  BEFORE INSERT OR UPDATE ON "PaymentSettings"
  FOR EACH ROW EXECUTE FUNCTION app_payment_settings_guard();

SELECT app_secure_tenant_table('PaymentSettings');
-- Switched off, never removed: who switched it, and when, stays answerable.
REVOKE DELETE ON "PaymentSettings" FROM app_user;

-- ---------------------------------------------------------------------------
-- AppPayment
-- ---------------------------------------------------------------------------

CREATE TABLE "AppPayment" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "merchantAccount" TEXT NOT NULL,
    "startedOnDeviceId" UUID NOT NULL,
    "startedInSessionId" UUID NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppPayment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AppPayment_amount_positive" CHECK ("amountCents" > 0),
    CONSTRAINT "AppPayment_period_month" CHECK ("period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

CREATE INDEX "AppPayment_tenantId_idx" ON "AppPayment"("tenantId");
CREATE INDEX "AppPayment_tenantId_memberId_startedAt_idx" ON "AppPayment"("tenantId", "memberId", "startedAt");
CREATE UNIQUE INDEX "AppPayment_tenantId_id_key" ON "AppPayment"("tenantId", "id");

ALTER TABLE "AppPayment"
  ADD CONSTRAINT "AppPayment_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AppPayment"
  ADD CONSTRAINT "AppPayment_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AppPayment"
  ADD CONSTRAINT "AppPayment_tenantId_memberId_startedOnDeviceId_startedInSe_fkey"
  FOREIGN KEY ("tenantId", "memberId", "startedOnDeviceId", "startedInSessionId")
  REFERENCES "MemberSession"("tenantId", "memberId", "deviceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 3. The member's row is key-share locked so ten taps in a second
-- cannot all pass the count.
CREATE FUNCTION app_app_payment_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NOT app_member_app_open(NEW."tenantId") THEN
    RAISE EXCEPTION 'The member app is closed for this parlour. Nothing is paid from it.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "PaymentSettings"
     WHERE "tenantId" = NEW."tenantId" AND "memberPaymentsOn"
       AND "provider" = NEW."provider" AND "merchantAccount" = NEW."merchantAccount"
  ) THEN
    RAISE EXCEPTION 'This parlour does not take payments from the app. Nothing is started.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM "MemberSession" s
      JOIN "MemberDevice" d
        ON d."tenantId" = s."tenantId" AND d."memberId" = s."memberId" AND d."id" = s."deviceId"
     WHERE s."tenantId" = NEW."tenantId" AND s."memberId" = NEW."memberId"
       AND s."deviceId" = NEW."startedOnDeviceId" AND s."id" = NEW."startedInSessionId"
       AND s."revokedAt" IS NULL AND s."expiresAt" > app_now_utc()
       AND d."revokedAt" IS NULL AND d."expiresAt" > app_now_utc()
  ) THEN
    RAISE EXCEPTION 'A payment is started from a phone that is signed in now, and from no other.'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM "Member"
    WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId"
    FOR KEY SHARE;
  IF (
    SELECT count(*) FROM "AppPayment"
     WHERE "tenantId" = NEW."tenantId" AND "memberId" = NEW."memberId"
       AND "startedAt" > app_now_utc() - interval '1 day'
  ) >= 10 THEN
    RAISE EXCEPTION 'Ten payments a day is the most a phone may start. Call the parlour.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."startedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "AppPayment_guard"
  BEFORE INSERT ON "AppPayment"
  FOR EACH ROW EXECUTE FUNCTION app_app_payment_guard();

SELECT app_secure_tenant_table('AppPayment');
-- Rule 4.
REVOKE UPDATE, DELETE ON "AppPayment" FROM app_user;

-- ---------------------------------------------------------------------------
-- AppPaymentNotice
-- ---------------------------------------------------------------------------

CREATE TABLE "AppPaymentNotice" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "appPaymentId" UUID NOT NULL,
    "outcome" "AppPaymentOutcome" NOT NULL,
    "providerReference" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "method" "PaymentMethod",
    "premiumEventId" UUID,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppPaymentNotice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AppPaymentNotice_amount_positive" CHECK ("amountCents" > 0),
    CONSTRAINT "AppPaymentNotice_reference_bounded" CHECK (
      length(btrim("providerReference")) > 0 AND length("providerReference") <= 100
    ),
    -- Money that moved names the premium event it is in the book as.
    -- A failure moved nothing and names none.
    CONSTRAINT "AppPaymentNotice_premium_fits_outcome" CHECK (
      ("outcome" = 'FAILED') = ("premiumEventId" IS NULL)
    )
);

CREATE INDEX "AppPaymentNotice_tenantId_idx" ON "AppPaymentNotice"("tenantId");
-- Rule 4: once each, however many times the provider sends it.
CREATE UNIQUE INDEX "AppPaymentNotice_once_per_outcome"
  ON "AppPaymentNotice"("tenantId", "appPaymentId", "outcome");
CREATE UNIQUE INDEX "AppPaymentNotice_premiumEventId_key" ON "AppPaymentNotice"("premiumEventId");

ALTER TABLE "AppPaymentNotice"
  ADD CONSTRAINT "AppPaymentNotice_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AppPaymentNotice"
  ADD CONSTRAINT "AppPaymentNotice_tenantId_appPaymentId_fkey"
  FOREIGN KEY ("tenantId", "appPaymentId") REFERENCES "AppPayment"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AppPaymentNotice"
  ADD CONSTRAINT "AppPaymentNotice_premiumEventId_fkey"
  FOREIGN KEY ("premiumEventId") REFERENCES "PremiumEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 4: a reversal follows a payment, and neither follows a failure. Two
-- notices for one payment arriving together are kept apart by the
-- application's lock on the payment (src/lib/payments/notice.ts) and, for
-- the same outcome, by the unique index above: AppPayment is not locked
-- here, because app_user holds no UPDATE on it and a row lock needs one. The
-- premium a notice names is this member's, for this month, of the kind the
-- outcome says, recorded by nobody on the staff.
CREATE FUNCTION app_app_payment_notice_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  started record;
  premium record;
BEGIN
  SELECT "memberId", "period" INTO started
    FROM "AppPayment" WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."appPaymentId";
  IF NEW."outcome" = 'REVERSED' AND NOT EXISTS (
    SELECT 1 FROM "AppPaymentNotice"
     WHERE "tenantId" = NEW."tenantId" AND "appPaymentId" = NEW."appPaymentId" AND "outcome" = 'PAID'
  ) THEN
    RAISE EXCEPTION 'Only a payment that was made can be reversed.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "AppPaymentNotice"
     WHERE "tenantId" = NEW."tenantId" AND "appPaymentId" = NEW."appPaymentId"
       AND (("outcome" = 'FAILED' AND NEW."outcome" <> 'FAILED')
         OR ("outcome" <> 'FAILED' AND NEW."outcome" = 'FAILED'))
  ) THEN
    RAISE EXCEPTION 'A payment either failed or was made, never both.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."premiumEventId" IS NOT NULL THEN
    SELECT "memberId", "period", "kind", "recordedByUserId", "amountCents" INTO premium
      FROM "PremiumEvent" WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."premiumEventId";
    IF premium IS NULL
       OR premium."memberId" <> started."memberId"
       OR premium."period" <> started."period"
       OR premium."amountCents" <> NEW."amountCents"
       OR premium."recordedByUserId" IS NOT NULL
       OR premium."kind" <> (CASE NEW."outcome" WHEN 'PAID' THEN 'RECEIVED' ELSE 'REFUNDED' END)::"PremiumKind" THEN
      RAISE EXCEPTION 'A notice names the premium it recorded: this member''s, this month, this amount, of its own kind.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW."receivedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "AppPaymentNotice_guard"
  BEFORE INSERT ON "AppPaymentNotice"
  FOR EACH ROW EXECUTE FUNCTION app_app_payment_notice_guard();

SELECT app_secure_tenant_table('AppPaymentNotice');
REVOKE UPDATE, DELETE ON "AppPaymentNotice" FROM app_user;
