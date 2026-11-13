-- Customer app, milestone 2: an inbox drawn from the message record, and a
-- notification to a phone whose member allowed it (docs/PLAN.md §4).
--
-- WHAT THIS MAKES
--
--   MemberInboxItem         a receipt placed in the member's own app, word for
--                           word the APP MemberMessage it came from. The only
--                           new table a member's pages read (app_member,
--                           held to one member).
--   MemberPushSubscription  one phone's permission to be woken, with the
--                           words the member agreed to. Holds the push
--                           service's address for the phone, so app_member
--                           holds nothing on it.
--   MemberPushAttempt       each time a phone was, or was not, woken for an
--                           inbox item, and why.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. The member app is open only in a DEMO parlour whose messages are in
--      demonstration mode (app_member_app_open). An APP message, an inbox
--      item, a permission and a sending attempt are refused anywhere else.
--   2. A held family is held here too (app_message_hold_reason): nothing is
--      placed for them and no phone of theirs is woken.
--   3. An APP message is a receipt, carries no number, is never a
--      demonstration and never changes. Only the operator deletes a message,
--      an inbox item, a permission or an attempt.
--   4. An inbox item says exactly what its message says, from the wording
--      the parlour approved, as that wording stands at the moment.
--   5. A permission ends once and for good, and its address is wiped when
--      it does. Ending a phone ends its permission.
--
-- Handwritten. New tables go through app_secure_tenant_table. Names longer
-- than Prisma's defaults would reach are spelled out, because Postgres cuts
-- names at 63 characters and two cut names can collide.

-- ===========================================================================
-- 1. Helpers the guards share
-- ===========================================================================

-- Prisma writes TIMESTAMP(3) without a zone, in UTC. Comparing now() with
-- one of those reads it in the session's TimeZone, which a host may set to
-- anything. Every rule below asks this instead.
CREATE FUNCTION app_now_utc() RETURNS timestamp(3)
  LANGUAGE sql STABLE
  SET search_path = public
  AS $fn$ SELECT (now() AT TIME ZONE 'UTC')::timestamp(3) $fn$;

-- Milestone 2 opens the member app in a demonstration and nowhere else. A
-- LIVE parlour, or a demo with messages off, gets no inbox item and wakes no
-- phone. Going live is a later slice, after the advice in docs/PLAN.md §4,
-- and it replaces this function on purpose: nothing drifts into it.
-- Asked for another parlour than the transaction's, it sees no rows and
-- answers false.
CREATE FUNCTION app_member_app_open(p_tenant uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = public
  AS $fn$
    SELECT EXISTS (
      SELECT 1
        FROM "Tenant" t
        JOIN "MessageSettings" s ON s."tenantId" = t."id"
       WHERE t."id" = p_tenant
         AND t."kind" = 'DEMO'
         AND s."mode" = 'DEMONSTRATION'
    )
  $fn$;

-- Why a member's family is held for a person, or NULL when it is not. The
-- order is the order a person needs to read them in. src/lib/member-messages.ts
-- (familyHold, appHoldReason) asks the same questions in the same order, and
-- hold-parity.test.ts holds the two to each other. "The family's funeral
-- cases" are the cases linked to the member (Case.memberId) and the cases
-- any of their claims names.
CREATE FUNCTION app_message_hold_reason(p_tenant uuid, p_member uuid) RETURNS text
  LANGUAGE plpgsql STABLE
  SET search_path = public
  AS $fn$
DECLARE
  m record;
  since timestamp(3);
BEGIN
  SELECT "messagesStoppedAt", "monthlyPremiumCents" INTO m
    FROM "Member"
   WHERE "tenantId" = p_tenant AND "id" = p_member;
  IF NOT FOUND THEN
    RETURN 'NO_MEMBER';
  END IF;
  IF m."messagesStoppedAt" IS NOT NULL THEN
    RETURN 'STOPPED';
  END IF;
  since := app_now_utc() - make_interval(days => COALESCE(
    (SELECT "holdDaysAfterClaim" FROM "MessageSettings" WHERE "tenantId" = p_tenant), 30));
  IF EXISTS (
    SELECT 1 FROM "Case" c
     WHERE c."tenantId" = p_tenant
       AND c."status" <> 'CLOSED'
       AND (c."memberId" = p_member OR c."id" IN (
             SELECT cl."caseId" FROM "Claim" cl
              WHERE cl."tenantId" = p_tenant AND cl."memberId" = p_member AND cl."caseId" IS NOT NULL))
  ) THEN
    RETURN 'CASE_OPEN';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Claim"
     WHERE "tenantId" = p_tenant AND "memberId" = p_member AND "status" = 'OPEN'
  ) THEN
    RETURN 'CLAIM_OPEN';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Case" c
     WHERE c."tenantId" = p_tenant
       AND c."openedAt" >= since
       AND (c."memberId" = p_member OR c."id" IN (
             SELECT cl."caseId" FROM "Claim" cl
              WHERE cl."tenantId" = p_tenant AND cl."memberId" = p_member AND cl."caseId" IS NOT NULL))
  ) THEN
    RETURN 'RECENT_CASE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Claim"
     WHERE "tenantId" = p_tenant AND "memberId" = p_member AND "openedAt" >= since
  ) THEN
    RETURN 'RECENT_CLAIM';
  END IF;
  IF m."monthlyPremiumCents" <= 0 THEN
    RETURN 'NOT_ON_COVER';
  END IF;
  RETURN NULL;
