# Threat model — tenant boundary, login lookups, operator role

**Written 21 September 2026**, while the decisions are still cheap to write
down. This is the artefact, not the paperwork. The product is a funeral
parlour's book and case files; the question this document answers is *what
actually has to go right for one parlour not to see another*.

Scope is Phase 0: Postgres row-level security, the two database roles, the
credentials session, the pre-context login lookups, and the demo tenant.
Members, claims, and the language layer are out until they exist. A threat
that only appears once those exist is named as a gap, not invented as a
control.

---

## 1. What is being protected

| Asset | Why it matters |
|---|---|
| A family's member and case rows | The book of one parlour, and who died, in another parlour's hands |
| `AuditLog` | The answer to "who looked at this family's file". Editable, it answers nothing |
| Password hashes | Argon2id, but still a dump of the book if they leak with emails |
| Session token (in the cookie, not in the table) | A working login. The table stores only SHA-256 |
| `MIGRATE_DATABASE_URL` | The operator connection. It cannot read two parlours at once, but it can change the boundary itself |
| The Supabase `service_role` key | Turns RLS off by design. It must never appear in this repository or in a request path |

There is no role in this database that can read two parlours at once. That is
the invariant. Every threat below is a way of quietly giving that up.

---

## 2. Who is in the picture

| Actor | What they have | What they must not get |
|---|---|---|
| Parlour staff (Owner / Admin / Staff / Driver) | A session cookie, `app_user`, one `tenantId` | Another parlour's rows, even by URL, header, or form field |
| Operator (`app_migrator`) | Schema ownership, migrations, POPIA erasure on `AuditLog` | A query that fans out across tenants; `BYPASSRLS`; `UPDATE` on `AuditLog` |
| Superuser (`postgres`) | The only role that actually bypasses FORCE RLS | Any widening of the two lookup functions it owns |
| Attacker with a cookie | Whatever `requireActor` will accept | A forged cookie, a recycled revoked session, another tenant |
| Attacker without an account | The login form | Whether an email is on the book; a tenant id |
| CI / GitHub Actions | Throwaway Postgres, committed local-dev passwords | Supabase credentials, `service_role`, a real parlour's connection string |
| Future cross-tenant job | Does not exist | An exemption smuggled into `app_migrator` at 11pm |

---

## 3. The GUC injection path

Every tenant-scoped transaction starts with:

```sql
SELECT set_config('app.tenant_id', $1, true);
```

The policies read `app_current_tenant()`, which is
`NULLIF(current_setting('app.tenant_id', true), '')::uuid`. If that setting
can be made to hold another parlour's id, the rest of the boundary is
theatre.

**Why `set_config` and not `SET`.** `SET app.tenant_id = ...` takes a
literal. Passing a value means concatenating SQL. A tenant id that arrived
from a session is still a string that will one day be refactored to arrive
from somewhere else. `set_config` is an ordinary function; the value binds
as a parameter. Prisma's tagged template in `withTenant` is that binding.
Building the statement with a template string, or interpolating into
`$executeRawUnsafe`, is the injection.

**Why the third argument is `true`.** `is_local` scopes the setting to the
current transaction. A session-scoped `SET` survives the request.
Connections are pooled — by `pg` here, and by Supabase's pooler in front of
it in production — so the next request to borrow that connection inherits
the previous parlour. Two tenants, one connection, no error, and the first
anybody hears of it is a family's record in the wrong system.

**Why the value is a UUID before it reaches Postgres.** A malformed setting
fails inside `app_current_tenant()`'s `::uuid` cast, which surfaces as a
policy error on whichever query happened to run first. The application
rejects it in `withTenant` so the failure is local and readable. That is
not the control; parameterisation and `is_local` are.

**What does not set the GUC.** `proxy.ts` does not. Login does not, until
the lookup has returned a user and `withActor` opens that user's tenant.
A route parameter, a header, or a form field cannot be passed into
`withActor` because `withActor` has no tenant parameter. The tenant comes
from the `Actor`, and the actor comes from the session row.

---

## 4. What the Supabase pooler changes

Locally the app talks to Postgres on one connection per `pg` Pool client.
In production the same code will talk through Supabase's pooler (Supavisor).

| Mode | Port (typical) | What happens to `set_config` |
|---|---|---|
| Session | 5432, direct | The connection is yours. A *session*-scoped setting would stick until you close it. `is_local` still clears at COMMIT/ROLLBACK |
| Transaction | 6543, pooler | The server connection is returned to the pool at transaction end. A session-scoped `SET` would leak to the next tenant that borrows it. `SET LOCAL` / `set_config(..., true)` is the only pairing that is safe |

