-- SMS receipts to members, and cash collected door to door.
--
-- Two things a parlour here asked for, in one migration because they meet at
-- one row: the premium a collector records at a member's door is the premium
-- whose receipt goes to the member's phone.
--
--   1. Every premium recorded from now on carries a receipt number, given by
--      the database, one after another within the parlour. A number on a
--      phone screen and in an SMS is what a member quotes when they say "I
--      paid"; a uuid is not.
--   2. A premium can be marked as collected in the field: cash, received, in
--      the name of the person who took it. It stays that collector's to
--      account for until a different person in the office counts it in, as
--      a CashHandIn. The hand-in is an event of its own. Nothing is
--      rewritten: the premium gains the hand-in's id once, and nothing else
--      about it ever changes.
--   3. A receipt may go by SMS to the member's own number in a LIVE parlour,
--      once the owner has switched SMS receipts on after seeing the preview.
--      Only a receipt. A missed-premium reminder to a member is still never
--      sent: what it may say waits on the advice in docs/PLAN.md §4.
--
-- Handwritten.

-- ---------------------------------------------------------------------------
-- 1 and 2. The premium: its receipt number, and whether it was collected in
-- the field
-- ---------------------------------------------------------------------------

-- Premiums recorded before today keep no number. Numbering them now would
-- give a member a receipt number they were never told, and a migration that
-- walked every parlour's history to do it would be the only one here that
-- writes across parlours.
ALTER TABLE "PremiumEvent"
  ADD COLUMN "receiptNo" INTEGER,
  ADD COLUMN "collectedInField" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "handInId" UUID;

CREATE UNIQUE INDEX "PremiumEvent_tenantId_receiptNo_key" ON "PremiumEvent"("tenantId", "receiptNo");
CREATE INDEX "PremiumEvent_tenantId_recordedByUserId_handInId_idx"
  ON "PremiumEvent"("tenantId", "recordedByUserId", "handInId");

ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_field_cash_is_cash_received" CHECK (
    NOT "collectedInField" OR ("kind" = 'RECEIVED' AND "method" = 'CASH' AND "recordedByUserId" IS NOT NULL)
  );

ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_only_field_cash_is_handed_in" CHECK (
    "handInId" IS NULL OR "collectedInField"
  );

-- ---------------------------------------------------------------------------
-- The hand-in
-- ---------------------------------------------------------------------------

CREATE TABLE "CashHandIn" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "collectorUserId" UUID NOT NULL,
    -- What the premiums it covers add up to, and how many. Checked against
    -- the premiums themselves when the transaction commits, below.
    "premiumCount" INTEGER NOT NULL,
    "expectedCents" INTEGER NOT NULL,
    -- What the person in the office counted. It may differ: a shortfall is
    -- written down with a note, never made to disappear.
    "countedCents" INTEGER NOT NULL,
    "note" TEXT,
    "confirmedByUserId" UUID NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CashHandIn_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CashHandIn_something_counted" CHECK ("premiumCount" > 0 AND "expectedCents" > 0),
    CONSTRAINT "CashHandIn_counted_not_negative" CHECK ("countedCents" >= 0),
    -- The person who collected the cash is not the person who says it all
    -- arrived. That is the whole point of a hand-in.
    CONSTRAINT "CashHandIn_counted_by_somebody_else" CHECK ("collectorUserId" <> "confirmedByUserId"),
    CONSTRAINT "CashHandIn_difference_explained" CHECK (
      "countedCents" = "expectedCents" OR length(btrim(COALESCE("note", ''))) > 0
    ),
    CONSTRAINT "CashHandIn_note_bounded" CHECK ("note" IS NULL OR length("note") <= 500)
);

CREATE UNIQUE INDEX "CashHandIn_tenantId_id_key" ON "CashHandIn"("tenantId", "id");
CREATE INDEX "CashHandIn_tenantId_idx" ON "CashHandIn"("tenantId");
CREATE INDEX "CashHandIn_tenantId_confirmedAt_idx" ON "CashHandIn"("tenantId", "confirmedAt");

