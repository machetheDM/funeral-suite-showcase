-- The sign-in limit by address, moved from one replica's memory into the
-- database (docs/THREAT-MODEL.md §10; docs/PLAN.md, the security work
-- written down as owed).
--
-- Until now src/lib/auth/address-limit.ts counted attempts in a Map inside
-- the one running process. It was whole only while the app ran as one
-- replica, and it started again whenever the replica did, which with
-- scale-to-zero is after five quiet minutes. A second replica would have
-- given every guesser a second thirty tries. Held here, every replica
-- counts against the same rows and a restart forgets nothing.
--
-- WHY THIS IS THE ONE TABLE WITH NO tenantId
--
-- An attempt is counted before anybody is looked up: an unknown email has
-- no parlour, and counting only known ones would make the limit a way to
-- tell which emails are on somebody's book. So the count belongs to no
-- parlour, and row-level security has nothing to key on.
--
-- What keeps this from becoming a hole in the boundary is its shape, which
-- src/lib/db/boundary-checks.ts ("outside-tenants") holds exactly: these
-- four columns and no others, app_user granted SELECT, INSERT and DELETE
-- and nothing else, and no other role granted anything. A tenantId, a name,
-- an email or an UPDATE grant added later fails the build, and
-- scripts/verify-boundary.ts proves the check notices.
--
-- What a row holds: which door (staff, member, or the second step at an owner's or
-- admin's sign-in), a keyed hash of the
-- connecting address (HMAC-SHA-256 under SESSION_SECRET, so the table read
-- on its own does not give back anybody's IP address, which POPIA counts
-- as personal information), and when. Rows older than the window are
-- deleted by the next attempt from anywhere, so nothing here outlives
-- fifteen minutes by much.

CREATE TABLE "SignInAttempt" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "door" TEXT NOT NULL,
    "addressKey" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignInAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignInAttempt_door_known" CHECK ("door" IN ('staff', 'member', 'second-step')),
    -- A hex HMAC and nothing else: an address written here in the clear,
    -- or an email, is refused by the database, not only by the code.
    CONSTRAINT "SignInAttempt_address_is_a_hash" CHECK ("addressKey" ~ '^[0-9a-f]{64}$')
);

CREATE INDEX "SignInAttempt_door_addressKey_at_idx" ON "SignInAttempt"("door", "addressKey", "at");
CREATE INDEX "SignInAttempt_at_idx" ON "SignInAttempt"("at");

GRANT SELECT, INSERT, DELETE ON "SignInAttempt" TO app_user;
