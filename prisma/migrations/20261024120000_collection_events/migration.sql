-- What happens on a collection, as it happens, from the tablet (docs/PLAN.md
-- §4, "Future — Android tablet for parlour staff": "Collection: arrived,
-- collected, and a note, on the collection the office already opened").
--
-- An event, not an edit. The tablet may tap Arrived with no signal and
-- send it an hour later; two tablets may tap Collected on the same job.
-- Both are true things that happened, so each is a row and none rewrites
-- another (the plan: "The tablet's collection and mortuary events still
-- append, because those are events, not a balance").
--
-- The id is made on the tablet, before anything is sent. A tablet that
-- loses the answer to a sync sends the same event again, with the same id,
-- and the primary key keeps it to one row. Without that, a weak signal is
-- exactly how a collection gets recorded twice.
--
-- Two times. happenedAt is the tablet's clock when the person tapped:
-- what the family and the office want to know. receivedAt is the
-- database's, when it arrived. A tablet's clock can be wrong, so
-- happenedAt is refused if it is ahead of the database by more than five
-- minutes, or more than fourteen days behind it.

CREATE TYPE "CollectionEventKind" AS ENUM (
    'ARRIVED',
    'COLLECTED',
    'NOTE'
);

-- The composite foreign key below names a job of the same parlour.
CREATE UNIQUE INDEX "CollectionJob_tenantId_id_key" ON "CollectionJob"("tenantId", "id");

CREATE TABLE "CollectionEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "collectionJobId" UUID NOT NULL,
    "kind" "CollectionEventKind" NOT NULL,
    "note" TEXT,
    "happenedAt" TIMESTAMP(3) NOT NULL,
    -- Set by the database's own clock.
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedByUserId" UUID NOT NULL,

    CONSTRAINT "CollectionEvent_pkey" PRIMARY KEY ("id"),
    -- IS NOT NULL spelled out: a CHECK that comes to NULL passes, and a
    -- note of only spaces is NULL by the time it is checked.
    CONSTRAINT "CollectionEvent_note_when_a_note" CHECK (
        ("kind" <> 'NOTE' OR "note" IS NOT NULL)
        AND ("note" IS NULL OR length(btrim("note")) BETWEEN 1 AND 500)
    )
);

CREATE INDEX "CollectionEvent_tenantId_idx" ON "CollectionEvent"("tenantId");
CREATE INDEX "CollectionEvent_tenantId_collectionJobId_idx" ON "CollectionEvent"("tenantId", "collectionJobId");

ALTER TABLE "CollectionEvent"
  ADD CONSTRAINT "CollectionEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CollectionEvent"
  ADD CONSTRAINT "CollectionEvent_tenantId_collectionJobId_fkey"
  FOREIGN KEY ("tenantId", "collectionJobId") REFERENCES "CollectionJob"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CollectionEvent"
  ADD CONSTRAINT "CollectionEvent_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('CollectionEvent');

-- What happened stays as it was sent. A wrong tap is followed by a note.
REVOKE UPDATE, DELETE ON "CollectionEvent" FROM app_user;

CREATE FUNCTION app_collection_event_arrives() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  job_status "CollectionJobStatus";
  now_utc timestamp(3);
BEGIN
  -- FOR UPDATE: a Collected that moves the job queues behind the office
  -- cancelling it at the same moment, and is then refused.
  SELECT "status" INTO job_status
  FROM "CollectionJob"
  WHERE "id" = NEW."collectionJobId" AND "tenantId" = NEW."tenantId"
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A collection event names a collection of its own parlour.';
  END IF;
  IF job_status = 'CANCELLED' AND current_user <> 'app_migrator' THEN
    RAISE EXCEPTION 'The office cancelled this collection. Phone the office.';
  END IF;
  now_utc := app_now_utc();
  IF NEW."happenedAt" > now_utc + interval '5 minutes' THEN
    RAISE EXCEPTION 'This tablet''s clock is ahead. Set the date and time on the tablet, then send again.';
  END IF;
  IF NEW."happenedAt" < now_utc - interval '14 days' THEN
    RAISE EXCEPTION 'This was tapped more than fourteen days ago. Tell the office what happened instead.';
  END IF;
  NEW."note" := NULLIF(btrim(NEW."note"), '');
  NEW."receivedAt" := now_utc;
  IF NEW."kind" = 'COLLECTED' AND job_status IN ('PENDING', 'ASSIGNED') THEN
    UPDATE "CollectionJob" SET "status" = 'DONE', "routeOrder" = NULL
    WHERE "id" = NEW."collectionJobId" AND "tenantId" = NEW."tenantId";
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CollectionEvent_arrives"
  BEFORE INSERT ON "CollectionEvent"
  FOR EACH ROW EXECUTE FUNCTION app_collection_event_arrives();
