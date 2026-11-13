# 0002. Separate database roles, none of which can bypass RLS

- Status: Accepted
- Decided: September 2026; `app_member` added 7 October 2026,
  `app_demo_reset` 5 November 2026

## Context

Row-level security ([0001](0001-tenant-isolation-in-postgres-rls.md)) is
worthless if the application connects as a role that owns the tables or has
`BYPASSRLS`. Supabase hands out a `service_role` key that does exactly that.
A member reading their own cover on their phone also needs a narrower
boundary than a staff member in the same parlour.

## Decision

| Role | Logs in? | What it is for |
|---|---|---|
| `app_migrator` | Yes | Owns the schema and runs migrations. Its credentials never reach a request path or GitHub |
| `app_user` | Yes | Serves every request. `NOBYPASSRLS`, owns nothing |
| `app_member` | No | A member's own pages. `app_user` switches into it with `SET LOCAL ROLE` for one transaction and does **not** inherit it. Restrictive policies bind it to one member |
| `app_demo_reset` | No | Resetting the demo parlour from the office. Its policies see only a `DEMO` parlour, so against a real parlour it deletes nothing |

The Supabase `service_role` key is never used by the app and never appears
in any repository.

## Alternatives considered

- **One application role.** Simpler, but a member page that forgot its
  filter would show the whole parlour's book.
- **Inheriting `app_member`.** Policies written `TO app_member` would then
  bind `app_user` too, and every staff query of the book would come back
  empty. `INHERIT FALSE` is load-bearing.

## Consequences

- Role setup lives in `db/init/01-roles.sql` (local, CI) and
  `db/hosted/01-roles.sql` (Supabase), not in migrations, because
  `app_migrator` is `NOCREATEROLE`.
- The hosted admin is not a superuser, which once broke every sign-in; CI
  now proves the hosted setup on a non-superuser admin.

## How we know it holds

- `npm run check:database`: read-only, runs as `app_user`, names any role
  holding a table or lookup it should not, and any inherited membership.
- `npm run prove:hosted-setup` in CI.
- `member-isolation` and `demo-reset-only-demo` checks, with matching breaks
  in `verify:boundary`.

Long form: [`HANDOVER.md` §6.1](../HANDOVER.md),
[`THREAT-MODEL.md` §5, §6, §8](../THREAT-MODEL.md).
