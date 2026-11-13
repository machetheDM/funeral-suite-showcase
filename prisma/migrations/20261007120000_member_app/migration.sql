-- The member app, milestone 1: a member reads their own cover on their own
-- phone (docs/PLAN.md §4, "The member app").
--
-- The office gives a member a one-time code. On their phone they type it in
-- and choose a 6-digit PIN, and that phone is enrolled. After that the
-- phone asks only for the PIN. What they then see is read-only: the months
-- their premium was received or not, the people their cover includes, and
-- the certificate and statements the office already issued them.
--
-- WHAT IS ENFORCED HERE, AND WHY HERE
--
--   1. A member's pages run as app_member, a role whose policies bind it to
--      one member and not merely one parlour. A member page that forgets to
--      filter still sees one person's cover; one that forgets to say whose
--      sees nobody's. db/init/01-roles.sql makes the role. A migration
--      cannot: app_migrator may not create roles.
--
--   2. app_member may read five tables about a member and the parlour's
--      letterhead, and may append to the audit trail as itself. Nothing else,
--      and nothing on the tables that hold codes, PIN hashes or tokens.
--      Sign-in runs as app_user, the way staff sign-in does.
--
--   3. Every new row names its member together with its parlour, and the
--      foreign key checks the pair. A foreign key is checked past row-level
--      security, so a key on memberId alone would accept another parlour's
--      member: a code issued in a LIVE parlour could have enrolled a phone
--      into the DEMO one. The pair cannot.
--
--   4. One open code per member, one phone per code, and a PIN that is only
--      ever stored as argon2id.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table, so
-- they cannot ship without FORCE RLS and the RESTRICTIVE tenant policy.

-- ---------------------------------------------------------------------------
-- Before anything: the roles file has been run again
-- ---------------------------------------------------------------------------
--
-- This migration needs app_member, and an installer that allows the three
-- member lookups. Both come from the roles file, which a migration cannot
-- run: app_migrator may not create roles. A database made before 7 October
-- 2026 has neither until db/hosted/01-roles.sql is run again on it, as its
-- admin role (docs/DEPLOY.md, step 2). Checked here, first, so a database
-- that missed that step stops before a single table is made, with a sentence
-- that says what to do, rather than halfway through with a grant to a role
-- that does not exist.
--
-- Prisma records a stopped attempt as failed and will not try again until
-- told it was rolled back. Nothing was made, so it was:
--   npx prisma migrate resolve --rolled-back 20261007120000_member_app
-- then migrate again. Proven on a copy of main's database whose admin is not
-- a superuser, as Supabase's is not.

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_member') THEN
    RAISE EXCEPTION
      'app_member does not exist. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, as postgres), then npx prisma migrate resolve --rolled-back 20261007120000_member_app, then migrate again.';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'app_install_auth_lookup'
      AND pg_get_functiondef(p.oid) LIKE '%member_session%'
  ) THEN
    RAISE EXCEPTION
      'app_install_auth_lookup does not allow the member lookups yet. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, as postgres), then npx prisma migrate resolve --rolled-back 20261007120000_member_app, then migrate again.';
  END IF;
END;
$guard$;

-- ---------------------------------------------------------------------------
-- The member context
-- ---------------------------------------------------------------------------
--
-- The twin of app_current_tenant(). NULL when unset, and NULL equals nothing,
-- so a member transaction that never named its member sees no rows at all.
-- Left executable by PUBLIC, like app_current_tenant(): policies call it as
-- the role that is querying, and that is app_member.

CREATE FUNCTION app_current_member() RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$
    SELECT NULLIF(current_setting('app.member_id', true), '')::uuid
  $$;