The pooler does not weaken RLS. It makes a forgotten `is_local` flag
catastrophic instead of merely sloppy, because the next borrower is a
different parlour rather than the same request's next query.

**Do not switch the application to the session pooler to "make SET work".**
That hides the bug in development-sized traffic and detonates it under
load. Keep transaction pooling, keep `is_local`.

The pooler also does not make `SECURITY DEFINER` safer or worse; lookup
functions are still one statement. Transaction pooling forbids session
features (`LISTEN`, session `SET`, prepared statements across requests)
that this codebase does not use.

---

## 5. What the `SECURITY DEFINER` login functions expose

Login has to find a user *before* `app.tenant_id` exists. FORCE RLS means
even `app_migrator` sees zero rows with the GUC unset, and
`SET row_security = off` raises. Empirically verified; see the comments in
`prisma/migrations/20260920223000_authentication/migration.sql`.

The sanctioned exception is two functions, owned by `postgres`:

- `app_lookup_user_for_login(email)` → at most one `User` row
- `app_lookup_session_for_auth(token_hash)` → at most one `Session` ⋈ `User` row

They return `passwordHash`, `role`, `disabledAt`, `tenantId`. That is the
entire extra privilege `app_user` has over ordinary RLS.

| Property | What goes wrong without it |
|---|---|
| Owned by `postgres`, not `app_migrator` | The definer is FORCE-bound and login returns nobody. The tempting fix is `BYPASSRLS` or dropping FORCE |
| `SET search_path = public` | A caller creates a spoof `"User"` on an earlier path and the definer reads that instead |
| `EXECUTE` granted to `app_user` only; `PUBLIC` revoked | Any role in the database can run the one function allowed to see past RLS |
| `LIMIT 1` and a single equality predicate | A widened `WHERE`, a missing predicate, or a second query is a dump of the book |
| Installed via `app_install_auth_lookup`, which refuses any other name | Migrations cannot `CREATE FUNCTION` as postgres; a general "run SQL as superuser" helper is a root shell |

`LOGIN_FAILED` is written only when the lookup found a user. An unknown
email has no parlour, and `AuditLog` is tenant-scoped, so there is no
honest place to record it. The generic error string is load-bearing: a
different message for "no such user" is how you enumerate the book. A dummy
argon2 verify still runs so the timing matches a known email with a wrong
password.

Widening either function — extra arguments, a second table, dropping
`search_path`, granting `EXECUTE` to `PUBLIC`, adding `BYPASSRLS` to a
role so you can skip this — is the boundary failing open. It will look like
a permissions fix.

---

## 6. What an operator with `app_migrator` can actually do

`app_migrator` owns every table. Without FORCE RLS that would mean it is
exempt from every policy. With FORCE, and with the tenant policy written
`RESTRICTIVE` and *without* a `TO` clause, the operator is inside exactly
one tenant at a time, same as everyone else.

**Can:**

- Run migrations. This is the real privilege. A migration can `DROP POLICY`,
  `CREATE ROLE … BYPASSRLS`, or rewrite `app_lookup_user_for_login`. The
  control is review, `rls-structure.test.ts`, and `npm run verify:boundary`,
  not a hope that the operator will not.
- `SELECT` / `INSERT` / `UPDATE` / `DELETE` on business tables, inside a
  tenant context they opened.
- `DELETE` from `AuditLog` — POPIA erasure and retention. Deliberate,
  logged as an operator action, not an application path.
- `CREATEDB`, because `prisma migrate dev` builds a shadow database.

**Cannot:**

- `BYPASSRLS` (role flag is off).
- `CREATEROLE` / `SUPERUSER`. They cannot mint a role that escapes this.
- `UPDATE` `AuditLog`. No policy exists for any role. Correcting an entry
  means appending a correction.
- See two parlours in one query. Opening no context returns nothing; opening
  one context returns that parlour.
- Reach this connection from a request. Prisma 7 reads `prisma.config.ts`
  only for migrations; the client builds its own adapter from
  `DATABASE_URL`. `client.ts` throws if that URL contains `app_migrator`.

Compromise of `MIGRATE_DATABASE_URL` is therefore **schema rewrite**, not
silent cross-tenant read. Treat it like a deploy key. It belongs in the
platform secret store, never in a request path, never in CI against the
real project.

The Supabase `service_role` key is worse: it bypasses RLS without writing a
migration. It is not in `.env.example` and must not be.

