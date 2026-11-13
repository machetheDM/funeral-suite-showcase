-- A first call taken in the field, on the tablet (docs/PLAN.md §4: "A
-- first-call draft that syncs. It is not the full office form.").
--
-- It arrives as a draft in the office's Intake, not as a case. The tablet
-- never opens a case: two tablets, or a tablet and the office, could each
-- open one for the same death, and a second copy of a case is what the
-- plan rules out. A person at the office reads the draft and opens the
-- case once, from the names they type, as for a WhatsApp message.
--
-- The draft's id is made on the tablet, so a draft sent twice after a
-- lost answer is one draft (ON CONFLICT DO NOTHING in the data layer).
--
-- Who took it is kept on the row, for the office's drafts too. Until now a
-- draft said only where it came from, and the trail said who saved it.

ALTER TYPE "IntakeSource" ADD VALUE 'FIELD';

ALTER TABLE "IntakeDraft" ADD COLUMN "createdByUserId" UUID;

CREATE INDEX "IntakeDraft_tenantId_createdByUserId_idx" ON "IntakeDraft"("tenantId", "createdByUserId");

ALTER TABLE "IntakeDraft"
  ADD CONSTRAINT "IntakeDraft_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
