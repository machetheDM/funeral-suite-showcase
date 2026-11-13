# Architecture decision records

Short records of the decisions that shape this codebase: what was decided,
what else was on the table, what it costs, and how we know it still holds.
The long-form reasoning lives in [`ARCHITECTURE.md`](../ARCHITECTURE.md),
[`THREAT-MODEL.md`](../THREAT-MODEL.md) and [`PLAN.md`](../PLAN.md); each
record links to the section it summarises.

These were written on 11 November 2026, after the fact, from decisions
already recorded in those documents with their original dates. A new
decision gets a new record at the time it is made.

| # | Decision | Status | Decided |
|---|---|---|---|
| [0001](0001-tenant-isolation-in-postgres-rls.md) | Tenant isolation is enforced by Postgres row-level security | Accepted | Sep 2026 |
| [0002](0002-separate-database-roles.md) | Separate database roles, none of which can bypass RLS | Accepted | Sep 2026, extended Oct and Nov 2026 |
| [0003](0003-money-as-events.md) | Money is recorded as events; balances are derived | Accepted | Sep 2026 |
| [0004](0004-audit-reads.md) | Reads are audited, and refusals survive a rollback | Accepted | Sep 2026 |
| [0005](0005-hand-rolled-sessions.md) | Hand-rolled sessions instead of Auth.js | Accepted | Sep 2026 |
| [0006](0006-ai-reads-and-drafts-never-decides.md) | The model reads and drafts; a named person decides | Accepted | Sep 2026, built Oct 2026 |
| [0007](0007-azure-container-apps-oidc-deploy.md) | Azure Container Apps, deployed from GitHub by OIDC | Accepted | 6 Oct 2026 |
| [0008](0008-pwa-over-native-tablet.md) | Installable web apps instead of a native tablet app | Accepted | 29 Oct 2026 |
| [0009](0009-demo-and-trial-tenants.md) | Demo and trial parlours are tenants that can never reach a real person | Accepted | Sep 2026, trials 11 Oct 2026 |
| [0010](0010-showcase-by-allowlist.md) | The public showcase is an allowlisted copy, not a fork | Accepted | Sep 2026 |

## Template

```markdown
# NNNN. Title in the imperative or as a statement

- Status: Proposed | Accepted | Superseded by NNNN
- Decided: date, by whom

## Context
What forced a decision, and the constraints.

## Decision
What we do.

## Alternatives considered
What else was weighed and why it lost.

## Consequences
What gets easier, what gets harder, what it costs.

## How we know it holds
The test, check or measurement that fails if this stops being true.
```