-- What app_member may read of a table about members, in one place so every
-- such table gets the same three statements:
--
--   GRANT SELECT, and nothing more.
--   member_isolation: RESTRICTIVE and TO app_member, so it is AND-ed with
--     tenant_isolation for the member and never touches a staff query.
--     Not named tenant_isolation: the boundary checks read that name as
--     "binds every role", and this one deliberately does not.
--   member_read: the PERMISSIVE policy without which a RESTRICTIVE one lets
--     nothing through at all.
CREATE FUNCTION app_secure_member_table(p_table text, p_member_column text) RETURNS void
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  EXECUTE format('GRANT SELECT ON public.%I TO app_member', p_table);
  EXECUTE format(
    'CREATE POLICY member_isolation ON public.%I AS RESTRICTIVE TO app_member'
    '  USING (%I = app_current_member())'
    '  WITH CHECK (%I = app_current_member())',
    p_table, p_member_column, p_member_column);
  EXECUTE format(
    'CREATE POLICY member_read ON public.%I AS PERMISSIVE FOR SELECT TO app_member'
    '  USING (true)',
    p_table);
END;
$fn$;

REVOKE ALL ON FUNCTION app_secure_member_table(text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- A member is named with their parlour
-- ---------------------------------------------------------------------------
--
-- The target the new foreign keys point at. id is already unique; the pair
-- is unique because id is, and it is what lets a key carry the parlour too.

CREATE UNIQUE INDEX "Member_tenantId_id_key" ON "Member"("tenantId", "id");

-- ---------------------------------------------------------------------------
-- The one-time code the office gives
-- ---------------------------------------------------------------------------
--
-- Only its SHA-256 is kept. The code is shown once, to the member at the
-- desk, and is useless after it has enrolled a phone, after it expires, or
-- after the office issues another.
--
-- codeHash is unique across every parlour, not per parlour: enrolment finds
-- the code before any parlour is known, the same reason Session.tokenHash is.

CREATE TABLE "MemberAccessCode" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "memberId" UUID NOT NULL,
  "codeHash" TEXT NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "issuedByUserId" UUID NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "MemberAccessCode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MemberAccessCode_expires_after_issue" CHECK ("expiresAt" > "issuedAt"),
  -- A code is either used or withdrawn, never both.
  CONSTRAINT "MemberAccessCode_used_or_revoked" CHECK ("usedAt" IS NULL OR "revokedAt" IS NULL)
);

CREATE UNIQUE INDEX "MemberAccessCode_codeHash_key" ON "MemberAccessCode"("codeHash");
CREATE INDEX "MemberAccessCode_tenantId_idx" ON "MemberAccessCode"("tenantId");
CREATE INDEX "MemberAccessCode_tenantId_memberId_idx" ON "MemberAccessCode"("tenantId", "memberId");
-- One open code per member. Issuing a new one has to withdraw the old one
-- first, so two codes for one person can never both be waiting in a drawer.
-- An expired code that nobody withdrew still counts as open here: issuing
-- withdraws it like any other. now() cannot appear in an index.
CREATE UNIQUE INDEX "MemberAccessCode_one_open_per_member"
  ON "MemberAccessCode"("tenantId", "memberId")
  WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;

ALTER TABLE "MemberAccessCode"
  ADD CONSTRAINT "MemberAccessCode_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberAccessCode"
  ADD CONSTRAINT "MemberAccessCode_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberAccessCode"
  ADD CONSTRAINT "MemberAccessCode_issuedByUserId_fkey"
  FOREIGN KEY ("issuedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('MemberAccessCode');

-- ---------------------------------------------------------------------------
-- The phone a code enrolled
-- ---------------------------------------------------------------------------
--
-- The phone holds a long random token in a cookie; this row holds its
-- SHA-256 and the member's PIN, as argon2id. Either alone opens nothing:
-- the token without the PIN is a phone somebody else picked up, and the
-- PIN without the token is six digits typed into a browser that was never
-- enrolled.
--
-- The PIN belongs to the phone, not to the member. A new code enrols a new
-- phone with a new PIN and ends every phone before it, which is also how a
-- forgotten PIN is put right: at the office, by somebody who can see who is
-- asking.

CREATE TABLE "MemberDevice" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "memberId" UUID NOT NULL,
  "accessCodeId" UUID NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "pinHash" TEXT NOT NULL,
  "enrolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "MemberDevice_pkey" PRIMARY KEY ("id"),
  -- The same rule password.ts follows for staff: argon2id, never a fast
  -- hash. Six digits under a fast hash are a million guesses away.
  CONSTRAINT "MemberDevice_pinHash_argon2id" CHECK ("pinHash" LIKE '$argon2id$%'),
  CONSTRAINT "MemberDevice_expires_after_enrolment" CHECK ("expiresAt" > "enrolledAt")
);