ALTER TABLE "CashHandIn"
  ADD CONSTRAINT "CashHandIn_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashHandIn"
  ADD CONSTRAINT "CashHandIn_collectorUserId_fkey"
  FOREIGN KEY ("collectorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashHandIn"
  ADD CONSTRAINT "CashHandIn_confirmedByUserId_fkey"
  FOREIGN KEY ("confirmedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The key names the parlour with the hand-in, so a premium cannot name
-- another parlour's hand-in even past row-level security.
ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_tenantId_handInId_fkey"
  FOREIGN KEY ("tenantId", "handInId") REFERENCES "CashHandIn"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION app_cash_hand_in_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  -- Both people are this parlour's. Read under row-level security, so a
  -- user of another parlour is not found.
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."collectorUserId" AND "tenantId" = NEW."tenantId")
     OR NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."confirmedByUserId" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'A hand-in is between two people of this parlour.'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The database's clock, not the caller's: "counted in on" is evidence.
  NEW."confirmedAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "CashHandIn_guard"
  BEFORE INSERT ON "CashHandIn"
  FOR EACH ROW EXECUTE FUNCTION app_cash_hand_in_guard();

-- The figures on a hand-in are the premiums it covers, checked when the
-- transaction ends: the hand-in is written first and the premiums then name
-- it, so the sum can only be asked at COMMIT. A hand-in whose expected figure
-- is not what its premiums add up to would make a shortfall look like a
-- surplus, or hide one.
CREATE FUNCTION app_cash_hand_in_adds_up() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
DECLARE
  n integer;
  total bigint;
BEGIN
  IF app_current_tenant() IS DISTINCT FROM NEW."tenantId" THEN
    RAISE EXCEPTION 'A transaction that records a hand-in ends in the parlour it recorded it for.'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), COALESCE(sum("amountCents"), 0) INTO n, total
    FROM "PremiumEvent"
   WHERE "tenantId" = NEW."tenantId" AND "handInId" = NEW."id";
  IF n <> NEW."premiumCount" OR total <> NEW."expectedCents" THEN
    RAISE EXCEPTION 'A hand-in covers % premiums of % cents, and says % of %.', n, total, NEW."premiumCount", NEW."expectedCents"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$fn$;

CREATE CONSTRAINT TRIGGER "CashHandIn_adds_up"
  AFTER INSERT ON "CashHandIn"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app_cash_hand_in_adds_up();

SELECT app_secure_tenant_table('CashHandIn');
-- Counted in is counted in. A hand-in that was wrong is answered by the
-- next one, with a note, not by editing this one.
REVOKE UPDATE, DELETE ON "CashHandIn" FROM app_user;

-- ---------------------------------------------------------------------------
-- The premium's own guard
-- ---------------------------------------------------------------------------
--
-- Until today nothing stopped app_user editing a premium in place. The
-- application never did, and "money is recorded as events" (AGENTS.md) was
-- kept by habit. A hand-in is the first reason to touch a recorded premium at
-- all, so the rule is written down here: the one change allowed is naming
-- the hand-in, once, by a premium collected in the field by the collector the
-- hand-in names. Everything else is refused. A wrong premium is answered by
-- a refund, as it always was.

CREATE FUNCTION app_premium_event_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
DECLARE
  unchanged "PremiumEvent";
  collector uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."handInId" IS NOT NULL THEN
      RAISE EXCEPTION 'A premium is handed in after it is collected, not as it is recorded.'
        USING ERRCODE = 'check_violation';
    END IF;
    -- One parlour's receipts are numbered one after another. Two premiums
    -- recorded at the same moment wait on each other here for the number.
    PERFORM pg_advisory_xact_lock(hashtextextended('receipt-no:' || NEW."tenantId"::text, 0));
    SELECT COALESCE(max("receiptNo"), 0) + 1 INTO NEW."receiptNo"
      FROM "PremiumEvent" WHERE "tenantId" = NEW."tenantId";
    RETURN NEW;
  END IF;

  unchanged := NEW;
  unchanged."handInId" := OLD."handInId";
  IF unchanged IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'A recorded premium is not rewritten. Record a refund for a premium recorded wrongly.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."handInId" IS NOT NULL AND NEW."handInId" IS DISTINCT FROM OLD."handInId" THEN
    RAISE EXCEPTION 'Cash that was counted in stays counted in.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."handInId" IS NOT NULL AND OLD."handInId" IS NULL THEN
    SELECT "collectorUserId" INTO collector
      FROM "CashHandIn" WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."handInId";
    IF collector IS NULL OR collector IS DISTINCT FROM NEW."recordedByUserId" THEN
      RAISE EXCEPTION 'A hand-in covers the cash its own collector took, and nobody else''s.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "PremiumEvent_guard"
  BEFORE INSERT OR UPDATE ON "PremiumEvent"
  FOR EACH ROW EXECUTE FUNCTION app_premium_event_guard();

-- ---------------------------------------------------------------------------
-- 3. SMS receipts to members
-- ---------------------------------------------------------------------------

