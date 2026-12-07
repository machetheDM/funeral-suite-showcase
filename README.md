# Parlour Suite — public showcase

**Software a small South African funeral parlour runs its whole business on:
the case file from first call to burial, and the book of funeral-cover
members that pays for it.** Multi-tenant, with tenant isolation enforced by
Postgres row-level security; an audited AI layer that reads and drafts but
never decides; and an installable phone app for members.

Built by Machethe DM in Limpopo, South Africa, for parlours around Marble
Hall and Sekhukhune. The product code is private because it runs a real
business and real families' records. This repository is the part that is
safe and useful to read: how it is built, how it is secured, how the AI is
measured, and what it looks like.

| | |
|---|---|
| **See it running** | [Live demo](https://parlour-suite.graypebble-4999d6c3.spaincentral.azurecontainerapps.io) on Azure Container Apps (a made-up parlour; sign-in details on request) |
| **The story** | [Case study](https://businessesblackbox.co.za/work/parlour-suite/) on the [Businesses Black Box](https://businessesblackbox.co.za/) site |
| **The code** | Read access to the private repository is available for interviews on request |

---

## The member app, in 40 seconds

![The member app: opening screen, home, the plan card in its tier's metal, the membership card, payments, asking a question, and switching to Sepedi](media/parlour-suite-member-app.gif)

[Watch it as a sharper MP4](media/parlour-suite-member-app.mp4). Recorded from
the real app running the demo parlour, on a 390-pixel phone screen. Every
person in it is made up.

![Six screens of the member app](media/hero-member-app.jpg)

| | |
|---|---|
| ![Gold plan card](media/phone-plan.png) | **The plan card is cut in its tier's metal** (bronze, silver, gold, platinum), so a member sees at a glance what they hold. The parlour's plans live only behind the Plan tab: the first screen a family opens sells nothing. |
| ![Membership card with QR code](media/phone-card.png) | **A membership card that works with no signal.** It stays on the phone, locked behind the member's PIN. The QR code holds the membership number and nothing else. |
| ![The assistant answering a member](media/phone-assistant-answer.png) | **Ask a question.** An assistant answers from the member's own records and what the parlour wrote, through read-only tools. It cannot see anybody else's cover, and every answer passes a wording check before it is shown (see *The AI layer* below). Captured on the demo, running on Gemini's free tier. |
| ![Home in Sepedi](media/phone-home-nso.png) | **Sepedi, Xitsonga and Tshivenḓa** alongside English. A live parlour offers only languages a first-language speaker has checked; drafts are marked as drafts. |

![All four plan tiers](media/plan-card-tiers.jpg)

## The office

The parlour's staff run the business from a browser or an installed window.

| | |
|---|---|
| ![Overview](media/office-overview.jpg) **Overview.** Paid up, due and lapsed, counted from the records today, and what is waiting for a person. | ![Book](media/office-book.jpg) **The book.** Members, plans and premiums, with the month's money derived from payment events. |
| ![Case file](media/office-case-file.jpg) **A case file**, from the first call: the deceased, the informant (two consents, stored apart), service, lines and documents. | ![Insights](media/office-insights.jpg) **Insights.** *"How many paid-up members do I have right now?"* — the question the product exists to answer. |
| ![Follow-up](media/office-follow-up.jpg) **Follow-up calls**, chosen by a fixed rule a person can read, never by a score. | ![Collections](media/office-collections.jpg) **Collections**, with a proposed order for the run that a driver can change. |
| ![Cold room](media/office-mortuary.jpg) **Cold room register.** Who is here, since when, and where they go next. | ![Intake](media/office-intake.jpg) **Intake.** A WhatsApp message or a photographed notice becomes a draft a person confirms. |

---

## What is in this repository

| Area | Files | Why it is worth reading |
|---|---|---|
| **Tenant isolation in Postgres** | `db/init/01-roles.sql`, `src/lib/db/tenant-context.ts`, [ADR 0001](docs/adr/0001-tenant-isolation-in-postgres-rls.md), [ADR 0002](docs/adr/0002-separate-database-roles.md) | Three roles (`app_user`, `app_member`, `app_migrator`), none of which can bypass row-level security, and how a request is pinned to one parlour for one transaction |
| **Security, in writing** | [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) | STRIDE over the tenant boundary, sign-in, the operator role and the member app: what CI breaks on purpose to prove the boundary holds, how every read of a family's file is audited, and how sign-in is built (argon2id, signed cookies, lockouts from the audit trail) |
| **The AI layer's safety checks** | `src/lib/assistant/` | A bounded tool loop, a wording guard on every member answer, and a clearance gate that keeps a model away from real families until it has passed an evaluation |
| **Measuring before modelling** | `evals/`, `src/lib/follow-up-backtest/`, `src/lib/stats.ts` | Misread rates with Wilson intervals, and a backtest that makes a lapse model earn its place against the office's rule before one is built |
| **Decisions and threats** | `docs/adr/`, `docs/THREAT-MODEL.md`, `docs/ARCHITECTURE.md` | Ten decision records, each with the check that proves it still holds, and a STRIDE threat model |
| **CI** | `docs/ci-workflows/ci.yml` (the private CI, here to read), `.githooks/pre-commit`, `.gitleaks.toml` | Secret scan, types, lint, dependency audit, a real Postgres service container. The showcase runs its own small workflow: gitleaks and the published tests |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    O[Office browser / installed window]
    M[Member PWA<br/>own phone]
    F[Field tablet PWA<br/>offline queue]
    P[Public parlour site<br/>parlour's own domain]
  end

  subgraph Azure["Azure Container Apps (scale to zero)"]
    N["Next.js 16 app<br/>server components + server actions<br/>non-root standalone image"]
  end

  subgraph Data["Supabase Postgres (West EU)"]
    DB[("Postgres<br/>FORCE RLS, RESTRICTIVE tenant policy<br/>app_user · app_member · app_migrator")]
  end

  subgraph External["Optional, each behind a switch"]
    C[Claude / Gemini]
    W[WhatsApp Cloud API]
    S[BulkSMS]
    WP[Browser push services]
  end

  O & M & F & P --> N
  N -- "withActor: tenant from session,<br/>transaction-local app.tenant_id" --> DB
  N -.-> C & W & S & WP

  GH[GitHub Actions] -- "image to GHCR,<br/>OIDC deploy (no secrets)" --> N
```

- **Postgres is the security boundary.** Every business table carries
  `tenantId`; row-level security is forced and the tenant policy is
  restrictive. The app connects as a role that cannot bypass it.
- **External services degrade; the business does not.** With no model key,
  WhatsApp token or SMS credit, the related screens say so and everything
  else works.
- **Deployed by OIDC.** No Azure secret is stored in GitHub, and a deploy
  refuses a commit whose migrations are not yet applied.

The long form is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## The AI layer: it reads and drafts, a person decides

| Check | File | What it does |
|---|---|---|
| Bounded tool loop | `src/lib/assistant/loop.ts` | A fixed number of tool rounds, results trimmed to a size limit, read-only tools only |
| Wording guard | `src/lib/assistant/member-guard.ts`, `src/lib/member-wording-rules.ts` | An answer that says whether cover holds, puts a title before a name, or offers something is not shown; the member reads a fixed sentence with the parlour's number instead, and the audit row says which rule held it |
| Clearance gate | `src/lib/assistant/member-clearance.ts` | A live parlour's members are answered only by a model that passed the evaluation on today's cases (hash-checked). The list is empty on purpose until that run is done |
| Reading evaluation | `src/lib/assistant/reading-eval.ts`, `evals/readings/` | Counts *misread* and *invented* fields separately, and reports a 95% Wilson interval on the misread rate |
| Lapse-model backtest | `src/lib/follow-up-backtest/`, `evals/follow-up/` | Asks whether a model would beat the office's follow-up rule at the same number of calls, with a random control and a power analysis. Nothing in the product scores a member |

Findings, written up with their raw results:
[readings, 1 Nov](evals/readings/FINDINGS-2026-11-01.md) ·
[readings, 11 Nov](evals/readings/FINDINGS-2026-11-11.md) ·
[follow-up backtest, 11 Nov](evals/follow-up/FINDINGS-2026-11-11.md)

## What it will not do

These are product decisions, enforced in code where code can enforce them.

1. **No predicting who is likely to die** in order to sell to them.
2. **No automatic claim approval or denial.** A named person decides, and
   their name is stored with the decision.
3. **It never holds money.** Premiums and payouts move through a licensed
   provider into the parlour's own account.
4. **No underwriting.** The parlour or its underwriter carries the risk.
5. **No upsell prompts inside a bereavement flow.**
6. **No guessed titles or pronouns.** The name as recorded, nothing added.

Funeral cover is a regulated financial product in South Africa (FAIS, the
Insurance Act, the FSCA). This is a record-keeping system for a licensed
business. Under POPIA, consent to be contacted and consent to be marketed
to are stored as two separate permissions.

## Running the published tests

The files here are a slice, not the app, so it does not build or start on
its own. The pure modules' tests do run:

```bash
npm ci --ignore-scripts
npx tsx --test src/lib/assistant/*.test.ts src/lib/follow-up-backtest/metrics.test.ts
```

## How this repository is made

This is **not a fork**. It is an allowlisted copy with its own git history:
a secret committed privately cannot surface here, because there is no commit
path between the two trees. `scripts/sync-showcase.ts` in the private
repository copies an explicit list of paths, refuses the plan, the handover,
demo and trial code and every `.env` file even if a broad pattern is added
by mistake, and runs gitleaks before every commit
([ADR 0010](docs/adr/0010-showcase-by-allowlist.md)).

**Not here, on purpose:** the product screens and business logic, the
database schema and migrations, the data-access layer, sign-in, the
roadmap and pricing, prospect notes, demo seed scripts, any real parlour's
data, and every secret. Screenshots and the video under `media/` come from
the demo parlour, where everyone is made up.

Some documents link to code that is not published here, or to the plan, the
handover log, the deploy runbook or the
tablet study. Those stay in the private repository.

Published for reading and review; all rights reserved ([`LICENSE`](LICENSE)).
