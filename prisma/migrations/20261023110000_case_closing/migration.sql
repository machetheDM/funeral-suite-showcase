-- Closing a funeral case (docs/PLAN.md §4, "Not built: a way to close a
-- case, so a linked case holds the family until one exists").
--
-- CLOSED was in the enum from the first case-file migration, and nothing
-- could set it. So every case linked to a member held that family's
-- messages for good. Closing is now something a named person does, at the
-- database's own time, and the record says who:
--
--   * a case moves into CLOSED only with closedByUserId, and closedAt is
--     stamped by the database, never by the caller;
--   * moving it out again (reopening) clears both, and the reason lives in
--     the audit trail, written in the same transaction by the application;
--   * the two are never edited on their own while the status stands;
--   * a closed case takes no new line, service, collection or cold-room
--     stay. A payment still can: a family can settle after the funeral.
--
-- Cases closed before this migration (the demo's history, and any a parlour
-- marked by hand in the database) keep closedAt NULL. That is the truth:
-- nobody recorded when, or who.

ALTER TABLE "Case" ADD COLUMN "closedAt" TIMESTAMP(3);
ALTER TABLE "Case" ADD COLUMN "closedByUserId" UUID;

ALTER TABLE "Case"
  ADD CONSTRAINT "Case_closedByUserId_fkey"
  FOREIGN KEY ("closedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Only a closed case says when it closed, or who closed it.
ALTER TABLE "Case"
  ADD CONSTRAINT "Case_closed_fields_only_when_closed"
  CHECK ("status" = 'CLOSED' OR ("closedAt" IS NULL AND "closedByUserId" IS NULL));

CREATE FUNCTION app_case_close_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."status" = 'CLOSED' AND OLD."status" <> 'CLOSED' THEN
    IF NEW."closedByUserId" IS NULL THEN
      RAISE EXCEPTION 'A case is closed by a named person.';
    END IF;
    NEW."closedAt" := app_now_utc();
  ELSIF NEW."status" <> 'CLOSED' AND OLD."status" = 'CLOSED' THEN
    NEW."closedAt" := NULL;
    NEW."closedByUserId" := NULL;
  ELSIF NEW."closedAt" IS DISTINCT FROM OLD."closedAt"
     OR NEW."closedByUserId" IS DISTINCT FROM OLD."closedByUserId" THEN
    RAISE EXCEPTION 'When a case was closed, and by whom, is recorded once.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Case_close_guard"
  BEFORE UPDATE ON "Case"
  FOR EACH ROW EXECUTE FUNCTION app_case_close_guard();

-- A closed case takes nothing new for the funeral itself. Asked of the
-- case row as it stands, in the writer's own parlour.
--
-- Not asked of app_migrator. The demo and trial writers lay down a funeral
-- that closed months ago, lines and all, in one go and as the operator
-- (src/lib/demo/write-parlour.ts), as the trial's seeded people are
-- (20261010120100). The application never connects as app_migrator.
CREATE FUNCTION app_case_still_open() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'app_migrator' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Case"
    WHERE "id" = NEW."caseId" AND "tenantId" = NEW."tenantId" AND "status" = 'CLOSED'
  ) THEN
    RAISE EXCEPTION 'This case is closed. Reopen it before adding to it.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CaseLine_case_open"
  BEFORE INSERT ON "CaseLine"
  FOR EACH ROW EXECUTE FUNCTION app_case_still_open();
CREATE TRIGGER "ServiceEvent_case_open"
  BEFORE INSERT ON "ServiceEvent"
  FOR EACH ROW EXECUTE FUNCTION app_case_still_open();
CREATE TRIGGER "CollectionJob_case_open"
  BEFORE INSERT ON "CollectionJob"
  FOR EACH ROW EXECUTE FUNCTION app_case_still_open();
CREATE TRIGGER "MortuaryStay_case_open"
  BEFORE INSERT ON "MortuaryStay"
  FOR EACH ROW EXECUTE FUNCTION app_case_still_open();
