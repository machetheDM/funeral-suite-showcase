# Funeral Suite — security showcase

This repository is a **public, redacted slice** of a private product codebase.
It is not a fork. It has its own git history on purpose: a secret committed
privately cannot surface here, because there is no commit path between the
trees.

## What is here

- Postgres row-level security for multi-tenant isolation (`FORCE RLS`,
  restrictive tenant policy, two database roles)
- The data-access layer that records who read a family's file
- Credentials login through tenant-scoped sessions (argon2id + jose)
- CI with gitleaks, lint, audit, and a real Postgres service container
- A written threat model of the tenant boundary

## What is not here

- Product roadmap, pricing, or prospect notes
- Demo seed scripts
- Any real parlour's data
- The Supabase `service_role` key (it bypasses RLS; it must never appear in
  any repository)

Synced from the private tree by `scripts/sync-showcase.ts` (allowlist only,
`gitleaks` before every commit).