---

## 7. Session cookie, rotation, disabled users

The cookie is a `jose`-signed JWT wrapping a random token. The table stores
SHA-256 of the token. Without the signature, anyone who can set a cookie
could present a guessed hash. Without the hash, a dump of `Session` is a
pile of working cookies.

`proxy.ts` checks that the cookie is *present*. It does not call Prisma,
because Next 16 may deploy proxy to a CDN. A present cookie is not a
session; `requireActor` is. That gap is deliberate. Tests call `proxy()`
with a garbage cookie and assert it is treated as present.

Login revokes every other unrevoked session for that user before inserting
the new one. Logout sets `revokedAt`. A disabled user (`disabledAt` set)
fails login with the same generic error as a wrong password, and
`requireActor` rejects a cookie whose user has since been disabled.

---

## 8. Demo tenant

Same database, `Tenant.kind = DEMO`, well-known id
`dddddddd-dddd-4ddd-8ddd-dddddddddddd`. The seed refuses to run without
`ALLOW_DEMO_SEED`, defaults to `--dry-run`, and re-checks `kind = DEMO` at
the moment of writing. A test asserts demo member ids never appear in an
aggregate of `LIVE` parlours. Forgetting `liveTenants()` is how fictional
people inflate "how many paid-up members do I have".

---

## 9. STRIDE against the boundary

| | Threat | Control | Residual |
|---|---|---|---|
| **S** | Stolen or forged session cookie | jose signature; hashed token; rotation on login; revoke on logout; `disabledAt` checked on restore | A stolen *unrevoked* cookie works until expiry or rotation. No binding to device |
| **S** | Email enumeration at login | One error string; dummy argon2 verify; no audit row for unknown email | Timing is closer, not identical, under load |
| **T** | Tenant id in a URL / header / form | `withActor` has no tenant parameter; actor comes from the session row | A bug that constructs an `Actor` by hand still has RLS behind it |
| **T** | GUC concatenation / session-scoped SET | Parameterised `set_config(..., true)` | `$executeRawUnsafe` would bypass this. Do not add it |
| **T** | Pooler leaking tenant GUC | `is_local`; transaction pooling | A future session-level `SET` somewhere else in the codebase |
| **R** | Editing the trail | No `UPDATE` policy on `AuditLog` for any role; `app_user` has no UPDATE/DELETE grant | Operator `DELETE` for POPIA. Denied access is not yet recorded (Phase 1) |
| **I** | Cross-tenant SELECT | FORCE RLS; RESTRICTIVE policy; no `TO` clause; two roles; structural + isolation tests; `verify:boundary` | A migration that drops the policy ships if nobody runs the suite |
| **I** | Login lookup dump | One email or one hash in; `LIMIT 1`; EXECUTE to `app_user` only | Superuser can still `SELECT` anything. Protect `postgres` |
| **I** | Demo data on a live report | `kind = DEMO`; `liveTenants()`; seed refuses non-DEMO | A future aggregate that does not call `liveTenants` |
| **D** | (out of scope for Phase 0) | — | Login is not rate-limited yet |
| **E** | Pointing the app at `app_migrator` | Prisma 7 split; `client.ts` throws on `app_migrator` in `DATABASE_URL` | An operator running ad-hoc SQL as migrator, inside one tenant |
| **E** | Auth.js adapter tables with no `tenantId` | Rejected. Hand-rolled session. Structural test fails a new table without RLS | Re-introducing Auth.js "just for credentials" |

---

## 10. What this does not yet cover

- **Denied access is not audited.** An authorization throw rolls its own
  record back. Needs a second connection; belongs with role checks in
  Phase 1.
- **Login form has not been exercised in a real Next request.** Unit tests
  cover `login`, `logout`, rotation, disabled users, and `proxy()` as a
  function. The matcher in `proxy.ts` is Next wiring and is untested here.
- **No rate limit, lockout, or IP binding** on credentials login.
- **Keep-alive against Supabase pause is wired, not yet pointed at Supabase.**
  `scripts/supabase-keep-alive.ts` and the weekly GitHub Action exist and were
  smoke-tested against local Docker. They need the repository secret
  `DATABASE_URL` (app_user only) before they protect a real free project.
- **Showcase sync is built; the public remote is not.**
  `scripts/sync-showcase.ts` copies an allowlist into a sibling directory with
  its own git history and runs gitleaks before committing. Creating and
  pushing the public GitHub repo is left to the human.

If a control above is only in this file and not in a test or a migration,
it is not a control. Check.
