-- Customer app, milestone 4: a member asks the office for something from
-- their own phone (docs/PLAN.md §4, the member app).
--
-- WHAT THIS MAKES
--
--   MemberRequest  one thing a member asked the office for: a new number,
--                  somebody added to the cover, somebody taken off it, or a
--                  call back. Who handled it, and when, once.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. A request is asked in fields, never in free text. Four kinds, each
--      with exactly its own fields: a member's phone is read on the worst
--      week of somebody's life, and a box that takes anything takes a
--      complaint about a claim that nobody at the office is watching for.
--      Anything else is a call to the parlour, and CALL_ME asks for one.
--   2. It is asked from a phone that is signed in now, in a parlour whose
--      member app is open (app_member_app_open, milestone 2's rule). The
--      member app is still open only where nobody is real.
--   3. One open request of a kind per member, and five a day. A phone that
--      sends more is a loop or a child, not a member.
--   4. Taking somebody off the cover names somebody on it now, on this
--      member's cover, in this parlour: the key says whose, the guard says
--      still on it.
--   5. What was asked is never changed. The office closes a request once,
--      DONE or CLOSED, in a person's name, at the database's own time.
--      Closing changes nothing on the book: the person makes the change
--      themselves on the member's page, where every other rule about the
--      book still applies. The software does not add a dependant because a
--      phone asked.
--   6. In a trial, a person asked for is made up: the name starts with DEMO
--      and a number is from 082 000 0000 to 082 000 9999, by the same guard
--      as every other person in a trial.
--
-- WHY THE MEMBER'S WRITE RUNS AS app_user
--
-- The rules in 2 read Tenant, MessageSettings and MemberSession, which
-- app_member holds nothing on and should not. So the request is written for
-- the member as app_user, inside their parlour, naming them explicitly, as
-- notifications are (src/lib/auth/member-push.ts), and recorded as the
-- member. app_member reads its own requests and nothing else of the table,
-- held to one member by member_isolation.
--
-- Handwritten. New tables go through app_secure_tenant_table.

CREATE TYPE "MemberRequestKind" AS ENUM ('NEW_NUMBER', 'ADD_PERSON', 'REMOVE_PERSON', 'CALL_ME');
CREATE TYPE "MemberRequestStatus" AS ENUM ('OPEN', 'DONE', 'CLOSED');

-- The target of a removal's key: the person, on this member's cover, in
-- this parlour. id is already unique; the triple is because id is.
CREATE UNIQUE INDEX "Dependant_tenantId_memberId_id_key" ON "Dependant"("tenantId", "memberId", "id");

CREATE TABLE "MemberRequest" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "kind" "MemberRequestKind" NOT NULL,
    "phone" TEXT,
    "fullName" TEXT,
    "relation" "DependantRelation",
    "dependantId" UUID,
    "askedOnDeviceId" UUID NOT NULL,
    "askedInSessionId" UUID NOT NULL,
    "askedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "MemberRequestStatus" NOT NULL DEFAULT 'OPEN',
    "handledAt" TIMESTAMP(3),
    "handledByUserId" UUID,

    CONSTRAINT "MemberRequest_pkey" PRIMARY KEY ("id"),
    -- Rule 1: each kind carries its own fields and no other's.
    CONSTRAINT "MemberRequest_fields_fit_kind" CHECK (
      CASE "kind"
        WHEN 'NEW_NUMBER' THEN "phone" IS NOT NULL AND "fullName" IS NULL AND "relation" IS NULL AND "dependantId" IS NULL
        WHEN 'ADD_PERSON' THEN "phone" IS NULL AND "fullName" IS NOT NULL AND "relation" IS NOT NULL AND "dependantId" IS NULL
        WHEN 'REMOVE_PERSON' THEN "phone" IS NULL AND "fullName" IS NULL AND "relation" IS NULL AND "dependantId" IS NOT NULL
        WHEN 'CALL_ME' THEN "phone" IS NULL AND "fullName" IS NULL AND "relation" IS NULL AND "dependantId" IS NULL
      END
    ),
    -- A number as a person types one: digits, a leading +, spaces,
    -- brackets and dashes, and between nine and fifteen digits in all.
    CONSTRAINT "MemberRequest_phone_is_a_number" CHECK (
      "phone" IS NULL OR (
        "phone" ~ '^\+?[0-9 ()-]+$'
        AND length(regexp_replace("phone", '[^0-9]', '', 'g')) BETWEEN 9 AND 15
        AND length("phone") <= 24
      )
    ),
    CONSTRAINT "MemberRequest_name_bounded" CHECK (
      "fullName" IS NULL OR (length(btrim("fullName")) > 0 AND length("fullName") <= 120)
    ),
    -- Rule 5: open, or closed by a person at a time. Never one without the other.
    CONSTRAINT "MemberRequest_closed_by_a_person" CHECK (
      ("status" = 'OPEN') = ("handledAt" IS NULL)
      AND ("status" = 'OPEN') = ("handledByUserId" IS NULL)
    )
);

