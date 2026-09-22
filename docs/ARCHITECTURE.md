# Architecture, cost, and the security position

Written 20 September 2026, alongside [`PLAN.md`](PLAN.md). Where the two
disagree, this one describes what is built and that one describes why.

---

## 1. The stack, and why each piece

| Layer | Choice | Reason |
|---|---|---|
| App | Next.js 16, TypeScript, App Router | The author ships this daily; server components keep learner-equivalent data off the client |
| Database | Postgres on Supabase | Row-level security is the tenant boundary, and the free tier carries a demo and a first client |
| ORM | Prisma | Same as the sibling project; migrations are reviewable |
| Auth | Hand-rolled session (credentials, argon2id, jose cookie). Auth.js v5 was spiked and rejected: adapter tables have no tenantId, and it still wants middleware.ts | Parlour staff have phones, not corporate identities. Magic link is still an open product argument — not wired |
| Files | Azure Blob Storage | Cents per month at this volume, and private containers with short-lived SAS URLs |
| Document AI | Azure AI Document Intelligence | Free tier covers a demo and a small client; this is the highest-value AI in the product |
| Speech | Azure AI Speech | Free tier for intake-call transcription |
| Language model | Groq, hosted | Cheap per token, fast enough for a live demo. Azure AI Foundry is the upgrade path when a client pays |
| Scheduled work | Azure Functions, consumption plan | Bills nothing when idle; premium reminders and lapse sweeps run here |
| Messaging | Meta WhatsApp Cloud API | Where the families and the staff already are |
| Payments | A licensed SA provider with DebiCheck | We never touch money — see §6 |

**Azure where it earns its place, free tiers everywhere else.** The budget is
about R300 a month before revenue. Managed Postgres on Azure alone would eat it,
so the database sits on Supabase and Azure carries the AI services, blob storage
and the scheduler, all of which have free grants or near-zero consumption cost.

Every service added gets a row in §2 with its limit. A free tier that is no
longer free is a bill nobody expected.

## 2. What it costs, and what happens when it does not

| Service | Free allowance | When exceeded |
|---|---|---|
| Supabase Postgres | Free project, 500 MB. Free projects pause after roughly a week of insufficient database activity (docs, 21 September 2026) | ~R160/month for the next tier. A paused project is a cold-outreach miss until it is restored; `npm run keep-alive` plus `.github/workflows/supabase-keep-alive.yml` (weekly, needs the `DATABASE_URL` repository secret) are the mitigation |
| Vercel or Azure Static Web Apps | Hobby / free tier | Paid tier, or move to Container Apps |
| Azure Blob Storage | None, but pennies | Linear with storage; documents are small |
| Azure AI Document Intelligence | Free tier pages per month | Per-page after that — the first real client cost |
| Azure AI Speech | Free tier hours per month | Per-hour; transcription is optional |
| Azure Functions | Free grant of executions | Effectively never, at this scale |
| Groq | Pay per token | Cents per demo |
| WhatsApp Cloud API | Free service conversations per month | Per conversation; **billed to the client, itemised** |
| jose (session cookie) | Local library, free | — |
| argon2 (password hash) | Local library, free | — |
| GitHub Actions | 2,000 minutes/month on GitHub Free for a private repo (public repos on standard runners are free). Snapshot 21 September 2026 | Jobs stop once the quota is gone, unless a payment method is on file. Ubuntu minutes count 1:1 |
| gitleaks | Free, OSS. The GitHub Action needs an org license only if this repo moves under a GitHub Organization | — |
| Local / CI Postgres 16 | Free (Docker locally; a GitHub Actions service container in CI) | — |

**Check every allowance before relying on it.** Pricing pages change, and this
table is a snapshot, not a contract.

## 3. Multi-tenancy — the decision that cannot be retrofitted

Every parlour is a tenant. Every table that holds business data carries
`tenantId`. Postgres row-level security enforces it at the database, not in
application code, because application code eventually contains a query somebody
wrote in a hurry.

Three rules:

1. **RLS on by default.** A new table without a policy is a failing migration,
   not a working feature.
2. **The application connects as a role that cannot bypass RLS.** The service
   role key never reaches a request path.
3. **A test proves it.** Two tenants, one query, and the build fails if data
   crosses. This test is written in Phase 0, before there is anything to leak.

The demo tenant is a tenant like any other, with an obviously fictional name and
a flag that keeps its seeded data out of any report that aggregates across
tenants.

## 4. The data model, in outline

