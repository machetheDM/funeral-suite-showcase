# 0001. Tenant isolation is enforced by Postgres row-level security

- Status: Accepted
- Decided: September 2026, before any product code

## Context

Every parlour is a tenant in one shared database. A parlour's book holds
members' ID numbers, dependants and claims; one parlour seeing another's is
the failure this business cannot survive. Application-level filtering
(`WHERE tenantId = ?` in every query) fails the first time somebody writes a
query in a hurry, and isolation cannot be retrofitted once data is mixed.

## Decision

- Every business table carries `tenantId`.
- Row-level security is enabled **and forced** on every such table, so even
  the table owner is bound by it.
- The tenant policy is **`RESTRICTIVE`** with **no `TO` clause**: it binds
  every role, and any permissive policy added later can only narrow access,
  never widen it.
- The tenant comes from a transaction-local setting (`app.tenant_id`),
  written only by `withActor`, which reads it from the signed session and
  has no tenant parameter at all.
- A migration secures a new table with `SELECT app_secure_tenant_table('…')`.
  A table without a policy fails the build.

## Alternatives considered

- **Schema or database per tenant.** Stronger separation, but migrations
  multiply per parlour and the free Supabase tier is one database.
- **Application filtering only.** Cheapest to write, and one forgotten
  `where` away from a breach.

## Consequences

- A bug in a page shows nothing rather than another parlour's data.
- Every test that touches data needs a real Postgres; SQLite and mocks
  cannot run RLS. Local and CI use Postgres 16 in Docker.
- Cross-tenant work (our own operator tasks) has no bypass and must run
  inside a tenant like everyone else.

## How we know it holds

- Two-tenant tests across `src/lib/db/*.test.ts` fail if a row crosses.
- `npm run verify:boundary` removes or weakens the boundary 27 ways inside
  rolled-back transactions and fails CI if any removal goes unnoticed.
- `npm run check:database` reports any table without the forced,
  restrictive policy.

Long form: [`ARCHITECTURE.md` §3](../ARCHITECTURE.md),
[`THREAT-MODEL.md` §3, §9](../THREAT-MODEL.md), [`HANDOVER.md` §6](../HANDOVER.md).