ALTER TABLE "MessageSettings"
  ADD COLUMN "smsReceiptsOnAt" TIMESTAMP(3),
  ADD COLUMN "smsReceiptsOnByUserId" UUID;

ALTER TABLE "MessageSettings"
  ADD CONSTRAINT "MessageSettings_smsReceiptsOnByUserId_fkey"
  FOREIGN KEY ("smsReceiptsOnByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MessageSettings"
  ADD CONSTRAINT "MessageSettings_receipts_on_by_a_person" CHECK (
    ("smsReceiptsOnAt" IS NULL) = ("smsReceiptsOnByUserId" IS NULL)
  );

-- Switching receipts on is the owner's deliberate act in a LIVE parlour, with
-- wording somebody approved. A demo's and a trial's members are not people
-- whose numbers may be dialled; their receipts go to stand-ins, as before.
CREATE FUNCTION app_sms_receipts_switch_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF NEW."smsReceiptsOnAt" IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD."smsReceiptsOnAt" IS NULL) THEN
    IF NOT EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'LIVE') THEN
      RAISE EXCEPTION 'Only a live parlour sends receipts to its members. A demo or trial sends them to its stand-ins.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "MessageTemplate" WHERE "tenantId" = NEW."tenantId" AND "kind" = 'PREMIUM_RECEIVED'
    ) THEN
      RAISE EXCEPTION 'Approve the receipt''s wording before switching SMS receipts on.'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW."smsReceiptsOnAt" := app_now_utc();
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MessageSettings_sms_receipts_switch"
  BEFORE INSERT OR UPDATE OF "smsReceiptsOnAt" ON "MessageSettings"
  FOR EACH ROW EXECUTE FUNCTION app_sms_receipts_switch_guard();

-- Migration 20261007100000 said a message to a member never leaves, and that
-- the live slice would replace that constraint on purpose. This is that
-- slice, and it opens one door only: a receipt, by SMS. A reminder to a
-- member stays where it was.
ALTER TABLE "MemberMessage" DROP CONSTRAINT "MemberMessage_only_demonstrations_leave";
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_only_demonstrations_and_receipts_leave" CHECK (
    "demonstration"
    OR "status" IN ('HELD', 'WAITING')
    OR ("kind" = 'PREMIUM_RECEIVED' AND "channel" = 'SMS')
  );

-- The rest needs other rows, so it is a trigger. Asked twice: when the
-- receipt is written, and again at the moment the sender takes it, because a
-- member can say stop, or a family can lose somebody, in between.
CREATE FUNCTION app_member_receipt_sms_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
DECLARE
  m record;
  held text;
BEGIN
  IF NEW."demonstration" OR NEW."channel" IS DISTINCT FROM 'SMS' OR NEW."status" = 'HELD' THEN
    RETURN NEW;
  END IF;
  -- Past the take, the provider's answers move it along (sent, delivered,
  -- failed). Those report what already happened, and are not refused.
  IF TG_OP = 'UPDATE' AND OLD."status" NOT IN ('HELD', 'WAITING') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" = 'HELD' AND NEW."status" <> 'HELD' THEN
    RAISE EXCEPTION 'A message held for a person is never sent later.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW."status" <> 'WAITING' THEN
    RAISE EXCEPTION 'A message to a member is written waiting, and only the sender takes it.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."kind" <> 'PREMIUM_RECEIVED' THEN
    -- Written and kept, as before; never taken (the CHECK above).
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "MessageSettings"
     WHERE "tenantId" = NEW."tenantId" AND "smsReceiptsOnAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'SMS receipts are switched off for this parlour.'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "messagePhone", "smsConsent", "messagesStoppedAt" INTO m
    FROM "Member" WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId";
  IF m."messagePhone" IS NULL OR NEW."toPhone" IS DISTINCT FROM m."messagePhone" THEN
    RAISE EXCEPTION 'A receipt goes to the number the member gave for their cover, and to no other.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT m."smsConsent" OR m."messagesStoppedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'This member has not agreed to SMS, or has said stop.'
      USING ERRCODE = 'check_violation';
  END IF;
  held := app_message_hold_reason(NEW."tenantId", NEW."memberId");
  IF held IS NOT NULL THEN
    RAISE EXCEPTION 'This family is held for a person (%). No receipt is sent to them.', held
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberMessage_receipt_sms_guard"
  BEFORE INSERT OR UPDATE ON "MemberMessage"
  FOR EACH ROW EXECUTE FUNCTION app_member_receipt_sms_guard();
