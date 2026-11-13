-- The parlour's own WhatsApp number, connected (docs/PLAN.md §5, 00:00:
-- "A WhatsApp message arrives. It becomes a case file with the deceased,
-- the informant, and a collection job, in under a minute").
--
-- A message sent to the parlour's WhatsApp Business number reaches
-- /whatsapp/webhook from Meta, signed with the app's secret, and lands in
-- Intake as a draft, exactly where a pasted message lands today. Nothing
-- opens a case: a person reads it, confirms the names and opens the case,
-- and asks for consent there, as before. Later messages from the same
-- number join the same open draft, so a family that writes three short
-- messages at 01:00 is one draft, not three.
--
-- A reply is written by a person in Intake and sent as written. Nothing
-- here answers anybody by itself.
--
-- WHAT IS ENFORCED HERE
--
--   1. One row per message, keyed on Meta's own id for it. Meta sends a
--      webhook again when it was not answered in time, and the second copy
--      must not be a second message (ON CONFLICT DO NOTHING in
--      src/lib/whatsapp/inbound.ts).
--   2. A message arrived (IN) names nobody of the parlour's; a reply (OUT)
--      names who sent it, and is text a person wrote.
--   3. The number is digits only, as Meta writes it; the words are at most
--      what WhatsApp itself allows.
--   4. Nothing is rewritten or deleted by the application: what a family
--      wrote, and what the parlour answered, stay as they were.
--   5. A message belongs to a draft of its own parlour (composite key).
--
-- Media is not stored. A voice note or a photo is kept as Meta's id for
-- it, and a person who presses Play fetches it from Meta for that moment.

CREATE TYPE "WhatsAppDirection" AS ENUM (
    'IN',
    'OUT'
);

CREATE TYPE "WhatsAppKind" AS ENUM (
    'TEXT',
    'VOICE',
    'AUDIO',
    'IMAGE',
    'VIDEO',
    'DOCUMENT',
    'LOCATION',
    'CONTACTS',
    'OTHER'
);

-- The composite foreign key below names a draft of the same parlour.
CREATE UNIQUE INDEX "IntakeDraft_tenantId_id_key" ON "IntakeDraft"("tenantId", "id");

CREATE TABLE "WhatsAppMessage" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "intakeDraftId" UUID NOT NULL,
    "direction" "WhatsAppDirection" NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "contactNumber" TEXT NOT NULL,
    "profileName" TEXT,
    "kind" "WhatsAppKind" NOT NULL,
    "body" TEXT,
    "mediaId" TEXT,
    "mediaType" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentByUserId" UUID,

    CONSTRAINT "WhatsAppMessage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WhatsAppMessage_numbers" CHECK (
        "contactNumber" ~ '^[0-9]{8,15}$'
        AND "lineId" ~ '^[0-9]{5,30}$'
        AND length("providerMessageId") BETWEEN 1 AND 200
    ),
    CONSTRAINT "WhatsAppMessage_words" CHECK (
        ("body" IS NULL OR length("body") BETWEEN 1 AND 4096)
        AND ("profileName" IS NULL OR length("profileName") BETWEEN 1 AND 200)
        AND ("kind" <> 'TEXT' OR "body" IS NOT NULL)
    ),
    CONSTRAINT "WhatsAppMessage_who" CHECK (
        ("direction" = 'IN' AND "sentByUserId" IS NULL)
        OR ("direction" = 'OUT' AND "sentByUserId" IS NOT NULL AND "kind" = 'TEXT' AND "mediaId" IS NULL)
    ),
    CONSTRAINT "WhatsAppMessage_media_shape" CHECK (
        ("mediaId" IS NULL AND "mediaType" IS NULL)
        OR ("mediaId" IS NOT NULL AND "kind" IN ('VOICE', 'AUDIO', 'IMAGE', 'VIDEO', 'DOCUMENT') AND length("mediaId") <= 200)
    )
);

CREATE UNIQUE INDEX "WhatsAppMessage_tenantId_providerMessageId_key" ON "WhatsAppMessage"("tenantId", "providerMessageId");
CREATE INDEX "WhatsAppMessage_tenantId_idx" ON "WhatsAppMessage"("tenantId");
CREATE INDEX "WhatsAppMessage_tenantId_intakeDraftId_idx" ON "WhatsAppMessage"("tenantId", "intakeDraftId");
CREATE INDEX "WhatsAppMessage_tenantId_lineId_contactNumber_idx" ON "WhatsAppMessage"("tenantId", "lineId", "contactNumber");

ALTER TABLE "WhatsAppMessage"
  ADD CONSTRAINT "WhatsAppMessage_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WhatsAppMessage"
  ADD CONSTRAINT "WhatsAppMessage_tenantId_intakeDraftId_fkey"
  FOREIGN KEY ("tenantId", "intakeDraftId") REFERENCES "IntakeDraft"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WhatsAppMessage"
  ADD CONSTRAINT "WhatsAppMessage_sentByUserId_fkey"
  FOREIGN KEY ("sentByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('WhatsAppMessage');

REVOKE UPDATE, DELETE ON "WhatsAppMessage" FROM app_user;
