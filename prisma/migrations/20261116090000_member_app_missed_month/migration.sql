-- A missed month in the member's own app (owner's request, 16 November
-- 2026; docs/PLAN.md §4, the member app).
--
-- Milestone 2 let the app hold receipts and nothing else, and called a
-- missed-month message there "a decision still to be made". The owner made
-- it: in a parlour whose member app is open (still never a live one), the
-- office can place last month's reminder in the app of a member who set up
-- a phone and has not paid it. It is the parlour's own approved reminder
-- wording, held for a family in a bereavement exactly as a receipt is, and
-- it never wakes the phone: a notification still says only that a receipt
-- arrived, and widening that stays the licence holder's decision.
--
-- What the database now holds to, beside everything 20261008090100 and
-- 20261010120100 already hold:
--   * An APP message is a receipt for one premium, or a reminder for a
--     month with no premium named. Nothing else.
--   * One reminder per member per month, ever: a family is not told the
--     same month twice because somebody pressed the button again (the
--     index that already held this is named below).
--   * Only for a month that has ended, in the parlour's own time: a month
--     still running has not been missed.

ALTER TABLE "MemberMessage" DROP CONSTRAINT "MemberMessage_app_is_a_receipt";
ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_app_is_a_receipt_or_reminder"
  CHECK (
    "channel" IS DISTINCT FROM 'APP'
    OR ("kind" = 'PREMIUM_RECEIVED' AND "premiumEventId" IS NOT NULL)
    OR ("kind" = 'MISSED_PREMIUM' AND "premiumEventId" IS NULL)
  );

-- One reminder per member per month needs no new index:
-- MemberMessage_one_reminder_per_month_key (20261002120000) already allows
-- one MISSED_PREMIUM per member, month and demonstration flag, whatever the
-- channel, and an APP message is never a demonstration. Because a parlour
-- whose app is open holds no live SMS or WhatsApp (the guard below), the
-- app's reminder is that one. When the app opens to a live parlour, that
-- index is the question to ask first: as it stands, a member would get the
-- reminder by SMS or in the app, never both.

-- The guard as 20261010120100 left it, with one check added in the APP
-- branch: a reminder is for a month that has ended. Everything else is
-- unchanged, and its RAISE texts are matched by tests.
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
    IF NEW."kind" = 'MISSED_PREMIUM'
       AND NEW."period" >= to_char(now() AT TIME ZONE 'Africa/Johannesburg', 'YYYY-MM') THEN
      RAISE EXCEPTION 'A month is missed only once it has ended. Nothing is placed in the app for %.', NEW."period"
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
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" <> 'LIVE'
  ) THEN
    RAISE EXCEPTION 'A DEMO parlour holds no live messages. Its members are not real people.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
