-- Admitting to the cold room and releasing from it, from the tablet
-- (docs/PLAN.md §4: "Mortuary: admit and release at the cold room"), with
-- no signal at the cold room door.
--
-- An admission from the tablet is a stay whose id the tablet made, before
-- anything was sent. A resend after a lost answer is the same stay: the
-- data layer inserts with ON CONFLICT DO NOTHING, and the index that
-- allows one open stay per case refuses a second admission whatever its
-- id.
--
-- A release is a change to a stay, not a row of its own, so it carries an
-- id of its own: releaseTapId, unique, set once, with releasedAt. A
-- release resent after its answer was lost finds the stay released under
-- its own id and is answered "already". One that finds the stay released
-- by somebody else is refused, in words, rather than written over theirs.
--
-- Who released a stay is kept on the row, as who admitted it always was.
-- Until now that was only in the trail.
--
-- A stay that has ended is not changed after, and the application cannot
-- delete one. The register answers "who was in the cold room on the 12th",
-- and a release made at the door must not be rewritten by a later one.

ALTER TABLE "MortuaryStay"
  ADD COLUMN "releasedByUserId" UUID,
  ADD COLUMN "releaseTapId" UUID,
  ADD CONSTRAINT "MortuaryStay_release_tap_only_released"
    CHECK ("releaseTapId" IS NULL OR "releasedAt" IS NOT NULL);

CREATE UNIQUE INDEX "MortuaryStay_releaseTapId_key" ON "MortuaryStay"("releaseTapId");
CREATE INDEX "MortuaryStay_tenantId_releasedByUserId_idx" ON "MortuaryStay"("tenantId", "releasedByUserId");

ALTER TABLE "MortuaryStay"
  ADD CONSTRAINT "MortuaryStay_releasedByUserId_fkey"
  FOREIGN KEY ("releasedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

REVOKE DELETE ON "MortuaryStay" FROM app_user;

-- Not asked of app_migrator, which lays down a demo or trial parlour's
-- stays already released (src/lib/demo/write-parlour.ts).
CREATE FUNCTION app_mortuary_stay_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'app_migrator' THEN
    RETURN NEW;
  END IF;
  IF OLD."releasedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'They have left the cold room. A stay that has ended is not changed.';
  END IF;
  IF NEW."tenantId" <> OLD."tenantId"
     OR NEW."caseId" <> OLD."caseId"
     OR NEW."admittedAt" <> OLD."admittedAt"
     OR NEW."admittedByUserId" IS DISTINCT FROM OLD."admittedByUserId" THEN
    RAISE EXCEPTION 'Who was admitted, when, and by whom, stays as it was recorded.';
  END IF;
  IF NEW."releasedAt" IS NOT NULL THEN
    IF NEW."releasedByUserId" IS NULL THEN
      RAISE EXCEPTION 'A release names the person who recorded it.';
    END IF;
    IF NEW."releasedAt" > app_now_utc() + interval '5 minutes' THEN
      RAISE EXCEPTION 'A release cannot be in the future. Check the date and time, then record it again.';
    END IF;
  ELSIF NEW."releasedByUserId" IS NOT NULL OR NEW."releaseTapId" IS NOT NULL THEN
    RAISE EXCEPTION 'Who released a stay is recorded with the release, not before it.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "MortuaryStay_guard"
  BEFORE UPDATE ON "MortuaryStay"
  FOR EACH ROW EXECUTE FUNCTION app_mortuary_stay_guard();