CREATE UNIQUE INDEX "MemberDevice_tokenHash_key" ON "MemberDevice"("tokenHash");
-- One phone per code, a second time, in the database. The code is claimed
-- in the same transaction that writes this row; if two phones raced with
-- the same code, one of them stops here.
CREATE UNIQUE INDEX "MemberDevice_accessCodeId_key" ON "MemberDevice"("accessCodeId");
CREATE UNIQUE INDEX "MemberDevice_tenantId_memberId_id_key" ON "MemberDevice"("tenantId", "memberId", "id");
CREATE INDEX "MemberDevice_tenantId_idx" ON "MemberDevice"("tenantId");
CREATE INDEX "MemberDevice_tenantId_memberId_idx" ON "MemberDevice"("tenantId", "memberId");

ALTER TABLE "MemberDevice"
  ADD CONSTRAINT "MemberDevice_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberDevice"
  ADD CONSTRAINT "MemberDevice_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberDevice"
  ADD CONSTRAINT "MemberDevice_accessCodeId_fkey"
  FOREIGN KEY ("accessCodeId") REFERENCES "MemberAccessCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('MemberDevice');

-- ---------------------------------------------------------------------------
-- A sign-in on an enrolled phone
-- ---------------------------------------------------------------------------
--
-- Short-lived, and only ever opened by the right PIN on that phone. The key
-- to the device carries the member and the parlour too, so a session can
-- never belong to a phone of somebody else's.

CREATE TABLE "MemberSession" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "memberId" UUID NOT NULL,
  "deviceId" UUID NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "MemberSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MemberSession_expires_after_start" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "MemberSession_tokenHash_key" ON "MemberSession"("tokenHash");
CREATE INDEX "MemberSession_tenantId_idx" ON "MemberSession"("tenantId");
CREATE INDEX "MemberSession_tenantId_deviceId_idx" ON "MemberSession"("tenantId", "deviceId");

ALTER TABLE "MemberSession"
  ADD CONSTRAINT "MemberSession_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberSession"
  ADD CONSTRAINT "MemberSession_tenantId_memberId_deviceId_fkey"
  FOREIGN KEY ("tenantId", "memberId", "deviceId") REFERENCES "MemberDevice"("tenantId", "memberId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('MemberSession');

-- ---------------------------------------------------------------------------
-- The audit trail, with a member as the one who read
-- ---------------------------------------------------------------------------
--
-- actorId is a staff user everywhere it is set, and stays so. A member is a
-- different kind of person and gets a column of their own, so "who looked
-- at this family's file" can say "the member, on their own phone" without
-- anyone having to guess which kind of id a row holds. No foreign key, for
-- the reason actorId has none: the trail outlives what it names.

ALTER TABLE "AuditLog" ADD COLUMN "actorMemberId" UUID;

ALTER TABLE "AuditLog"
  ADD CONSTRAINT "AuditLog_one_kind_of_actor"
  CHECK ("actorId" IS NULL OR "actorMemberId" IS NULL);

CREATE INDEX "AuditLog_tenantId_actorMemberId_at_idx" ON "AuditLog"("tenantId", "actorMemberId", "at");

-- A member appends as themselves and reads back only what they wrote
-- (Prisma's INSERT ... RETURNING needs the row to pass a SELECT policy).
-- Staff reads of their file have no actorMemberId and stay invisible to
-- them. No UPDATE and no DELETE policy, for a member as for anybody.
GRANT SELECT, INSERT ON "AuditLog" TO app_member;
CREATE POLICY member_isolation ON "AuditLog" AS RESTRICTIVE TO app_member
  USING ("actorMemberId" = app_current_member())
  WITH CHECK (
    "actorMemberId" = app_current_member()
    AND "actorId" IS NULL
    AND "actorEmail" IS NULL
  );
CREATE POLICY member_read ON "AuditLog" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);
CREATE POLICY member_append ON "AuditLog" AS PERMISSIVE FOR INSERT TO app_member
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- What a member may read
-- ---------------------------------------------------------------------------

SELECT app_secure_member_table('Member', 'id');
SELECT app_secure_member_table('Dependant', 'memberId');
SELECT app_secure_member_table('PremiumEvent', 'memberId');
SELECT app_secure_member_table('Certificate', 'memberId');
SELECT app_secure_member_table('MemberStatement', 'memberId');

-- The parlour's letterhead: its name and how to reach it. A fact about the
-- parlour, not about a person, so tenant_isolation alone scopes it.
GRANT SELECT ON "TenantBranding" TO app_member;
CREATE POLICY member_read ON "TenantBranding" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);

