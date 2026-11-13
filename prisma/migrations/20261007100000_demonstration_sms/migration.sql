-- Demonstration SMS: the first messages that leave the system.
--
-- BulkSMS sends a demonstration message to the stand-in it is addressed to,
-- and nothing else. A message to a member is still written and kept, never
-- sent: going live needs the preview, the advice in docs/PLAN.md §4 and a
-- deliberate act by the owner, and none of those is built.
--
-- So the database, not the sender, decides what may leave. Three CHECKs,
-- because each is a way a real person gets a message they should not, or a
-- parlour believes something went that did not:
--
--   1. Only a demonstration is ever past WAITING. A live message cannot be
--      marked as sending, sent or delivered, whatever the code says. The
--      live slice replaces this constraint on purpose; nothing drifts into it.
--   2. Only SMS is ever past WAITING. There is no WhatsApp sender.
--   3. Sent or delivered names the provider's id for it, and failed says why.
--      "Sent" with nothing to look up is a claim nobody can check.
--
-- The existing guard (app_member_message_guard) already holds a
-- demonstration to its stand-in's number on every UPDATE, so a status change
-- cannot readdress one.
--
-- Handwritten.

-- Postgres will not use a new enum value in the transaction that adds it, so
-- nothing below names SENDING; the CHECKs are written by what is allowed.
ALTER TYPE "MessageStatus" ADD VALUE 'SENDING' AFTER 'WAITING';

ALTER TABLE "MemberMessage"
  ADD COLUMN "providerMessageId" TEXT,
  ADD COLUMN "deliveredAt" TIMESTAMP(3),
  ADD COLUMN "statusCheckedAt" TIMESTAMP(3);

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_only_demonstrations_leave"
  CHECK ("demonstration" OR "status" IN ('HELD', 'WAITING'));

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_only_sms_leaves"
  CHECK ("status" IN ('HELD', 'WAITING') OR "channel" = 'SMS');

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_sent_has_provider_id"
  CHECK ("status" NOT IN ('SENT', 'DELIVERED') OR "providerMessageId" IS NOT NULL);

ALTER TABLE "MemberMessage"
  ADD CONSTRAINT "MemberMessage_failed_says_why"
  CHECK ("status" <> 'FAILED' OR "reason" IS NOT NULL);

-- The sender looks for what is waiting in one parlour; the delivery check
-- looks for what was sent and not yet settled.
CREATE INDEX "MemberMessage_tenantId_status_idx" ON "MemberMessage"("tenantId", "status");