```
Tenant ─┬─ User ── Role
        │        └─ Session (hashed token; cookie is jose-signed)
        ├─ Case ─┬─ Deceased
        │        ├─ Informant (next of kin)
        │        ├─ CollectionJob (from → to, distance, vehicle, driver)
        │        ├─ ServiceEvent (date, venue, cemetery, staff, vehicles)
        │        ├─ CaseLine (coffin, tent, catering, grave, transport)
        │        ├─ Document (intake, quote, contract, programme, invoice)
        │        └─ Payment
        ├─ Member ─┬─ Dependant
        │          ├─ PolicySchedule (plan, premium, waiting period, cover)
        │          ├─ PremiumDue / PremiumPayment
        │          └─ LapseEvent
        ├─ Claim ── ClaimDocument, ClaimDecision (who, when, why)
        ├─ Vehicle, StockItem, StockMovement
        ├─ Staff, ShiftAssignment
        └─ AuditLog (who read or changed what, and when)
```

Two shapes worth getting right early:

- **A claim links a Member to a Case.** That link is the product's real
  advantage: the parlour that holds the policy usually does the funeral, and
  nobody else can see both sides.
- **Money is recorded as events, not as a balance.** A premium due, a premium
  paid, a lapse. Balances are derived. This is what makes a statement
  defensible when a member disputes it, and it is the same reason the sibling
  project stores audit actuals rather than percentages.

## 5. The AI layer, and what each part is allowed to do

| Feature | Model does | Human does |
|---|---|---|
| Document extraction | Reads an ID, a death notification, a bank letter; proposes field values | Confirms before anything is saved |
| WhatsApp intake | Classifies urgency, collects the basics, answers hours and prices | Takes over the moment a death is reported |
| Staff assistant | Answers from the parlour's own price list, plans and procedures | — |
| Tribute and programme drafting | Produces a first draft from facts the family supplied | Family approves every word before printing |
| Lapse risk (Phase 4) | Scores a member's likelihood of lapsing | Decides whether to call; the score is never shown to the member |
| Claims anomaly (Phase 4) | Flags a pattern worth a second look | Approves or declines, by name |
| Route optimisation | Orders collections and returns | Driver overrides freely |

**Three standing rules.**

*Nothing a model writes reaches a family without a person approving it.* A
generated condolence with a wrong name is worse than no condolence.

*No model output is a decision.* Every flag is an input to a named person, and
the person's name is stored with the outcome. This is a compliance requirement
in the regulated half and a decency requirement in the other.

*If the model provider is down, the business still runs.* Intake, cases,
premiums and claims are ordinary software. The language layer degrades; the
process does not.

## 6. The regulated boundary, and the security position

**Funeral cover is a financial product.** In South Africa that pulls in the FAIS
Act, the Insurance Act's microinsurance provisions, and the FSCA. The parlour —
or its underwriter — carries that licence and that risk. This software is a
record-keeping and administration system for a licensed business.

Concretely, what that means for the build:

- The system **never decides** who is covered, what is paid, or whether a claim
  qualifies. It presents rules, evidence and gaps to a person.
- Every claim decision stores **who decided, when, and on what basis.**
- Premium and payout money moves through a **licensed payment provider** into
  the parlour's account. We are never in the flow of funds.
- Waiting periods, cover amounts and exclusions are **configuration owned by
  the parlour**, not constants in our code.
- **Take advice before Phase 2 ships.** A broker or an attorney, once, in
  writing. This is cheaper than the alternative.

**POPIA.** The deceased is not a data subject under POPIA, but the informant,
the members and every dependant are. Two consents, kept apart: consent to be
contacted about a case, and consent to be marketed to. Holding somebody's number
is not permission to use it — the sibling project makes the same distinction and
it is the right one.

**Security controls that are in scope from Phase 0**, not bolted on:

- RLS-enforced tenant isolation, with a test that fails the build
- Audit log on **reads** of member and claim records, not only writes. The
  question "who looked at this family's file" needs an answer
- Least-privilege roles: a driver sees collections, not the book
- Secrets in the platform's secret store; none in the repository. Gitleaks runs as a pre-commit hook and again in CI (`.github/workflows/ci.yml`)
- Dependency and secret scanning in CI, and a build that fails on a high finding. Lint is blocking from commit one
- Demo data is a `Tenant.kind = DEMO` row, seeded only with `ALLOW_DEMO_SEED` and `--write`, and filtered out of LIVE aggregates by `liveTenants()`
- Backups with a restore that has actually been run, once, on purpose
- Short-lived signed URLs for documents; no public blob containers
- A written incident plan before the first client, not after the first incident
- A written threat model of the tenant boundary, the login lookups, and the operator role: [`THREAT-MODEL.md`](THREAT-MODEL.md)