-- ---------------------------------------------------------------------------
-- The three lookups a member's phone needs before any parlour is known
-- ---------------------------------------------------------------------------
--
-- Each takes one hash and returns at most one row of ids and times. None
-- returns a name, and none returns the PIN hash: the PIN is checked after
-- the parlour is known, inside it, under row-level security. Owned by the
-- role that sees past row-level security, through the installer, for the
-- reason every lookup is (db/init/01-roles.sql).

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_member_access_code(p_code_hash text)
  RETURNS TABLE (
    id uuid,
    "tenantId" uuid,
    "memberId" uuid,
    "expiresAt" timestamp,
    "usedAt" timestamp,
    "revokedAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT c.id, c."tenantId", c."memberId", c."expiresAt", c."usedAt", c."revokedAt"
    FROM "MemberAccessCode" c
    WHERE c."codeHash" = p_code_hash
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a member enrolling a phone: one code hash in, at most one row of ids and times out, before any tenant context exists. Returns no name. Owned by a role RLS does not apply to because FORCE RLS means an app_migrator-owned definer sees nothing. Widening it is the boundary failing open.'
);

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_member_device(p_token_hash text)
  RETURNS TABLE (
    id uuid,
    "tenantId" uuid,
    "memberId" uuid,
    "expiresAt" timestamp,
    "revokedAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT d.id, d."tenantId", d."memberId", d."expiresAt", d."revokedAt"
    FROM "MemberDevice" d
    WHERE d."tokenHash" = p_token_hash
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for an enrolled phone: one token hash in, at most one row of ids and times out, before any tenant context exists. Returns no PIN hash and no name: the PIN is checked inside the parlour, under RLS. Widening it is the boundary failing open.'
);

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_member_session(p_token_hash text)
  RETURNS TABLE (
    id uuid,
    "tenantId" uuid,
    "memberId" uuid,
    "deviceId" uuid,
    "expiresAt" timestamp,
    "revokedAt" timestamp,
    "deviceExpiresAt" timestamp,
    "deviceRevokedAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT s.id, s."tenantId", s."memberId", s."deviceId", s."expiresAt", s."revokedAt",
           d."expiresAt", d."revokedAt"
    FROM "MemberSession" s
    JOIN "MemberDevice" d ON d.id = s."deviceId"
    WHERE s."tokenHash" = p_token_hash
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a member signed in on their phone: one token hash in, at most one row of ids and times out, before any tenant context exists. Carries the phone''s own end so a phone the office ended cannot keep a session open. Widening it is the boundary failing open.'
);

SELECT app_let_lookups_read('MemberAccessCode');
SELECT app_let_lookups_read('MemberDevice');
SELECT app_let_lookups_read('MemberSession');
