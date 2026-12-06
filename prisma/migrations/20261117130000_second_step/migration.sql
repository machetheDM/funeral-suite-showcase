-- A second step at sign-in for the owner and admins: a six-digit code from
-- an authenticator app (TOTP, RFC 6238). docs/PLAN.md lists it as owed; the
-- office had a password alone, while the member app already had two (the
-- enrolled phone and its PIN). src/lib/auth/second-step.ts is the code.
--
-- What is kept, all on the person's own row, so row-level security already
-- holds it to their parlour:
--
--   secondStepSecret    the app's secret, sealed with AES-256-GCM under a
--                       key derived from SESSION_SECRET. A copy of the
--                       database alone does not give anybody the codes.
--   secondStepSince     when it was turned on. Null means off.
--   secondStepLastStep  the 30-second step of the last code accepted. A code
--                       is taken once: somebody who reads it over a
--                       shoulder cannot sign in with it a second later.
--   secondStepRecovery  SHA-256 of each unused recovery code (80 random
--                       bits each, shown once). Using one removes it.
--
-- None of these are read by the sign-in lookup (app_lookup_user_for_login
-- is unchanged); they are read after the password is right, inside the
-- person's parlour, under the same row lock as the password check.

ALTER TABLE "User" ADD COLUMN "secondStepSecret" TEXT;
ALTER TABLE "User" ADD COLUMN "secondStepSince" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "secondStepLastStep" BIGINT;
ALTER TABLE "User" ADD COLUMN "secondStepRecovery" TEXT[] NOT NULL DEFAULT '{}';

-- On and off together: a secret with no date, or a date with no secret,
-- would be a person who is asked for a code nobody can produce, or not
-- asked when they should be.
ALTER TABLE "User" ADD CONSTRAINT "User_second_step_whole"
  CHECK (("secondStepSecret" IS NULL) = ("secondStepSince" IS NULL));

-- Recovery codes only while the second step is on, and as hashes only.
ALTER TABLE "User" ADD CONSTRAINT "User_second_step_recovery_hashed"
  CHECK (
    ("secondStepSince" IS NOT NULL OR cardinality("secondStepRecovery") = 0)
    AND array_to_string("secondStepRecovery", ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'
  );

-- Never on the showcase. Its owner's password is published so that anybody
-- can sign in to see the product (src/lib/demo/tenant.ts); a visitor who
-- turned the second step on would lock every prospect out of the demo.
CREATE OR REPLACE FUNCTION app_second_step_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."secondStepSince" IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD."secondStepSince" IS NULL)
     AND EXISTS (SELECT 1 FROM "Tenant" t WHERE t.id = NEW."tenantId" AND t.kind = 'DEMO') THEN
    RAISE EXCEPTION 'The demonstration parlour signs in with a published password. Its second step stays off.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "User_second_step_guard"
  BEFORE INSERT OR UPDATE OF "secondStepSince" ON "User"
  FOR EACH ROW EXECUTE FUNCTION app_second_step_guard();