CREATE INDEX "MemberRequest_tenantId_idx" ON "MemberRequest"("tenantId");
CREATE INDEX "MemberRequest_tenantId_memberId_askedAt_idx" ON "MemberRequest"("tenantId", "memberId", "askedAt");
CREATE INDEX "MemberRequest_tenantId_status_askedAt_idx" ON "MemberRequest"("tenantId", "status", "askedAt");
-- Rule 3, the first half. The phone says "the office has this" rather than
-- taking the same thing twice.
CREATE UNIQUE INDEX "MemberRequest_one_open_per_kind"
  ON "MemberRequest"("tenantId", "memberId", "kind")
  WHERE "status" = 'OPEN';

ALTER TABLE "MemberRequest"
  ADD CONSTRAINT "MemberRequest_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberRequest"
  ADD CONSTRAINT "MemberRequest_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Rule 4, the key half: a removal can only name somebody on this member's
-- own cover. MATCH SIMPLE leaves every other kind alone, since its
-- dependantId is null.
ALTER TABLE "MemberRequest"
  ADD CONSTRAINT "MemberRequest_tenantId_memberId_dependantId_fkey"
  FOREIGN KEY ("tenantId", "memberId", "dependantId") REFERENCES "Dependant"("tenantId", "memberId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- The phone and session it came from, on the same member.
ALTER TABLE "MemberRequest"
  ADD CONSTRAINT "MemberRequest_tenantId_memberId_askedOnDeviceId_askedInSes_fkey"
  FOREIGN KEY ("tenantId", "memberId", "askedOnDeviceId", "askedInSessionId")
  REFERENCES "MemberSession"("tenantId", "memberId", "deviceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberRequest"
  ADD CONSTRAINT "MemberRequest_handledByUserId_fkey"
  FOREIGN KEY ("handledByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules 2 to 5, at the moment of writing.
--
-- On insert the member's row is locked while the day's count is asked, so
-- two taps at once cannot both be the fifth. A key share is enough: it
-- holds off a second request's lock and nothing the office does to the
-- member's own columns.
CREATE FUNCTION app_member_request_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT app_member_app_open(NEW."tenantId") THEN
      RAISE EXCEPTION 'The member app is closed for this parlour. Nothing is asked from it.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'A request is recorded when it is asked, not after it was handled.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM "MemberSession" s
        JOIN "MemberDevice" d
          ON d."tenantId" = s."tenantId" AND d."memberId" = s."memberId" AND d."id" = s."deviceId"
       WHERE s."tenantId" = NEW."tenantId" AND s."memberId" = NEW."memberId"
         AND s."deviceId" = NEW."askedOnDeviceId" AND s."id" = NEW."askedInSessionId"
         AND s."revokedAt" IS NULL AND s."expiresAt" > app_now_utc()
         AND d."revokedAt" IS NULL AND d."expiresAt" > app_now_utc()
    ) THEN
      RAISE EXCEPTION 'A request is asked from a phone that is signed in now, and from no other.'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM "Member"
      WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId"
      FOR KEY SHARE;
    IF (
      SELECT count(*) FROM "MemberRequest"
       WHERE "tenantId" = NEW."tenantId" AND "memberId" = NEW."memberId"
         AND "askedAt" > app_now_utc() - interval '1 day'
    ) >= 5 THEN
      RAISE EXCEPTION 'Five requests a day is the most a phone may send. Call the parlour.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."kind" = 'REMOVE_PERSON' AND NOT EXISTS (
      SELECT 1 FROM "Dependant"
       WHERE "tenantId" = NEW."tenantId" AND "memberId" = NEW."memberId"
         AND "id" = NEW."dependantId" AND "removedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Only somebody on the cover now can be asked to come off it.'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW."askedAt" := app_now_utc();
    RETURN NEW;
  END IF;

  IF OLD."status" <> 'OPEN' THEN
    RAISE EXCEPTION 'A handled request stays as it was handled.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'OPEN'
     OR NEW."handledByUserId" IS NULL
     OR NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."memberId" IS DISTINCT FROM OLD."memberId"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."phone" IS DISTINCT FROM OLD."phone"
     OR NEW."fullName" IS DISTINCT FROM OLD."fullName"
     OR NEW."relation" IS DISTINCT FROM OLD."relation"
     OR NEW."dependantId" IS DISTINCT FROM OLD."dependantId"
     OR NEW."askedOnDeviceId" IS DISTINCT FROM OLD."askedOnDeviceId"
     OR NEW."askedInSessionId" IS DISTINCT FROM OLD."askedInSessionId"
     OR NEW."askedAt" IS DISTINCT FROM OLD."askedAt" THEN
    RAISE EXCEPTION 'What a member asked is never changed. The office closes it once, in a person''s name.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."handledAt" := app_now_utc();
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberRequest_guard"
  BEFORE INSERT OR UPDATE ON "MemberRequest"
  FOR EACH ROW EXECUTE FUNCTION app_member_request_guard();

-- Rule 6. The trial's own guard (20261010120100), unchanged.
CREATE TRIGGER "MemberRequest_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName", "phone" ON "MemberRequest"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName', 'phone');

SELECT app_secure_tenant_table('MemberRequest');
-- Never removed by the application: "what did this family ask us for, and
-- who answered" has the same answer next month. An operator who has to
-- remove one says so in the incident record.
REVOKE DELETE ON "MemberRequest" FROM app_user;

-- The member reads their own, and nothing of anybody else's.
SELECT app_secure_member_table('MemberRequest', 'memberId');
