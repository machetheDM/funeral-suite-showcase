-- Member messages: the groundwork (docs/PLAN.md §4, later slice of Phase 2).
--
-- A reminder when a premium has been missed, and a confirmation when one is
-- recorded, by SMS or WhatsApp. This migration is everything that can exist
-- before a sender does: the number a member gave and what they agreed to,
-- the parlour's wording, the up-to-five workers who stand in for members in
-- a demonstration, and a row for every message.
--
-- NOTHING HERE SENDS. No provider is connected. A message that is ready is
-- stored as WAITING, which means exactly that: written, addressed, not sent.
--
-- Three things are enforced here rather than in application code, because
-- each is a way a real person gets a message they should not:
--
--   1. A DEMO parlour can never be switched to LIVE. Its members are
--      fictional and their numbers must never be dialled.
--   2. A demonstration message is always addressed to a stand-in. It cannot
--      carry a member's number.
--   3. No parlour has more than five stand-ins at once. Five workers is a
--      demonstration. Fifty is a way of messaging people who never agreed.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy.

-- ---------------------------------------------------------------------------
-- The number a member gave for messages about their cover, and their consent
-- ---------------------------------------------------------------------------
--
-- Not the informant's number on a case file and not a dependant's. Those are
-- different permissions (POPIA, AGENTS.md). Consent is kept per channel, with
-- when it was recorded and by whom, because "they agreed" is a claim somebody
-- will one day be asked to stand behind.

ALTER TABLE "Member"
  ADD COLUMN "messagePhone" TEXT,
  ADD COLUMN "smsConsent" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "whatsappConsent" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "messageConsentAt" TIMESTAMP(3),
  ADD COLUMN "messageConsentByUserId" UUID,
  -- Set when the member says stop. Consent is left as it was recorded, so
  -- the history still shows what they had agreed to before they stopped.
  ADD COLUMN "messagesStoppedAt" TIMESTAMP(3);

ALTER TABLE "Member"
  ADD CONSTRAINT "Member_messagePhone_present"
  CHECK ("messagePhone" IS NULL OR length(btrim("messagePhone")) > 0);

-- Agreeing to be messaged on a number nobody wrote down is not consent to
-- anything.
ALTER TABLE "Member"
  ADD CONSTRAINT "Member_consent_needs_a_number"
  CHECK (("smsConsent" = false AND "whatsappConsent" = false) OR "messagePhone" IS NOT NULL);

ALTER TABLE "Member"
  ADD CONSTRAINT "Member_messageConsentByUserId_fkey"
  FOREIGN KEY ("messageConsentByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

CREATE TYPE "MessageMode" AS ENUM ('OFF', 'DEMONSTRATION', 'LIVE');
CREATE TYPE "MessageKind" AS ENUM ('MISSED_PREMIUM', 'PREMIUM_RECEIVED');
CREATE TYPE "MessageChannel" AS ENUM ('WHATSAPP', 'SMS');
-- HELD     a person has to look first; `reason` says why
-- WAITING  written and addressed; no sender has taken it
-- SENT / DELIVERED / FAILED are for a sender to set. None exists yet.
CREATE TYPE "MessageStatus" AS ENUM ('HELD', 'WAITING', 'SENT', 'DELIVERED', 'FAILED');

-- ---------------------------------------------------------------------------
-- MessageSettings — one row per parlour
-- ---------------------------------------------------------------------------

CREATE TABLE "MessageSettings" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "mode" "MessageMode" NOT NULL DEFAULT 'OFF',
    -- The day of the month reminders for the month before go out.
    "reminderDay" INTEGER NOT NULL DEFAULT 5,
    -- The parlour's own words for how to pay it: its office, its bank, its
    -- debit order. Never a payment link of ours. We do not hold money.
    "howToPay" TEXT,
    -- A member with a claim opened this recently is held for a person.
    "holdDaysAfterClaim" INTEGER NOT NULL DEFAULT 30,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedByUserId" UUID,

    CONSTRAINT "MessageSettings_pkey" PRIMARY KEY ("id"),
    -- 29 to 31 do not exist in every month, and a reminder that skips
    -- February is one nobody notices is missing.
    CONSTRAINT "MessageSettings_reminderDay_in_month" CHECK ("reminderDay" BETWEEN 1 AND 28),
    CONSTRAINT "MessageSettings_holdDays_sane" CHECK ("holdDaysAfterClaim" BETWEEN 0 AND 365)
);

