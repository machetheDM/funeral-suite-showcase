# 0010. The public showcase is an allowlisted copy, not a fork

- Status: Accepted
- Decided: September 2026

## Context

The product repository is private: it holds the plan, pricing, prospect
notes and demo seed data. The security engineering (RLS, the DAL, auth, CI)
is worth showing publicly.

## Decision

- `scripts/sync-showcase.ts` copies an explicit **allowlist** of paths into
  a separate directory with its **own git history**, runs gitleaks, and
  commits there. It never pushes; publishing is a human step.
- A `NEVER_PUBLISH` list refuses the plan, the handover, demo and trial code
  and every `.env` file even if a broad glob is added by mistake.

## Alternatives considered

- **A redacted fork.** A secret committed privately would still be in the
  shared object store. Two trees with no commit path between them cannot
  leak history.
- **A denylist.** Fails open the day somebody adds a file nobody thought
  about, the same failure as a table without an RLS policy.

## Consequences

- Adding a path to the allowlist is a publication decision, reviewed like an
  RLS policy.
- The showcase gets its own generated README.

## How we know it holds

- `src/lib/showcase/sync-showcase.test.ts` asserts the plan and handover are
  refused.

Long form: [`HANDOVER.md` §9](../HANDOVER.md).
