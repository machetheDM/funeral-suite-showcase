# Security policy

Parlour Suite holds personal information about funeral-cover members, their
dependants and bereaved families. We take reports seriously.

## Reporting a vulnerability

Please **do not open a public issue.** Contact the repository owner
privately through their GitHub profile, or through GitHub's private
vulnerability reporting (**Security → Report a vulnerability**) where it is
enabled.

Include what you found, how to reproduce it, and what it could reach. We
aim to acknowledge within three working days and to agree a disclosure date
with you.

## In scope

- Anything that lets one parlour (tenant) read or change another's data.
- Anything that lets a member see another member's records, or a staff role
  reach an area its role does not open.
- Sign-in, session, enrolment and PIN weaknesses.
- Secrets in the repository or the container image.
- A way for demo or trial data to reach a real person.

## Out of scope

- The live demo's availability (it scales to zero and wakes on request).
- Findings that need an already-compromised `app_migrator` or Supabase
  admin credential, unless they escalate beyond what
  [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) §6 already states.

## How the system is defended

- Tenant isolation is enforced by Postgres row-level security, forced and
  restrictive, and CI proves the boundary catches its own removal
  ([ADR 0001](docs/adr/0001-tenant-isolation-in-postgres-rls.md)).
- Reads of member and claim records are audited
  ([ADR 0004](docs/adr/0004-audit-reads.md)).
- gitleaks runs before every commit and in CI; the dependency audit fails
  the build on a high finding, and Trivy fails it on a fixable HIGH or
  CRITICAL in the built image.
- Every response carries HSTS, `frame-ancestors 'none'`, nosniff, a referrer
  policy and a narrow Permissions-Policy, checked against a running server
  in CI. There is no `script-src` yet; the threat model §10 says why.
- A form shows only a sentence written for the person; internal errors go
  to the error page with a digest, never to the browser.
- Deploys use OpenID Connect; no cloud secret is stored in GitHub. Actions
  are pinned to commits, and the job that runs third-party code cannot
  publish.

The full threat model is [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md), and
what happens after an incident is [`docs/INCIDENT-PLAN.md`](docs/INCIDENT-PLAN.md).