CREATE UNIQUE INDEX "MessageSettings_tenantId_key" ON "MessageSettings"("tenantId");

ALTER TABLE "MessageSettings"
  ADD CONSTRAINT "MessageSettings_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MessageSettings"
  ADD CONSTRAINT "MessageSettings_updatedByUserId_fkey"
  FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 1. Checked by the database so that no script, no seed and no later
-- screen can put a demo parlour live by forgetting an `if`.
CREATE FUNCTION app_message_settings_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."mode" = 'LIVE' AND EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'DEMO'
  ) THEN
    RAISE EXCEPTION 'A DEMO parlour cannot send live messages. Its members are not real people.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MessageSettings_demo_never_live"
  BEFORE INSERT OR UPDATE ON "MessageSettings"
  FOR EACH ROW EXECUTE FUNCTION app_message_settings_guard();

SELECT app_secure_tenant_table('MessageSettings');

-- ---------------------------------------------------------------------------
-- MessageTemplate — the parlour's own wording, one per kind
-- ---------------------------------------------------------------------------
--
-- A row exists only once a person has saved the wording. No row means the
-- parlour has not approved any, and nothing is prepared from a default.

CREATE TABLE "MessageTemplate" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "kind" "MessageKind" NOT NULL,
    "body" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedByUserId" UUID,

    CONSTRAINT "MessageTemplate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MessageTemplate_body_present" CHECK (length(btrim("body")) > 0)
);

CREATE UNIQUE INDEX "MessageTemplate_tenantId_kind_key" ON "MessageTemplate"("tenantId", "kind");
CREATE INDEX "MessageTemplate_tenantId_idx" ON "MessageTemplate"("tenantId");

ALTER TABLE "MessageTemplate"
  ADD CONSTRAINT "MessageTemplate_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MessageTemplate"
  ADD CONSTRAINT "MessageTemplate_approvedByUserId_fkey"
  FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('MessageTemplate');

-- ---------------------------------------------------------------------------
-- MessageStandIn — a worker who receives demonstration messages
-- ---------------------------------------------------------------------------
--
-- The row is that worker's agreement, on the number they gave. Removing them
-- sets removedAt: the messages they were sent still name who received them.

CREATE TABLE "MessageStandIn" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "channel" "MessageChannel" NOT NULL,
    -- Set when the stand-in is somebody who signs in, so the receipt for a
    -- premium they record can go to their own phone.
    "userId" UUID,
    "agreedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedByUserId" UUID,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "MessageStandIn_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MessageStandIn_name_present" CHECK (length(btrim("name")) > 0),
    CONSTRAINT "MessageStandIn_phone_present" CHECK (length(btrim("phone")) > 0)
);

CREATE INDEX "MessageStandIn_tenantId_idx" ON "MessageStandIn"("tenantId");
-- One number stands in once. Two rows for one phone would send it every
-- demonstration message twice.
CREATE UNIQUE INDEX "MessageStandIn_tenantId_phone_active_key"
  ON "MessageStandIn" ("tenantId", "phone")
  WHERE "removedAt" IS NULL;

ALTER TABLE "MessageStandIn"
  ADD CONSTRAINT "MessageStandIn_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MessageStandIn"
  ADD CONSTRAINT "MessageStandIn_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MessageStandIn"
  ADD CONSTRAINT "MessageStandIn_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 3. A CHECK cannot count rows, so this is a trigger. The advisory lock
-- is taken per parlour: without it, two requests adding the fifth and sixth
-- stand-in at the same moment would each count four and both be let in.
CREATE FUNCTION app_message_stand_in_limit() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  active integer;
BEGIN
  IF NEW."removedAt" IS NOT NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('MessageStandIn:' || NEW."tenantId"::text));
  SELECT count(*) INTO active
    FROM "MessageStandIn"
   WHERE "tenantId" = NEW."tenantId"
     AND "removedAt" IS NULL
     AND "id" <> NEW."id";
  IF active >= 5 THEN
    RAISE EXCEPTION 'A parlour has at most five demonstration stand-ins.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MessageStandIn_at_most_five"
  BEFORE INSERT OR UPDATE ON "MessageStandIn"
  FOR EACH ROW EXECUTE FUNCTION app_message_stand_in_limit();