END;
$fn$;

-- SECURITY INVOKER (the default): they read as the caller, under the
-- caller's row-level security. Only the application and the owner run them.
-- app_member never does: its pages only read.
REVOKE ALL ON FUNCTION app_now_utc() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_member_app_open(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_message_hold_reason(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_now_utc() TO app_user;
GRANT EXECUTE ON FUNCTION app_member_app_open(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION app_message_hold_reason(uuid, uuid) TO app_user;

-- ===========================================================================
-- 2. MemberMessage: the member's own app as a channel
-- ===========================================================================

-- A message names a member of its own parlour. The key on id alone did not
-- say so; the pair does, and an inbox item's key points through it.
ALTER TABLE "MemberMessage" DROP CONSTRAINT "MemberMessage_memberId_fkey";
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "MemberMessage_tenantId_memberId_id_key"
  ON "MemberMessage"("tenantId", "memberId", "id");

-- Anything that could be sent has somewhere to go: a number, or the app.
ALTER TABLE "MemberMessage" DROP CONSTRAINT "MemberMessage_addressed_unless_held";
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_addressed_unless_held"
  CHECK ("status" = 'HELD' OR ("channel" IS NOT NULL AND ("channel" = 'APP' OR "toPhone" IS NOT NULL)));

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_app_has_no_number"
  CHECK ("channel" IS DISTINCT FROM 'APP' OR "toPhone" IS NULL);
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_app_is_never_a_demonstration"
  CHECK ("channel" IS DISTINCT FROM 'APP' OR NOT "demonstration");
-- Milestone 2 places receipts and nothing else (docs/PLAN.md §4). A
-- missed-month message in the app is a decision still to be made, not a row
-- that can slip in.
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_app_is_a_receipt"
  CHECK ("channel" IS DISTINCT FROM 'APP' OR ("kind" = 'PREMIUM_RECEIVED' AND "premiumEventId" IS NOT NULL));
-- A receipt names the way it went, so that one per way can be unique.
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_receipt_has_channel"
  CHECK ("premiumEventId" IS NULL OR "channel" IS NOT NULL);

-- One receipt per premium per channel. The stand-in's demonstration SMS and
-- the member's own app are two receipts for one premium.
DROP INDEX "MemberMessage_one_receipt_per_premium_key";
CREATE UNIQUE INDEX "MemberMessage_one_receipt_per_channel_key"
  ON "MemberMessage" ("tenantId", "premiumEventId", "channel")
  WHERE "premiumEventId" IS NOT NULL;

-- A stand-in is a phone. The app is not somewhere a demonstration goes.
ALTER TABLE "MessageStandIn"
  ADD CONSTRAINT "MessageStandIn_channel_is_a_phone"
  CHECK ("channel" IN ('SMS', 'WHATSAPP'));

-- The guard, with the app first. Everything after the first IF is as it was
-- (20261002120000): a demonstration goes to its stand-in, and a DEMO
-- parlour holds no live SMS or WhatsApp. An APP message is neither. It
-- carries no number, and in a DEMO parlour it is read on a phone that
-- somebody in the room enrolled with the office's code and chose to set up
-- (docs/PLAN.md §4, Demonstration mode). The two RAISE texts below the APP
-- branch are unchanged, and tests match them.
CREATE OR REPLACE FUNCTION app_member_message_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  stand_in_phone text;
  held text;
BEGIN
  IF NEW."channel" = 'APP' THEN
    IF NOT app_member_app_open(NEW."tenantId") THEN
      RAISE EXCEPTION 'The member app is closed for this parlour. Nothing is placed in it.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" <> 'HELD' THEN
      held := app_message_hold_reason(NEW."tenantId", NEW."memberId");
      IF held IS NOT NULL THEN
        RAISE EXCEPTION 'This family is held for a person (%). Nothing is placed in their app.', held
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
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

-- What a member was told is not rewritten. The status, the reason and the
-- sender's own columns move. The words, the address and whom it is about
-- do not. An APP message does not change at all: the member was shown it.
CREATE FUNCTION app_member_message_frozen() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF OLD."channel" = 'APP' OR NEW."channel" = 'APP' THEN
    RAISE EXCEPTION 'A message in a member''s app is never changed. The member was shown it as it was written.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."memberId" IS DISTINCT FROM OLD."memberId"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."period" IS DISTINCT FROM OLD."period"
     OR NEW."channel" IS DISTINCT FROM OLD."channel"
     OR NEW."toPhone" IS DISTINCT FROM OLD."toPhone"
     OR NEW."body" IS DISTINCT FROM OLD."body"
     OR NEW."demonstration" IS DISTINCT FROM OLD."demonstration"
     OR NEW."standInId" IS DISTINCT FROM OLD."standInId"
     OR NEW."premiumEventId" IS DISTINCT FROM OLD."premiumEventId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" THEN
    RAISE EXCEPTION 'A message''s words, its address and whom it is about are never changed once written.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberMessage_words_are_frozen"
  BEFORE UPDATE ON "MemberMessage"
  FOR EACH ROW EXECUTE FUNCTION app_member_message_frozen();

-- Nobody but the operator removes what a member was told. No application
-- path deletes a message today (dal.ts has no memberMessage.delete).
REVOKE DELETE ON "MemberMessage" FROM app_user;

-- ===========================================================================
-- 3. Case: whose family the funeral is
-- ===========================================================================
-- Set by the office on the case file, or by opening a claim against the
-- case. One member per case: the one whose cover the funeral is under. A
-- family with cover in two names is linked to one of them; docs/PLAN.md §4
-- says so. No backfill: a claim's caseId already counts in
-- app_message_hold_reason.
ALTER TABLE "Case" ADD COLUMN "memberId" UUID;
ALTER TABLE "Case"
  ADD CONSTRAINT "Case_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Case_tenantId_memberId_idx" ON "Case"("tenantId", "memberId");

-- ===========================================================================
-- 4. MemberSession: a key a permission can point through
-- ===========================================================================
-- The permission names the session it was given in, and that session has to
-- be on the same phone of the same member in the same parlour.
CREATE UNIQUE INDEX "MemberSession_tenantId_memberId_deviceId_id_key"
  ON "MemberSession"("tenantId", "memberId", "deviceId", "id");

-- ===========================================================================
-- 5. Enums
-- ===========================================================================
CREATE TYPE "PushSubscriptionEnd" AS ENUM (
  'MEMBER_WITHDREW', 'OFFICE_ENDED', 'PHONE_ENDED', 'SERVICE_GONE',
  'SERVICE_REFUSED', 'REPLACED', 'KEY_CHANGED', 'EXPIRED', 'OPERATOR'
);
-- SKIPPED   not sent, and `reason` says why. Never sent later.
-- SENDING   committed before the request left. Settled after.
-- ACCEPTED  the push service took it (2xx). Whether the phone showed it is
--           not something a push service says.
-- FAILED    the push service refused it, and `reason` says how.
-- UNKNOWN   no answer. Not sent again by itself.
CREATE TYPE "PushAttemptStatus" AS ENUM ('SKIPPED', 'SENDING', 'ACCEPTED', 'FAILED', 'UNKNOWN');

-- ===========================================================================
-- 6. MemberInboxItem
-- ===========================================================================
CREATE TABLE "MemberInboxItem" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "kind" "MessageKind" NOT NULL,
    "period" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    -- Which wording it came from, and that wording as it stood: when it was
    -- approved, and a SHA-256 of its text.
    "templateId" UUID NOT NULL,
    "templateApprovedAt" TIMESTAMP(3) NOT NULL,
    "templateSha256" TEXT NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemberInboxItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberInboxItem_body_present" CHECK (length(btrim("body")) > 0),
    CONSTRAINT "MemberInboxItem_period_is_a_month" CHECK ("period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "MemberInboxItem_sha256_is_hex" CHECK ("templateSha256" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "MemberInboxItem_messageId_key" ON "MemberInboxItem"("messageId");
CREATE UNIQUE INDEX "MemberInboxItem_tenantId_memberId_id_key" ON "MemberInboxItem"("tenantId", "memberId", "id");
CREATE UNIQUE INDEX "MemberInboxItem_tenantId_memberId_messageId_key" ON "MemberInboxItem"("tenantId", "memberId", "messageId");
CREATE INDEX "MemberInboxItem_tenantId_idx" ON "MemberInboxItem"("tenantId");
CREATE INDEX "MemberInboxItem_tenantId_memberId_placedAt_idx" ON "MemberInboxItem"("tenantId", "memberId", "placedAt");

ALTER TABLE "MemberInboxItem"
  ADD CONSTRAINT "MemberInboxItem_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberInboxItem"
  ADD CONSTRAINT "MemberInboxItem_member_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberInboxItem"
  ADD CONSTRAINT "MemberInboxItem_message_fkey"
  FOREIGN KEY ("tenantId", "memberId", "messageId") REFERENCES "MemberMessage"("tenantId", "memberId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberInboxItem"
  ADD CONSTRAINT "MemberInboxItem_templateId_fkey"
  FOREIGN KEY ("templateId") REFERENCES "MessageTemplate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Only what was written for the app, word for word, from the wording the
-- parlour approved as it stands now, for a family that is not held, in a
-- parlour whose member app is open. Placed now, never backdated, and never
-- changed. The owner (the operator) is held to it too: an operator who has
-- to correct one deletes it and says so in the incident record.
CREATE FUNCTION app_member_inbox_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  msg record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'An inbox item is never changed. The member was shown it as it was placed.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT app_member_app_open(NEW."tenantId") THEN
    RAISE EXCEPTION 'The member app is closed for this parlour. Nothing is placed in it.'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "channel", "status", "kind", "period", "body" INTO msg
    FROM "MemberMessage"
   WHERE "id" = NEW."messageId" AND "tenantId" = NEW."tenantId" AND "memberId" = NEW."memberId";
  IF NOT FOUND
     OR msg."channel" IS DISTINCT FROM 'APP'
     OR msg."status" <> 'WAITING'
     OR msg."kind" <> NEW."kind"
     OR msg."period" <> NEW."period"
     OR msg."body" <> NEW."body" THEN
    RAISE EXCEPTION 'An inbox item shows only what was written for the member''s app, word for word.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF app_message_hold_reason(NEW."tenantId", NEW."memberId") IS NOT NULL THEN
    RAISE EXCEPTION 'This family is held for a person. Nothing is placed in their app.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "MessageTemplate"
     WHERE "id" = NEW."templateId"
       AND "tenantId" = NEW."tenantId"
       AND "kind" = NEW."kind"
       AND "approvedAt" = NEW."templateApprovedAt"
       AND encode(sha256(convert_to("body", 'UTF8')), 'hex') = NEW."templateSha256"
  ) THEN
    RAISE EXCEPTION 'An inbox item is placed only from the wording the parlour approved, as it stands now.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."placedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberInboxItem_only_what_was_written"
  BEFORE INSERT OR UPDATE ON "MemberInboxItem"
  FOR EACH ROW EXECUTE FUNCTION app_member_inbox_guard();

SELECT app_secure_tenant_table('MemberInboxItem');
-- Placed, then never changed or removed by the application.
REVOKE UPDATE, DELETE ON "MemberInboxItem" FROM app_user;
-- The member reads their own, and nothing else here.
SELECT app_secure_member_table('MemberInboxItem', 'memberId');

-- ===========================================================================
-- 7. MemberPushSubscription
-- ===========================================================================
CREATE TABLE "MemberPushSubscription" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "allowedInSessionId" UUID NOT NULL,
    -- The push service's address for this phone, and the phone's keys.
    -- Wiped when the permission ends.
    "endpoint" TEXT,
    "p256dh" TEXT,
    "auth" TEXT,
    "serviceHost" TEXT NOT NULL,
    -- Which of our keys the phone subscribed to (src/lib/push/config.ts).
    "vapidKeyId" TEXT NOT NULL,
    -- The sentence the member agreed to, as it read on their screen.
    "consentText" TEXT NOT NULL,
    "allowedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endedReason" "PushSubscriptionEnd",
    "endedByUserId" UUID,
    "endedBySessionId" UUID,

    CONSTRAINT "MemberPushSubscription_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberPushSubscription_live_has_address"
      CHECK ("endedAt" IS NOT NULL OR ("endpoint" IS NOT NULL AND "p256dh" IS NOT NULL AND "auth" IS NOT NULL)),
    CONSTRAINT "MemberPushSubscription_ended_has_no_address"
      CHECK ("endedAt" IS NULL OR ("endpoint" IS NULL AND "p256dh" IS NULL AND "auth" IS NULL)),
    CONSTRAINT "MemberPushSubscription_ended_says_why"
      CHECK (("endedAt" IS NULL) = ("endedReason" IS NULL)),
    CONSTRAINT "MemberPushSubscription_office_names_who"
      CHECK ("endedReason" IS DISTINCT FROM 'OFFICE_ENDED' OR "endedByUserId" IS NOT NULL),
    CONSTRAINT "MemberPushSubscription_member_names_session"
      CHECK ("endedReason" IS DISTINCT FROM 'MEMBER_WITHDREW' OR "endedBySessionId" IS NOT NULL),
    CONSTRAINT "MemberPushSubscription_endpoint_shaped"
      CHECK ("endpoint" IS NULL OR ("endpoint" ~ '^https://' AND length("endpoint") <= 2048)),
    CONSTRAINT "MemberPushSubscription_keys_shaped"
      CHECK (("p256dh" IS NULL OR "p256dh" ~ '^[A-Za-z0-9_-]{87}$')
         AND ("auth" IS NULL OR "auth" ~ '^[A-Za-z0-9_-]{22}$')),
    CONSTRAINT "MemberPushSubscription_service_host_shaped" CHECK ("serviceHost" ~ '^[a-z0-9.-]+$'),
    CONSTRAINT "MemberPushSubscription_key_id_shaped" CHECK ("vapidKeyId" ~ '^[0-9a-f]{16}$'),
    CONSTRAINT "MemberPushSubscription_consent_present" CHECK (length(btrim("consentText")) > 0),
    CONSTRAINT "MemberPushSubscription_expires_after_allowed" CHECK ("expiresAt" > "allowedAt")
);

CREATE UNIQUE INDEX "MemberPushSubscription_tenantId_memberId_id_key"
  ON "MemberPushSubscription"("tenantId", "memberId", "id");
CREATE INDEX "MemberPushSubscription_tenantId_idx" ON "MemberPushSubscription"("tenantId");
CREATE INDEX "MemberPushSubscription_tenantId_memberId_idx" ON "MemberPushSubscription"("tenantId", "memberId");
CREATE INDEX "MemberPushSubscription_tenantId_deviceId_idx" ON "MemberPushSubscription"("tenantId", "deviceId");
-- One live permission per phone, and one live phone per push address within
-- a parlour. Not across parlours: a unique index answers across row-level
-- security, and would tell one parlour that another holds an address.
CREATE UNIQUE INDEX "MemberPushSubscription_one_live_per_phone"
  ON "MemberPushSubscription"("tenantId", "deviceId") WHERE "endedAt" IS NULL;
CREATE UNIQUE INDEX "MemberPushSubscription_one_live_per_address"
  ON "MemberPushSubscription"("tenantId", "endpoint") WHERE "endedAt" IS NULL;

ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_member_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_device_fkey"
  FOREIGN KEY ("tenantId", "memberId", "deviceId") REFERENCES "MemberDevice"("tenantId", "memberId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_allowedIn_fkey"
  FOREIGN KEY ("tenantId", "memberId", "deviceId", "allowedInSessionId")
  REFERENCES "MemberSession"("tenantId", "memberId", "deviceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_endedBySession_fkey"
  FOREIGN KEY ("tenantId", "memberId", "deviceId", "endedBySessionId")
  REFERENCES "MemberSession"("tenantId", "memberId", "deviceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushSubscription"
  ADD CONSTRAINT "MemberPushSubscription_endedByUserId_fkey"
  FOREIGN KEY ("endedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A permission is given from a phone that is signed in now, in a parlour
-- whose member app is open, and lasts twelve hours at most and never past
-- the phone's own enrolment. Twelve hours is the demonstration's limit; the
-- live slice sets its own. After that it is only ever ended, once.
CREATE FUNCTION app_member_push_subscription_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  phone_ends timestamp(3);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT app_member_app_open(NEW."tenantId") THEN
      RAISE EXCEPTION 'The member app is closed for this parlour. No phone is woken from it.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."endedAt" IS NOT NULL OR NEW."endedReason" IS NOT NULL THEN
      RAISE EXCEPTION 'A permission is recorded when it is given, not after it has ended.'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT d."expiresAt" INTO phone_ends
      FROM "MemberDevice" d
      JOIN "MemberSession" s
        ON s."tenantId" = d."tenantId" AND s."memberId" = d."memberId" AND s."deviceId" = d."id"
     WHERE d."tenantId" = NEW."tenantId" AND d."memberId" = NEW."memberId" AND d."id" = NEW."deviceId"
       AND s."id" = NEW."allowedInSessionId"
       AND d."revokedAt" IS NULL AND d."expiresAt" > app_now_utc()
       AND s."revokedAt" IS NULL AND s."expiresAt" > app_now_utc();
    IF phone_ends IS NULL THEN
      RAISE EXCEPTION 'Notifications are allowed from a phone that is signed in now, and from no other.'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW."allowedAt" := app_now_utc();
    NEW."expiresAt" := LEAST(NEW."expiresAt", phone_ends, app_now_utc() + interval '12 hours');
    RETURN NEW;
  END IF;

  IF OLD."endedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'An ended permission stays ended. Allowing notifications again records a new one.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."endedAt" IS NULL
     OR NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."memberId" IS DISTINCT FROM OLD."memberId"
     OR NEW."deviceId" IS DISTINCT FROM OLD."deviceId"
     OR NEW."allowedInSessionId" IS DISTINCT FROM OLD."allowedInSessionId"
     OR NEW."serviceHost" IS DISTINCT FROM OLD."serviceHost"
     OR NEW."vapidKeyId" IS DISTINCT FROM OLD."vapidKeyId"
     OR NEW."consentText" IS DISTINCT FROM OLD."consentText"
     OR NEW."allowedAt" IS DISTINCT FROM OLD."allowedAt"
     OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'A permission is never changed, only ended.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."endedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberPushSubscription_guard"
  BEFORE INSERT OR UPDATE ON "MemberPushSubscription"
  FOR EACH ROW EXECUTE FUNCTION app_member_push_subscription_guard();

SELECT app_secure_tenant_table('MemberPushSubscription');
-- No app_secure_member_table, on purpose. A member's pages hold nothing on
-- this table. Whether this phone is allowed is read for them as app_user in
-- src/lib/auth/member-push.ts, by the phone's own id, and recorded as the
-- member.
REVOKE DELETE ON "MemberPushSubscription" FROM app_user;

-- ===========================================================================
-- 8. A phone that is ended takes its permission with it
-- ===========================================================================
-- Phones end in three places (member-login.ts: a new enrolment, fifteen
-- wrong PINs; dal.ts memberApp.endAccess). This catches every one, and any
-- added later. The office's own end is recorded first as OFFICE_ENDED by
-- endAccess, so this finds nothing left to end there.
CREATE FUNCTION app_member_device_ends_notifications() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  UPDATE "MemberPushSubscription"
     SET "endedAt" = app_now_utc(), "endedReason" = 'PHONE_ENDED',
         "endpoint" = NULL, "p256dh" = NULL, "auth" = NULL
   WHERE "tenantId" = NEW."tenantId" AND "deviceId" = NEW."id" AND "endedAt" IS NULL;
  RETURN NULL;
END;
$fn$;

CREATE TRIGGER "MemberDevice_ends_its_notifications"
  AFTER UPDATE OF "revokedAt" ON "MemberDevice"
  FOR EACH ROW
  WHEN (OLD."revokedAt" IS NULL AND NEW."revokedAt" IS NOT NULL)
  EXECUTE FUNCTION app_member_device_ends_notifications();

-- ===========================================================================
-- 9. MemberPushAttempt
-- ===========================================================================
CREATE TABLE "MemberPushAttempt" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "inboxItemId" UUID NOT NULL,
    "status" "PushAttemptStatus" NOT NULL,
    "reason" TEXT,
    "httpStatus" INTEGER,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "createdByUserId" UUID,

    CONSTRAINT "MemberPushAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberPushAttempt_says_why"
      CHECK ("status" NOT IN ('SKIPPED', 'FAILED', 'UNKNOWN') OR "reason" IS NOT NULL),
    CONSTRAINT "MemberPushAttempt_settled_has_finished"
      CHECK (("status" = 'SENDING') = ("finishedAt" IS NULL)),
    CONSTRAINT "MemberPushAttempt_http_status_sane"
      CHECK ("httpStatus" IS NULL OR "httpStatus" BETWEEN 100 AND 599),
    CONSTRAINT "MemberPushAttempt_reason_bounded"
      CHECK ("reason" IS NULL OR length("reason") <= 200)
);

-- Once per receipt per phone, whatever became of it. A skipped one is never
-- sent later: there is no scheduler, and a family is not woken at 07:00 for
-- something recorded the evening before.
CREATE UNIQUE INDEX "MemberPushAttempt_subscriptionId_inboxItemId_key"
  ON "MemberPushAttempt"("subscriptionId", "inboxItemId");
CREATE INDEX "MemberPushAttempt_tenantId_idx" ON "MemberPushAttempt"("tenantId");
CREATE INDEX "MemberPushAttempt_tenantId_claimedAt_idx" ON "MemberPushAttempt"("tenantId", "claimedAt");
CREATE INDEX "MemberPushAttempt_tenantId_subscriptionId_idx" ON "MemberPushAttempt"("tenantId", "subscriptionId");

ALTER TABLE "MemberPushAttempt"
  ADD CONSTRAINT "MemberPushAttempt_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Both keys carry the parlour and the member, so an attempt can never pair
-- one parlour's permission with another's receipt, or one member's phone
-- with another member's receipt.
ALTER TABLE "MemberPushAttempt"
  ADD CONSTRAINT "MemberPushAttempt_subscription_fkey"
  FOREIGN KEY ("tenantId", "memberId", "subscriptionId")
  REFERENCES "MemberPushSubscription"("tenantId", "memberId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushAttempt"
  ADD CONSTRAINT "MemberPushAttempt_inboxItem_fkey"
  FOREIGN KEY ("tenantId", "memberId", "inboxItemId")
  REFERENCES "MemberInboxItem"("tenantId", "memberId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberPushAttempt"
  ADD CONSTRAINT "MemberPushAttempt_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A phone is woken only:
--   - through a live permission on a live phone,
--   - in a parlour whose member app is open,
--   - for a family that is not held,
--   - for something placed in the last hour.
-- The application checks all of this first (dal.ts claimPush), and this
-- holds it to that check at the moment of writing. A sending attempt is
-- settled once.
CREATE FUNCTION app_member_push_attempt_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."claimedAt" := app_now_utc();
    IF NEW."status" = 'SKIPPED' THEN
      NEW."finishedAt" := NEW."claimedAt";
      RETURN NEW;
    END IF;
    IF NEW."status" <> 'SENDING' THEN
      RAISE EXCEPTION 'An attempt is recorded as skipped, or as sending before anything leaves. Its result comes after.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT app_member_app_open(NEW."tenantId") THEN
      RAISE EXCEPTION 'The member app is closed for this parlour. No phone is woken from it.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM "MemberPushSubscription" p
        JOIN "MemberDevice" d
          ON d."tenantId" = p."tenantId" AND d."memberId" = p."memberId" AND d."id" = p."deviceId"
       WHERE p."tenantId" = NEW."tenantId" AND p."memberId" = NEW."memberId" AND p."id" = NEW."subscriptionId"
         AND p."endedAt" IS NULL AND p."expiresAt" > app_now_utc()
         AND d."revokedAt" IS NULL AND d."expiresAt" > app_now_utc()
    ) THEN
      RAISE EXCEPTION 'Only a live permission on a live phone is woken.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF app_message_hold_reason(NEW."tenantId", NEW."memberId") IS NOT NULL THEN
      RAISE EXCEPTION 'This family is held for a person. No phone of theirs is woken.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "MemberInboxItem" i
       WHERE i."tenantId" = NEW."tenantId" AND i."memberId" = NEW."memberId" AND i."id" = NEW."inboxItemId"
         AND i."placedAt" >= app_now_utc() - interval '1 hour'
    ) THEN
      RAISE EXCEPTION 'A phone is woken only for something placed in the last hour.'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW."finishedAt" := NULL;
    RETURN NEW;
  END IF;

  IF OLD."status" <> 'SENDING'
     OR NEW."status" NOT IN ('ACCEPTED', 'FAILED', 'UNKNOWN')
     OR NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."memberId" IS DISTINCT FROM OLD."memberId"
     OR NEW."subscriptionId" IS DISTINCT FROM OLD."subscriptionId"
     OR NEW."inboxItemId" IS DISTINCT FROM OLD."inboxItemId"
     OR NEW."claimedAt" IS DISTINCT FROM OLD."claimedAt"
     OR NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" THEN
    RAISE EXCEPTION 'An attempt is settled once, from sending to what the push service said.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."finishedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberPushAttempt_guard"
  BEFORE INSERT OR UPDATE ON "MemberPushAttempt"
  FOR EACH ROW EXECUTE FUNCTION app_member_push_attempt_guard();

SELECT app_secure_tenant_table('MemberPushAttempt');
REVOKE DELETE ON "MemberPushAttempt" FROM app_user;
