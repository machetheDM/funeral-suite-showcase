-- A wrong number ends every permission recorded on it, not only the
-- permission to phone.
--
-- Until now a call logged as "Wrong number" ended callConsent and left
-- smsConsent and whatsappConsent as they were (migration 20261008150000,
-- rule 4). But all three are permissions given on the one number,
-- messagePhone, and the call has just shown that number reaches somebody
-- else. Left on, a premium reminder or a receipt by SMS or WhatsApp still
-- tells that stranger about another family's cover, which is the very harm
-- the wrong-number rule was written to stop (POPIA: holding a number is
-- not permission to use it, and this number is not even the member's).
--
-- "Asked not to be called" is unchanged: the member said that about calls,
-- and the other two permissions are theirs to keep (AGENTS.md: consents
-- stay separate).
--
-- Ended as before: in the same transaction as the call, by the database,
-- recorded as any consent change is (now, by whoever logged the call).
-- When the office takes the right number it records each permission again
-- with it. Rows already ended by an earlier wrong number are not touched:
-- what was recorded then stays as it was recorded, and the office looks at
-- those members when it next speaks to them.

CREATE OR REPLACE FUNCTION app_member_call_stop() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."outcome" = 'WRONG_NUMBER' THEN
    UPDATE "Member"
       SET "callConsent" = false,
           "smsConsent" = false,
           "whatsappConsent" = false,
           "messageConsentAt" = app_now_utc(),
           "messageConsentByUserId" = NEW."calledByUserId"
     WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId";
  ELSE
    UPDATE "Member"
       SET "callConsent" = false,
           "messageConsentAt" = app_now_utc(),
           "messageConsentByUserId" = NEW."calledByUserId"
     WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId";
  END IF;
  RETURN NULL;
END;
$fn$;
