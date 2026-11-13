# Funeral Suite — security showcase

This repository is a **public, redacted slice** of a private product codebase.
It is not a fork. It has its own git history on purpose: a secret committed
privately cannot surface here, because there is no commit path between the
trees.

## What is here

- Postgres row-level security for multi-tenant isolation (`FORCE RLS`,
  a restrictive tenant policy with no `TO` clause, and separate roles for
  the application, a member's own pages and migrations, none of which can
  bypass it)
- `scripts/verify-boundary.ts`: CI breaks the boundary on purpose, inside
  rolled-back transactions, and fails if a break goes unnoticed
- The data-access layer that records who *read* a family's file, and writes
  refusals on a second connection so a rollback cannot erase them
- Staff and member sign-in through tenant-scoped sessions (argon2id + jose),
  with lockouts derived from the audit trail
- CI with gitleaks, typecheck, lint, a dependency-audit gate, and a real
  Postgres service container
- A written threat model of the tenant boundary, with STRIDE
- Ten short architecture decision records (`docs/adr/`), each with the
  check that proves it still holds

## What is not here

- Product roadmap, pricing, or prospect notes
- Demo seed scripts
- Any real parlour's data
- The Supabase `service_role` key (it bypasses RLS; it must never appear in
  any repository)

Synced from the private tree by `scripts/sync-showcase.ts` (allowlist only,
`gitleaks` before every commit).

Some documents here link to the plan, the handover log, the deploy runbook
or the tablet study. Those stay in the private repository.

Published for reading and review; all rights reserved (`LICENSE`).
