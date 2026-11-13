# 0007. Azure Container Apps, deployed from GitHub by OIDC

- Status: Accepted
- Decided: 6 October 2026; deploy workflow 7 October 2026; infrastructure as
  code and the hardened pipeline 11 November 2026

## Context

Hosting must stay under about R300 a month until there is a paying client,
commercial use must be allowed, and the demo must wake quickly when a
prospect opens it.

## Decision

- The app runs as a container on **Azure Container Apps**, consumption plan,
  scaled to zero when idle. The image is Next's standalone server running as
  an unprivileged user, holding no connection string.
- **CI** builds the image from every commit, signs in through it, and on
  `main` publishes it to GitHub Container Registry tagged with the commit.
- **Deploy** runs after green CI on `main`. It signs in to Azure with OpenID
  Connect through a managed identity scoped to one resource group, so there
  is no Azure secret in GitHub.
- Deploy **refuses** a commit that changes `prisma/migrations` or `db/`
  until a person confirms the migration was applied as `app_migrator`, whose
  credentials never go in GitHub.
- The job that installs and runs third-party code cannot write a package;
  a separate job publishes the exact image that was tested. Actions are
  pinned to commits and the base image to a digest. Trivy scans the built
  image and fails on a fixable HIGH or CRITICAL.
- The app is described in Bicep (`infra/`). CI compiles and lints it, and a
  weekly read-only what-if compares it with the live app. Releasing stays
  with `deploy.yml`; the Bicep does not own which image runs, secret values,
  or the deploy identity's own role.

## Alternatives considered

| Host | Why not |
|---|---|
| Vercel Hobby | Non-commercial use only |
| Vercel Pro | USD 20 a seat a month, over budget on its own |
| Render free | About a minute to wake; not for production by its own terms |

## Consequences

- A few seconds of cold start after idle; acceptable for an office app.
- The free grant covers about 200 hours awake a month at 0.25 vCPU; a busy
  parlour costs a few US dollars past it.
- The database stays on Supabase (free tier, RLS-capable Postgres), in the
  nearest region the subscription allows.

## How we know it holds

- `.github/workflows/ci.yml` and `deploy.yml`; `/healthz` checked hourly by
  `uptime.yml`.
- `infra-drift.yml`: the first run found four settings the file had not been
  told about, they were folded in, and the next run reported no drift
  ([`infra/README.md`](../../infra/README.md)). A red run now means the live
  app was changed by hand.

Long form: [`DEPLOY.md` §6](../DEPLOY.md), [`ARCHITECTURE.md` §2 and §6](../ARCHITECTURE.md).