SELECT app_secure_tenant_table('MessageStandIn');

-- ---------------------------------------------------------------------------
-- MemberMessage — one row per message, sent or not
-- ---------------------------------------------------------------------------
--
-- `body` is the words as they were worked out, frozen. A later change to the
-- template must not rewrite what a member was told.

CREATE TABLE "MemberMessage" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "kind" "MessageKind" NOT NULL,
    -- "YYYY-MM", the premium month the message is about.
    "period" TEXT NOT NULL,
    "channel" "MessageChannel",
    "toPhone" TEXT,
    "body" TEXT NOT NULL,
    "status" "MessageStatus" NOT NULL,
    -- Why it is held, or why a sender failed.
    "reason" TEXT,
    "demonstration" BOOLEAN NOT NULL,
    "standInId" UUID,
    "premiumEventId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" UUID,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "MemberMessage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberMessage_period_is_a_month" CHECK ("period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "MemberMessage_body_present" CHECK (length(btrim("body")) > 0),
    CONSTRAINT "MemberMessage_held_says_why" CHECK ("status" <> 'HELD' OR "reason" IS NOT NULL),
    -- Anything that could be sent has somewhere to go.
    CONSTRAINT "MemberMessage_addressed_unless_held"
      CHECK ("status" = 'HELD' OR ("toPhone" IS NOT NULL AND "channel" IS NOT NULL)),
    -- Rule 2, first half: a demonstration names its stand-in, and a live
    -- message has none.
    CONSTRAINT "MemberMessage_demonstration_has_stand_in"
      CHECK ("demonstration" = ("standInId" IS NOT NULL))
);

CREATE INDEX "MemberMessage_tenantId_idx" ON "MemberMessage"("tenantId");
CREATE INDEX "MemberMessage_tenantId_memberId_idx" ON "MemberMessage"("tenantId", "memberId");
CREATE INDEX "MemberMessage_tenantId_createdAt_idx" ON "MemberMessage"("tenantId", "createdAt");
-- One reminder per member per month in each mode. Working out the month's
-- reminders twice must not write them twice.
CREATE UNIQUE INDEX "MemberMessage_one_reminder_per_month_key"
  ON "MemberMessage" ("tenantId", "memberId", "period", "demonstration")
  WHERE "kind" = 'MISSED_PREMIUM';
-- One receipt per premium event.
CREATE UNIQUE INDEX "MemberMessage_one_receipt_per_premium_key"
  ON "MemberMessage" ("tenantId", "premiumEventId")
  WHERE "premiumEventId" IS NOT NULL;

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_standInId_fkey"
  FOREIGN KEY ("standInId") REFERENCES "MessageStandIn"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_premiumEventId_fkey"
  FOREIGN KEY ("premiumEventId") REFERENCES "PremiumEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 2, second half. A demonstration message goes to the stand-in's own
-- number and to no other. The CHECK above cannot read another table, so the
-- number is compared here. Without this, one wrong argument in application
-- code would address a "demonstration" to a member.
CREATE FUNCTION app_member_message_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  stand_in_phone text;
BEGIN
  IF NEW."demonstration" THEN
    SELECT "phone" INTO stand_in_phone
      FROM "MessageStandIn"
     WHERE "id" = NEW."standInId" AND "tenantId" = NEW."tenantId";
    IF stand_in_phone IS NULL OR NEW."toPhone" IS DISTINCT FROM stand_in_phone THEN
      RAISE EXCEPTION 'A demonstration message goes to its stand-in and to nobody else.'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'DEMO'
  ) THEN
    RAISE EXCEPTION 'A DEMO parlour holds no live messages. Its members are not real people.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberMessage_demonstration_goes_to_stand_in"
  BEFORE INSERT OR UPDATE ON "MemberMessage"
  FOR EACH ROW EXECUTE FUNCTION app_member_message_guard();

SELECT app_secure_tenant_table('MemberMessage');
