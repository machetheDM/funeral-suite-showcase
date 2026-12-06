# Architecture, cost, and the security position

Written 20 September 2026, alongside [`PLAN.md`](PLAN.md). Where the two
disagree, this one describes what is built and that one describes why.
The short form of each load-bearing decision is in [`adr/`](adr/README.md).

---

## 1. The stack, and why each piece

The last column is the state on 7 October 2026, with the app and hosting rows
brought up to 11 November 2026. A choice that is not built is
a plan. It is listed so the reason is on record, and marked so nobody reads
this table as a list of things that run.

| Layer | Choice | Reason | Built? |
|---|---|---|---|
| App | Next.js 16, TypeScript, App Router | The author ships this daily; server components keep learner-equivalent data off the client | **Yes.** Runs locally, in CI, and live on Azure since 7 October 2026 |
| Hosting | Azure Container Apps, consumption plan, from a container image in the repository's private GitHub package | Scales to zero, commercial use is ordinary, and it is Azure practice. Chosen 6 October 2026 over Vercel (Hobby forbids commercial use; Pro is over budget) and Render (a minute to wake) | **Yes, live since 7 October 2026.** CI builds the image, signs in through it on every push, and publishes it from `main`; `deploy.yml` points Azure at each green commit over OIDC, and stops on an unapplied migration (`DEPLOY.md` §6, [ADR 0007](adr/0007-azure-container-apps-oidc-deploy.md)) |
| Database | Postgres on Supabase | Row-level security is the tenant boundary, and the free tier carries a demo and a first client | **Locally, in CI, and on Supabase.** Since 6 October 2026 the Supabase project holds the roles, every migration up to that day, and the demo parlour. Later migrations are applied by hand as `app_migrator`, and the deploy workflow refuses a commit whose migrations are not; `npm run check:database` against it says whether it is current: `DEPLOY.md` §2 and §3 |
| ORM | Prisma | Same as the sibling project; migrations are reviewable | **Yes** |
| Auth | Hand-rolled session (credentials, argon2id, jose cookie). Auth.js v5 was spiked and rejected: adapter tables have no tenantId, and it still wants middleware.ts. A member signs in on their own phone, enrolled with a one-time code from the office, with a six-digit PIN | Parlour staff have phones, not corporate identities. Magic link is a product argument only. The book holds no email for a member. The code is given at the desk, by somebody who can see who is asking, and is not sent to a number: holding a number is not permission to use it, and nothing sends | **Yes**, with a hold after five wrong passwords. No magic link. **Member sign-in built 7 October 2026**: code, enrolled phone, PIN, thirty-minute session, the same five-and-fifteen hold per phone, and the phone ended after fifteen wrong PINs (`THREAT-MODEL.md` §7) |
| Files | Azure Blob Storage | Cents per month at this volume, and private containers with short-lived SAS URLs | **No.** Nothing is uploaded; documents are printed from frozen snapshots |
| Document AI | Azure AI Document Intelligence | Free tier covers a demo and a small client; this is the highest-value AI in the product | **No.** Intake stores text a person pasted |
| Speech | Azure AI Speech | Free tier for intake-call transcription | **No** |
| Language model | Claude, through Anthropic's API (`src/lib/assistant/client.ts`). Gemini's free tier for a showcase or trial parlour's members (`src/lib/assistant/gemini.ts`, since 6 December 2026). Gemini and Groq free tiers in the readings evaluation | The assistants and readings were built and checked against Claude. Groq, the first plan, is now one of two free models the evaluation can be run on before there is Claude credit (1 November 2026). Azure AI Foundry is the upgrade path when a client pays | **Yes**, switched on by setting `ANTHROPIC_API_KEY` (`src/lib/assistant/config.ts`): the two assistants and the readings call Claude. A showcase or trial parlour's members are answered on Gemini's free tier when `GEMINI_API_KEY` is set, so a demonstration costs nothing; a LIVE parlour is never sent there (`memberModelFor`, and a test) |
| Scheduled work | Azure Functions, consumption plan | Bills nothing when idle; premium reminders and lapse sweeps run here | **No.** One GitHub Actions job pings the database weekly |
| Messaging | BulkSMS for SMS; Meta's WhatsApp Cloud API for the parlour's own number | SMS reaches a phone with airtime and no data. BulkSMS: prepaid credits, a JSON API with tokens, delivery status. WhatsApp is where families already write to the parlour at night | **SMS: demonstrations, and receipts to a live parlour's members once its owner switches them on** (17 November 2026). A demonstration to an SMS stand-in is sent through BulkSMS when the token is set. A receipt goes to the member's own number only with their SMS agreement and no stop, asked again by the database as it is taken; a missed-premium reminder to a member is still written and kept, and the database refuses it past WAITING. Receipts in the member's app and Web Push notifications in demonstration parlours (8 October 2026). **WhatsApp: built behind a switch, not connected** (29 October 2026). Messages to a live parlour's number arrive in Intake as drafts, and a person can reply as written within WhatsApp's 24 hours; nothing is sent to a member, and nothing answers by itself. Off until the Meta app and the parlour's number exist (`DEPLOY.md` §6 step 10) |
| A parlour's own domain | Its website answered by this app on its own domain, with Azure's free managed certificate; its mailbox at an email provider the parlour chooses | A parlour that takes the deal gets www.theirname.co.za and enquiry@theirname.co.za. The domain and the mailbox are registered to the parlour, so they leave with it (`PARLOUR-DOMAINS.md` §2) | **Page and script built** (7 October 2026); the full site, with the owner writing it on `/website` and an optional plans page, 24 October 2026; funeral notices a family asks for, a share card and a sitemap, 28 October 2026. No parlour domain bound yet. Mail is set up per parlour at the provider; the suite sends no email |
| Payments | A licensed SA provider with DebiCheck | We never touch money — see §6 | **No provider chosen.** Money is recorded as events after the parlour received it. Members paying from the app (17 November 2026) is built behind one provider interface (`src/lib/payments/`), off for every parlour until its owner switches it on, with only a demonstration provider that moves no money and that the database refuses for a live parlour. A real provider is a second adapter and a row here with its fee per payment |

**Azure where it earns its place, free tiers everywhere else.** The budget is
about R300 a month before revenue. Managed Postgres on Azure alone would eat it,
so the database sits on Supabase and Azure carries the AI services, blob storage
and the scheduler, all of which have free grants or near-zero consumption cost.

Every service added gets a row in §2 with its limit. A free tier that is no
longer free is a bill nobody expected.

## 2. What it costs, and what happens when it does not

| Service | Free allowance | When exceeded |
|---|---|---|
| Supabase Postgres | Free project, 500 MB. Free projects pause after roughly a week of insufficient database activity (docs, 21 September 2026) | ~R160/month for the next tier. A paused project is a cold-outreach miss until it is restored; `npm run keep-alive` plus `.github/workflows/supabase-keep-alive.yml` (Mondays and Thursdays, needs the `DATABASE_URL` repository secret) are the mitigation |
| Azure Container Apps, consumption plan | 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests a month per subscription, on any offer; nothing is charged while scaled to zero (billing docs, 6 October 2026). At 0.25 vCPU / 0.5 GiB that is 200 hours awake a month. A Consumption-only environment, which has no environment charge of its own (DEPLOY.md §6). Recommended on a pay-as-you-go subscription on Dingaan's personal account, not Azure for Students, whose terms rule out commercial use. Live since 7 October 2026, on Azure for Students for now (DEPLOY.md §6) | Billed per second awake past the grant. A parlour's working month is about 260 hours, so roughly 60 hours over: a few dollars at October 2026 rates. Awake all month would be about USD 14. `--max-replicas 1` caps a burst. Pay-as-you-go has no spending limit: a USD 15 budget with email alerts is the warning |
| Log Analytics (the Container Apps logs) | 5 GB ingested a month. Check on the day | Per GB past that. This application logs little |
| GitHub Container Registry (the image) | Container image storage and bandwidth "currently free", with a month's notice before that changes (GitHub billing docs, 6 October 2026). Otherwise the private-package allowance: 500 MB storage, 1 GB transfer a month on GitHub Free | Each pull by Azure would count as transfer: about 100 MB an image. Azure Container Registry Basic is the move, about $5 a month |
| Azure Blob Storage | None, but pennies | Linear with storage; documents are small |
| Azure AI Document Intelligence | Free tier pages per month | Per-page after that — the first real client cost |
| Azure AI Speech | Free tier hours per month | Per-hour; transcription is optional |
| Azure Functions | Free grant of executions | Effectively never, at this scale |
| Gemini API, member assistant (showcase and trial parlours only, `src/lib/assistant/gemini.ts`) | Free tier through Google AI Studio, on a key from a Google Cloud project with no billing set up: `gemini-3.5-flash-lite` by default, a few requests a minute and a daily cap (read the limits on the key's own AI Studio page on the day). A question is 2 or 3 requests. Only made-up people are sent: a free tier may keep what it is sent | A busy or rate-limited answer is tried twice more within a few seconds, then the member reads "could not answer just now". Nothing is charged to a key with no billing. Capped at 5 questions a member a day (`ASSISTANT_DEMO_MEMBER_DAILY_LIMIT`). With no key, a showcase falls back to Claude if that key is set, else offers no assistant |
| Gemini API and Groq (the readings evaluation, `src/lib/assistant/free-model-eval.ts`) | Free tiers with no card: Gemini's Flash models through Google AI Studio, and Groq's open-weight models, each a few requests a minute and a daily cap (third-party sources read through search on 1 November 2026 disagree on the exact limits; read the provider's own limits page on the day). Only the made-up cases in `evals/readings/` are sent, never a real notice: a free tier may keep what it is sent | A 429 makes the script wait and try again, and a run that still fails says so. Nothing is charged to a key with no billing set up. The product calls only Gemini, and only for made-up members (the row above) |
| Claude API (the two assistants, `src/lib/assistant/`) | None: pay per token. `claude-opus-5-5` by default, USD 4 per million tokens in and USD 20 out, a tenth of the input price for the cached system prompt and tools (pricing as listed on 6 October 2026; read it on the day). A look-up question is roughly 5,000–15,000 tokens in and a few hundred out, so a few US cents; a notice of death read from a photo is about 4,000 tokens of image and 500 of prompt in, and up to a few thousand out with the model's reasoning, so roughly 2–6 US cents; a waiting message is under 1,500 tokens in and a few hundred out, under one US cent; a tribute draft is about 1,500 in and up to 2,000 out, about 4 US cents; `ASSISTANT_MODEL=claude-haiku-5-5` is about a fortieth of that | Billed per question. Capped by 100 questions a parlour's office (notices, messages and tribute drafts included) and 10 a member a day, counted from the audit trail, and by the monthly spend limit set on the API workspace (`DEPLOY.md` §6 step 9). With no key, or with the provider down, the assistant pages say so and nothing else changes |
| WhatsApp Cloud API (the parlour's own number, `src/lib/whatsapp/`) | Messages a family sends to the parlour cost nothing to receive. Meta has charged per message, not per conversation, since July 2025. A reply a person writes within 24 hours of the family's last message is a "service" message: free until 1 October 2026, and reported as charged since then at about USD 0.0095 to a South African number, though the sources disagree and include one that says the first 1,000 a month are free. **Unverified**: read from resellers' pages through search on 29 October 2026, because Meta's own rate card was not reachable from the build container. Read Meta's rate card for South Africa before the first parlour. No template is ever sent, so marketing and utility rates do not apply | Billed by Meta to the parlour's own WhatsApp Business account, on the parlour's own payment method: we never hold the money. Replies are typed one at a time by a person, so a busy month is tens of replies, under R20 at the reported rate. Without `WHATSAPP_ACCESS_TOKEN` nothing is sent and messages still arrive |
| OpenStreetMap's place search (Nominatim, the public server, `src/lib/routing/place-lookup.ts`) | Free, on donated servers, under the OSM Foundation's usage policy: an absolute maximum of one request a second for the whole application, an identifying User-Agent, results cached, no bulk or heavy use. The policy page itself (`operations.osmfoundation.org/policies/nominatim/`) was not readable from the build container on 29 October 2026; the wording here is from copies and the OSM mailing list found through search. Read the page itself before switching it on | Blocked by IP for the whole deployment, with no warning. Kept well inside it: off unless `PLACE_LOOKUP=nominatim`, one request at a time a little over a second apart, each answer kept per parlour (`KnownPlace`) so a place is looked up once, and 30 lookups a parlour a day (`PLACE_LOOKUP_DAILY_LIMIT`). A place can always be placed by pasting coordinates instead. If the parlours outgrow it, `PLACE_LOOKUP_URL` points the same code at a paid Nominatim host or one we run |
| OpenStreetMap map links ("See it on a map") | Free: a link to openstreetmap.org opened in the person's own browser. No tiles are served by this app | — |
| BulkSMS (SMS) | None. Prepaid credits on the account, a few cents a message to a South African number; the rate depends on the network and how much credit is bought. Read it off the account on the day (`bulksms.com/countries/s/south-africa` was not readable from the build container on 7 October 2026) | Sending stops with "insufficient credits" written on the message; nothing else in the app changes. Demonstrations are capped at 20 per parlour per day (`BULKSMS_DEMO_DAILY_LIMIT`), and at 5 per trial parlour per day (`BULKSMS_TRIAL_DAILY_LIMIT`). A live parlour's receipts to members are capped at 300 per parlour per day (`BULKSMS_RECEIPT_DAILY_LIMIT`); what is over waits for the next day. Every open trial sends from our one account, so the trial cap multiplies by the number of trials open: three trials can send 15 a day between them. A paying parlour's messages are **billed to the client, itemised** from the message record, or sent on the parlour's own BulkSMS token |
| Container Apps custom domains and managed certificates | Free: a host name per parlour, and a certificate Azure issues and renews while the DNS records stay pointed at the app (Microsoft's custom-domain docs, read through search results on 7 October 2026: learn.microsoft.com was not reachable from the build container, so read the page itself before the first parlour). A CNAME through a proxy such as Cloudflare's stops renewal | The certificate stops renewing and the page shows a browser warning. `PARLOUR-DOMAINS.md` §4.3 says how to point the records |
| A parlour's `.co.za` domain | None. R99 a year at domains.co.za in October 2026; the registry raised its fee 6.2% from 1 October 2026 | **Billed to the client at cost**, or paid by them to the registrar directly, which is better. Registered in the parlour's name, never ours |
| A parlour's mailbox (`enquiry@`) | Zoho Mail's Forever Free plan: 5 mailboxes, 5 GB each, webmail and phone app only, and only in some regions (snapshot 7 October 2026: confirm South Africa on the day). Otherwise the registrar's mail hosting, Microsoft 365 or Google Workspace | Paid plans are per mailbox per month and **the parlour's**, on their own account. The suite does not touch their mail |
| Web Push (the browser's own push service: Google FCM for Chrome and Android, Mozilla for Firefox, Apple for Safari, Microsoft WNS for Edge) | No account and no charge: the browser's push service carries it, and our side is one VAPID key pair (`scripts/push-keys.ts`). FCM is described as free with no message limit; Mozilla's and Apple's services name no charge, and standard Web Push to Safari needs no paid Apple account (search results read on 8 October 2026; read the services' own pages before a paying parlour) | An overloaded service answers 429; the attempt is recorded FAILED with its Retry-After and is not sent again by itself. Capped at 5 a phone and `PUSH_DEMO_DAILY_LIMIT` (50) a parlour a day. A trial parlour is a parlour for this cap, so it multiplies by the number of trials open; still no charge, but each trial can wake 50 phones a day. Without `VAPID_PRIVATE_KEY` nothing is sent and the inbox still works |
| jose (session cookie; also signs the VAPID token for Web Push) | Local library, free | — |
| qrcode (certificate QR) | Local library, free | — |
| argon2 (password hash) | Local library, free | — |
| GitHub Actions | 2,000 minutes/month on GitHub Free for a private repo (public repos on standard runners are free). Snapshot 21 September 2026 | Jobs stop once the quota is gone, unless a payment method is on file. Ubuntu minutes count 1:1, and each job is rounded up to a whole minute. The scheduled jobs alone: the hourly uptime check (15 a day) is about 465 minutes a month, the keep-alive about 15, and the daily check for trials past their end date (since 11 November 2026) about 30, so roughly a quarter of the allowance before CI runs on a push. If minutes run short, thin the uptime check first |
| gitleaks | Free, OSS. The GitHub Action needs an org license only if this repo moves under a GitHub Organization | — |
| Trivy (the image scan in CI) and its vulnerability database | Free, OSS (Apache-2.0). The binary is fetched from its GitHub release and checked by SHA-256; the database from Google's mirror of it, then ghcr.io. About a minute of CI a push. Added 11 November 2026 | ghcr.io rate-limits anonymous pulls of the database, which is why the mirror is tried first. If both refuse, the step fails and CI is red until a re-run: a gate that cannot fetch its rules does not pass by default |
| Cloudflare Pages (the Businesses BlackBox company site, `sites/businessesblackbox/`, and its DNS zone) | Free plan: unlimited static requests and bandwidth, 500 builds a month, 20,000 files a site, 25 MiB a file, custom domains with a certificate Cloudflare issues. Commercial use allowed. The zone's DNS is on Cloudflare's free plan. Snapshot 29 November 2026 from Cloudflare's Pages limits page as listed in search; read `developers.cloudflare.com/pages/platform/limits` on the day | A build past 500 a month waits until the next month; the site already published keeps being served. Build watch paths limit builds to changes in the site folder, so pushes to the app do not spend them. The site is about 600 KB of files, far inside every limit |
| actionlint (workflow lint in CI) | Free, OSS (MIT). Fetched by version and SHA-256. Seconds a push | — |
| Bicep (`infra/`) and Azure what-if (`infra-drift.yml`) | Free: Bicep is a compiler, and a what-if creates nothing. The drift check is one short job a week | — |
| Dependabot | Free on private repositories for version and security updates | Each pull request it opens runs CI, so each costs CI minutes: grouped weekly to keep that to a few a week |
| Workflow artifacts (the tested image, crossing from one CI job to the next; the SBOM) | GitHub Free: 500 MB of Actions storage on a private repository, shared with packages that are not containers. The image is about 100 MB and kept one day; the SBOM is under 1 MB and kept 90 | Storage past the allowance is billed or, with no payment method, uploads fail and CI goes red. At one image a day the rolling total stays near 100 MB |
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

That flag is `Tenant.kind`, and since 11 October 2026 it has three values:

| Kind | What it is | Who makes it | Can it change? |
|---|---|---|---|
| `LIVE` | A paying parlour's real book. Real people, real messages | `scripts/provision-parlour.ts`, on the owner's word. The script refuses a slug containing `demo` or `trial`, and the database refuses one starting `trial-` | It may be switched to `DEMO` and back, which tests use. It never becomes `TRIAL` |
| `DEMO` | Our sales showcase, Mmapula Memorial Services (DEMO), tenant `dddddddd-dddd-4ddd-8ddd-dddddddddddd`. Everyone in it is made up | `prisma/seed-demo.ts`, with `ALLOW_DEMO_SEED` and `--write` | As for `LIVE` |
| `TRIAL` | One prospect's own parlour for up to thirty days: twenty made-up account holders in ten scenarios, room for their staff to add two to each, then ended with `scripts/trial.ts end`, which deletes everything in it. Nothing ends one by itself. Every name starts `DEMO`, every number is from 082 000 0000 to 082 000 9999, and its name ends `(TRIAL)` | `scripts/trial.ts`, with `ALLOW_TRIAL_PROVISION` and `--write` | Never. A trial stays a trial, and no parlour becomes one. A parlour that signs is given a new `LIVE` one, and nothing is carried over |

Every guard that once read `kind = 'DEMO'` now reads `kind <> 'LIVE'`, in
the database and in the four TypeScript places that test the kind. A trial
therefore inherits everything that keeps the showcase from reaching a real
person: messages in demonstration only, no live message, numbers that are
never dialled, papers marked as demonstrations, the member app in
demonstration only, and being left out of every total across parlours
(`THREAT-MODEL.md` §8).

Inside a parlour, a member's own pages are narrowed once more (built
7 October 2026). They run as a third role, `app_member`, which `app_user`
switches into for one transaction and does not inherit. Its policies bind
every row it may read to one member, on top of the tenant policy, so a
member page that forgets to filter still shows one person's cover, and one
that forgets to say whose shows nobody's (`THREAT-MODEL.md` §3 and §7).

## 4. The data model, in outline

Every table below exists, carries `tenantId`, and is behind the same forced,
restrictive tenant policy. `ShiftAssignment`, once sketched here, was never
built: one named person and one named vehicle on a service is the capacity
clash the schedule shows.

```
Tenant ─┬─ User ── Role (owner, admin, staff, driver)
        │        └─ Session (hashed token; cookie is jose-signed)
        ├─ TenantBranding (letterhead; the parlour's waiting period, in days;
        │                  what it calls the main member)
        ├─ Plan (name, tier, listed premium, cover amount, what comes with it;
        │        frozen once saved, retired once, never deleted. A Member
        │        names one or none, and keeps their own premium)
        │
        ├─ Case ─┬─ Deceased
        │        ├─ Informant (next of kin; two consents, kept apart; the
        │        │            Member they are, when a person links them)
        │        ├─ CollectionJob (from → to, distance, order in the run)
        │        ├─ ServiceEvent (when, venue, cemetery, named staff and vehicle)
        │        ├─ CaseLine (coffin, tent, catering, grave, transport)
        │        ├─ Document (intake, quote, contract, burial order, programme,
        │        │            invoice — each a frozen snapshot)
        │        ├─ Payment (RECEIVED / REFUNDED events; no balance)
        │        ├─ MortuaryStay (an open stay is "in the cold room")
        │        ├─ TributeDraft ── TributePage (approved wording, frozen; a link)
        │        ├─ AnniversaryOptIn (the row is the permission)
        │        └─ CaseReview (words the family gave, written down by a person)
        ├─ IntakeDraft (a message not yet a case; a person turns it into one)
        │
        ├─ Member ─┬─ Dependant
        │          ├─ PremiumEvent (RECEIVED / REFUNDED for a named month)
        │          ├─ Certificate (frozen; its QR is checked with no account)
        │          ├─ MemberStatement (one month, frozen)
        │          ├─ Claim ──→ Case (who decided, when, and on what basis)
        │          ├─ MemberMessage (a reminder or a receipt; written, not sent)
        │          ├─ MemberCall (who phoned, when, how it went, a short note;
        │          │              appended, never changed)
        │          ├─ MemberAccessCode (one-time, seven days; only its SHA-256;
        │          │                    issued by a named user)
        │          └─ MemberDevice (an enrolled phone: token hash, PIN as argon2id)
        │                └─ MemberSession (thirty minutes, opened by the PIN)
        ├─ MessageSettings · MessageTemplate · MessageStandIn
        │
        ├─ StockItem ── StockMovement (opening, received, issued)
        ├─ Staff · Vehicle (named, so a Saturday double-booking shows)
        └─ AuditLog (who read or changed what, and when — includes
                     ACCESS_DENIED and LOGIN_FAILED; append-only; a
                     member's own reads name them in actorMemberId)
```

There is no `PolicySchedule`, no `PremiumDue` and no `LapseEvent`, though an
earlier outline had them. The schedule is one figure on the member, what is
due is that figure for each month since they joined, and "lapsed" is worked
out from which months have a receipt. A row saying "lapsed" would be a second
copy of that, and the two would disagree the first time a late premium was
recorded.

The same holds for the premium itself. What a month owed is the member's
one figure, read for every month since they joined, so changing that figure
would change what every past month owed. Nothing in the office edits it
yet, and putting a member on another plan leaves it alone (milestone 3,
below).

**The book.** `members.book` reads every member with their premium events in
one query and one audit entry. Paid up, due and lapsed are derived in
`src/lib/book-position.ts`; the counts and sums on the book and on the
owner's overview are in `src/lib/book-summary.ts` and `src/lib/overview.ts`.
The owner's Insights page (`/insights`, `src/lib/insights.ts`) reads the
same rules and adds what came in after a reached call, lapses as the book
read them on the last day of last month, new members by month and the days
a person took to decide a claim, with one audit entry of counts.
A claim names a member and, optionally, the case it is for; a person decides
it, and their name, the time and the basis are stored. A second decision is
refused.

**Member messages.** A reminder for a missed premium and a receipt for a
recorded one (`PLAN.md` §4). No SMS or WhatsApp is addressed to a member:
up to five workers who agreed stand in, and a demonstration to an SMS
stand-in is sent through BulkSMS (`src/lib/sms/`). An SMS or WhatsApp
message to a member is stored as written and not sent. The database refuses
a DEMO parlour set to live, a demonstration addressed to any number but its
stand-in's, a sixth stand-in, and any SMS or WhatsApp message to a member
past WAITING. Since 8 October 2026, in a demo parlour in demonstration
mode, a recorded premium's receipt is also placed in the member's own app
(below).

Sending is two transactions with the network between them: the sender
marks a message SENDING and commits, calls BulkSMS, then records SENT with
BulkSMS's id or FAILED with the reason. A message left SENDING is shown as
"not known whether it went" and is never resent by itself. Delivery is
asked of BulkSMS from the parlour's own session (Check delivery on
`/messages`) rather than by webhook, because a webhook arrives with no
parlour and finding one would need a lookup past row-level security.

**The member app (milestone 1, 7 October 2026).** A member reads their own
cover on their own phone, at `/my` (`PLAN.md` §4). On the member's page the
office gives a one-time code; on the phone the code and a six-digit PIN
enrol that phone, and after that the PIN alone opens it. What the member
sees is read-only and is facts from the record: the last twelve months of
premiums as the receipts show them (Paid, Part paid, Due, Not received), the
people on the cover, and the certificate and statements the office already
issued, as they were frozen. It never uses the office's standing words, so
it never says "Lapsed", and the member's copy of a statement leaves the
standing line out: whether cover holds is the parlour's to say. Nothing on it offers
anything, and names are as recorded. The pages read through `withMember`
as `app_member`, which holds `SELECT` on `Member`, `Dependant`,
`PremiumEvent`, `Certificate`, `MemberStatement` and `TenantBranding`, and
may append its own reads to `AuditLog`. Codes, phones and sessions are never
read by a member's pages: sign-in and the office's card read them, as
`app_user`. Every foreign key on the three new tables
names the member together with the parlour, because a key is checked past
row-level security. Not built: payments, reminders to the member's phone, a
QR to enrol, use without a network, and a demo member with a phone already
enrolled.

**The member app, milestone 2 (8 October 2026).** In a DEMO parlour whose
messages are in demonstration mode, a recorded premium's receipt is a
`MemberMessage` on channel `APP` and a `MemberInboxItem`, word for word the
same, from the wording as it was approved (its time and SHA-256 are stored
on the item), read by the member at `/my/inbox` as `app_member`, which
holds `SELECT` on `MemberInboxItem` and nothing on `MemberMessage`,
`MemberPushSubscription` or `MemberPushAttempt`. A member allows
notifications from that page; the permission, which holds the phone's push
address, is read and written for them as `app_user` in
`src/lib/auth/member-push.ts` and recorded as the member. After the office
records the premium, and after the response (`after()`), each phone that
allowed it is claimed under a per-parlour advisory lock, sent one sealed
RFC 8291 message signed with an RFC 8292 VAPID token (`src/lib/push/`, on
`node:crypto` and jose, no push library), and the push service's answer is
recorded. The phone shows only "There is a new message for you". The
database refuses, whatever the application does: an app message or inbox
item anywhere the member app is not open, for a held family, or with words
other than its message's or its wording's; any change to either, and any
delete by the application; a permission from a phone not signed in now,
and any change to one except ending it, which wipes the address; and a
sending attempt outside a live permission, for a held family, or past the
hour after the receipt was placed. It cuts a permission to twelve hours and
to the phone's own end. The wake hours and the daily caps are the
application's, counted under the lock.

**Plans, the parlour's word and follow-up calls (milestone 3, 9 October
2026).** Migration `20261008150000_plans_and_follow_up`, the 30th, with no
roles-file change. A `Plan` is the parlour's own data (`PLAN.md` §4): a
name, a tier, a listed premium, an optional cover amount and up to twenty
benefit lines, checked first in `src/lib/plans.ts` against the member
app's wording rules. A trigger refuses any change to a plan but retiring
it, once, on the database's clock; `app_user` may not delete one. A
member's `planId` is a key on the parlour and the plan together, and a
trigger refuses putting a member on a retired plan. Their premium stays on
`Member`: enrolment fills a blank one from the plan, and nothing else
copies it. `Member.callConsent` is the permission to be phoned, under the
same "consent needs a number" CHECK as SMS and WhatsApp.
`TenantBranding.memberTerm` is one of five fixed words
(`src/lib/member-term.ts`), and new certificates and statements freeze it,
certificates the plan too, as optional fields so older papers still print.
A `MemberCall` is stamped by the database's clock and refused, under a lock
on the member's row, unless the member agreed to be phoned on the number
they gave and their family is not held (`app_message_hold_reason`, the
reminders' own). "Asked not to be called" ends `callConsent` in the same
transaction; a wrong number ends `callConsent`, `smsConsent` and
`whatsappConsent` together, since all three were given on that number
(migration `20261101120000_wrong_number_ends_messages`). `app_user` may not change or delete a
call.
`npm run check:database` holds the four triggers and the refused grants
(`plan-and-call-guards`).

`/follow-up` is worked out on every visit in `src/lib/follow-up.ts` from
`memberStanding`, `premiumMonths` and `familyHold`, the functions the book,
the member's page and the reminders already use. Nothing is stored. The
list is one read of the book and one audit row with counts only
(`dal.followUp.list`). A member's calls are read under their page and
recorded against them, and a logged call writes the outcome to the trail,
never the note or the number.

The member app reads more of the same member (`member-dal.ts`): their
plan, the parlour's word, and their claims. `app_member` holds `SELECT` on
`Plan`, the parlour's offer, the same for every member and scoped by the
tenant policy alone, like `TenantBranding`. Of `Claim` it holds `SELECT` on
six columns only, `id`, `tenantId`, `memberId`, `openedAt`, `status` and
`decidedAt`, under its own RESTRICTIVE `member_isolation` policy; never
`basis`, `decidedByUserId`, `slaDueAt` or `caseId`, and `SELECT *` is
refused outright. `MEMBER_COLUMN_GRANTS` in `src/lib/db/boundary-checks.ts`
pins those six and the `member-claim-columns` check reads them back. Whether
a member's family is held for a funeral or a claim, which decides whether
the parlour's plans are shown, needs the funeral cases that `app_member`
cannot read, so it is asked as `app_user` in `src/lib/auth/member-hold.ts`
and recorded as the member, as `member-push.ts` does. No external service
was added, so there is no new row in §2.

**An informant who is a member (10 October 2026).** Migration
`20261010090000_informant_member`, the 31st, with no roles-file change.
`Informant.memberId` is the member a person in the office said the
informant is, by typing a membership number on the case file
(`cases.linkInformant`, `cases.unlinkInformant`, the case-file roles). Its
key names the parlour with the member, and it is indexed on the pair.
`app_message_hold_reason` counts a case whose informant is linked to the
member as one of the family's cases, beside a case on their cover and a case
one of their claims names, so the reminders, the receipts in the app, the
notifications, the call guard and the follow-up list hold that member while
the case is open and for the hold days after it was opened. `familyHold`
asks the same, and every loader reads the family's cases through
`FAMILY_CASES` in `src/lib/db/family-cases.ts`. Nothing is matched by name
or number, and only the link is stored. The trail records `{ linked }` on
the informant, never who. No external service was added, so there is no new
row in §2.

**Night-call path (wired):** `withActor` → `cases.openFromFirstCall` creates
Case + Deceased + Informant + CollectionJob in one transaction. Screens:
`/`, `/cases/new`, `/cases/[id]`. Role checks in the DAL: DRIVER sees
collections, not the book or the case file.

**Service scheduling (wired):** `cases.scheduleService` adds a ServiceEvent and
moves the case to `IN_PROGRESS`. Optional `staffId` and `vehicleId` name a
person and a vehicle from this parlour's roster. `serviceEvents.forDay` feeds
`/schedule` on one Africa/Johannesburg day, which highlights the same venue,
the same person, or the same vehicle twice (PLAN.md beat 04:00). The second
booking is kept so the clash stays on the list. Notes still hold ushers who
are not on the roster. `/fleet` is where those names are added.

**Case lines and stock (wired):** `cases.addLine` attaches coffin/tent/catering
(etc.) lines; optional `stockItemId` writes an ISSUED `StockMovement`.
Screens: lines form on `/cases/[id]`, inventory at `/stock`. Every change is
a movement (opening, received, issued), and the database derives
`StockItem.quantityOnHand` from them: a trigger moves the count with each
movement, with the item locked, refuses it going below nothing, and refuses
the count being written any other way. Same rule as money. Named
fleet rows are Staff and Vehicle, not stock quantities.

**Document pack and quotation branding (wired):** `tenantBranding.upsert` saves
letterhead at `/branding`. `cases.issueDocument` issues pack kinds; QUOTE
requires branding and lines, and freezes both into `Document.snapshot`.
`/cases/[id]/documents/[documentId]` reprints from that snapshot — a later
line edit must not rewrite what the family was shown. Intake, contract, burial
order, programme, and invoice freeze a pack snapshot and print from it the
same way.

**Payment events (wired):** `cases.recordPayment` appends `RECEIVED` or
`REFUNDED` on a case. Amounts are positive cents; direction is the kind.
Outstanding is derived from those events and the latest quotation snapshot —
there is no balance column. A refund larger than net receipts is refused.
`/cases/[id]` shows the derived figures and the event list. Method and
external reference describe the parlour's own till or bank. This software
does not take or hold the money. Premiums on the book are events of the same
kind, each for a named month.

**Mortuary register (wired):** `cases.admitToMortuary` opens a `MortuaryStay`.
Who is in the cold room is every stay with `releasedAt` null — since when is
`admittedAt`, and where they go next is `nextDestination`. `/mortuary` lists
those open stays, longest-resident first. Releasing sets `releasedAt` and
drops them off that list without deleting the stay. A second open stay on the
same case is refused. Location is a label, not a shelf count. Saturday fleet
clashes are the named Staff and Vehicle foreign keys on ServiceEvent.

Two shapes worth getting right early:

- **A claim links a Member to a Case.** That link is the product's real
  advantage: the parlour that holds the policy usually does the funeral, and
  nobody else can see both sides. The member's page and the case file both
  show it.
- **Money is recorded as events, not as a balance.** A premium due, a premium
  paid, a lapse. Balances are derived. This is what makes a statement
  defensible when a member disputes it, and it is the same reason the sibling
  project stores audit actuals rather than percentages.

## 5. The AI layer, and what each part is allowed to do

**Four rows of the "Model does" column are built, in part: the staff
assistant, with a member's assistant beside it (10 October 2026,
`src/lib/assistant/`); document extraction for one document, the notice
of death; WhatsApp intake as far as reading the basics from a pasted
message; and a first draft of the tribute (all three 28 October 2026).** No other model is called anywhere in
the product. The table is the limit
each part has to stay inside, written before any of it existed so that the
limit is not negotiated afterwards.

*The two assistants.* Both call Claude from a server action; the key is a
server secret (`DEPLOY.md` §6 step 9) and never reaches a browser. Neither
can write: their tools only read, so neither can decide a claim, record a
premium or send a message.

- *Office (`/assistant`).* Owner, admin and staff, never a driver. Its
  tools (`office-tools.ts`) read the book, plans, claims, cases, cold room,
  schedule, price list and follow-up list through `withActor`, so
  row-level security keeps it in the parlour, the DAL's role checks apply,
  and every read is in the audit trail with "assistant" in its purpose.
  Retrieval is the database, asked through those tools, not a vector index:
  office questions are about named people and counts, which a query answers
  exactly, and a copy of family records in an embedding store would be one
  more place outside row-level security for them to leak from.
- *Member (Messages tab, `/my/inbox?view=ask`, since 6 December 2026;
  `/my/assistant` before, which now sends the member there).* Reads only the signed-in member's cover,
  through `withMember` as `app_member`; no tool takes a member or an id.
  The parlour's plans come through `otherPlansFor`, so a family held for a
  funeral or a claim is not shown them. It describes plans as listed and
  never says which to take: a personal recommendation is advice under FAIS
  (§6), and waits on the written advice. **This departs from the first
  standing rule below** (a person approving what a model writes before a
  family reads it): nobody reads each answer first. What stands in for that
  person is `member-guard.ts`, which holds back any answer that breaks the
  member app's own wording rules (whether cover holds, a title before a
  name, an offer) and shows the parlour's number instead. That is a word
  check, in English; `THREAT-MODEL.md` §7 lists what it does not catch.
  The member app opens only in demo parlours today, so no real family
  reads these answers yet.
- *Recorded.* One audit row a question (`AssistantQuestion`): who, when,
  the tools used, how it ended and the tokens. Never the question or the
  answer. The daily limits are counted from those rows.
- *Tested.* `src/lib/db/assistant.test.ts` runs both against two parlours
  with a scripted model and checks what each tool handed it.

*The notice of death.* "Read the notice of death from a photo" on the
first-call form, shown only when the assistant is switched on. The photo
goes to the model from a server action (`src/app/cases/new/
notice-action.ts`, `src/lib/assistant/read-notice.ts`), with no tools and
a JSON schema that allows six fields back: what the document is, and the
deceased's forenames, surname, ID number, date and place of death. No
field for the cause of death or sex. Each field is checked as if a person
typed it, one that fails is set aside and named, and the form fills only
empty boxes; a person checks and opens the case. Staff only, counted
against the office's daily limit, one audit row a reading without its
contents. Tested in `src/lib/assistant/notice-of-death.test.ts`,
`src/lib/db/notice-reading.test.ts` and `src/app/cases/new/
notice-words.test.ts`; proved in a browser against a stand-in provider
(`scripts/spikes/prove-notice-photo.mjs`). The ID beside it is read from
its barcode on the device, with no model (`src/lib/id-photo.ts`).

*A waiting message.* "Read the names from the message" on each draft in
Intake, also only when switched on. The server reads the draft as saved,
under row-level security (`intakeDrafts.textFor`), and asks for five
fields: whether a death is reported, the deceased's name, the sender's
name and number, where to collect from. No consent field: the form's
consent boxes are never filled from a message, and the page says a person
asks. Same checks, same rule of filling only empty boxes, same audit row.
Tested in `src/lib/assistant/intake-message.test.ts`,
`src/lib/db/message-reading.test.ts` and `src/app/intake/
message-words.test.ts`; proved with `scripts/spikes/
prove-intake-message.mjs`. Both readings share `office-reading.ts`, the
order every one-request reading follows, and `src/lib/form-fill.ts`, the
rule a form follows when it is offered one.

*A first draft of the tribute.* "Write a first draft from what the
family told you" on the case file's Tribute card, only when switched on.
The person types what the family said; the server reads the deceased's
name from the case (`tributes.nameFor`) and sends those two things only
(`src/lib/assistant/tribute-draft.ts`, `write-tribute.ts`). The draft
comes back to the page and is saved only when the person puts it in the
tribute box and saves it, and printed only after a person approves it,
as typed words are. Before it is shown, code holds it to the family's
words: a he or she the family did not use for anyone, a title before a
name they did not write, a number they did not give (an age worked out
from a year), or more than a programme takes, and it is not shown at all.
The audit row records it as WITHHELD with the rule, so how often the
model breaks one is counted, not guessed. Tested in
`src/lib/assistant/tribute-draft.test.ts` and
`src/lib/db/tribute-drafting.test.ts`; proved with
`scripts/spikes/prove-tribute-draft.mjs`, where the stand-in's first
draft says "she" and the page does not show it.

*Measured, once there is a key.* `npm run eval:readings` sends the cases
in `evals/readings/` through the same request builders and checks, and
counts each field right, blank, wrong or invented. A blank costs a person
typing; a wrong or invented value is the one that could reach a burial
order, so that count decides whether a reader stays switched on, and on
which model. It has not yet been run against the provider.

What stands in each other part's place today is ordinary software:

- *Document extraction, beyond the notice of death:* intake stores text a
  person pasted, and a person types the names. A bank letter and the other
  claim documents are typed.
- *WhatsApp intake:* the parlour's own number is built behind a switch
  (29 October 2026, `src/lib/whatsapp/`), not yet connected. Messages
  arrive in `/intake` as drafts, one per first call, where the model can
  read the names from them for a person to check, as from a pasted
  message. Nothing classifies urgency and nothing answers the sender: a
  person writes every reply and presses Send, within WhatsApp's 24 hours.
- *Staff assistant without a model:* `/answers` reads the parlour's own
  price list, waiting period and book. It looks records up and does not
  generate anything, and it still works with the assistant switched off.
- *Tribute drafting, with the assistant off, and the programme:* a person
  types the words and a person approves them. The order of service is
  issued as a document a person fills in.
- *Lapse risk and claims anomaly:* `/outlook` names these screens and shows
  counts of records. They wait for about twelve months of a real parlour's
  own history. Demo data is not that history, and there is no score.
  `/follow-up` (9 October 2026) lists, by a rule over receipts, the members
  a person phones; it is the baseline a lapse model would be measured
  against (`PLAN.md` §4, Phase 4). `/insights` (10 October 2026) counts the
  same records for the owner and suggests next steps by fixed rules, such
  as who missed one month and may be phoned. It holds no score, no
  percentage and no forecast, and a test fails the build if one appears.
- *Route optimisation:* ordinary arithmetic, no model and no maps service
  (29 October 2026, `src/lib/routing/`). Each stop is placed once, by
  coordinates pasted from a map or a WhatsApp location, or looked up on
  OpenStreetMap's place search when that is switched on. The order that
  is shortest in a straight line from the parlour and back is proposed,
  with the kilometres saved, and a person presses "Use this order" or
  sets their own. Straight-line distance is not road distance: on gravel
  between villages the shorter-looking order can be the slower one, which
  is why it is a proposal. A road-distance service is the swap, behind
  the same proposal.

| Feature | Model does | Human does |
|---|---|---|
| Document extraction | Reads an ID, a death notification, a bank letter; proposes field values | Confirms before anything is saved |
| WhatsApp intake | Classifies urgency, collects the basics, answers hours and prices | Takes over the moment a death is reported |
| Staff assistant | Answers from the parlour's own records: book, plans, claims, cases, cold room, schedule, price list | Decides every claim, and acts on any answer |
| Member's assistant | Answers a member about their own cover, from the record | Nobody per answer: `member-guard.ts` stands in, see above |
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
  writing. This is cheaper than the alternative. What a member may be shown
  on their own phone is part of that question (`PLAN.md` §8): the member app
  shows the record's facts and no standing, until the advice says what else
  it may say.

**POPIA.** The deceased is not a data subject under POPIA, but the informant,
the members and every dependant are. Two consents, kept apart: consent to be
contacted about a case, and consent to be marketed to. Holding somebody's number
is not permission to use it — the sibling project makes the same distinction and
it is the right one.

**Security controls that are in scope from Phase 0**, not bolted on:

- RLS-enforced tenant isolation, with a test that fails the build
- Member isolation inside a parlour (7 October 2026): a member's pages run as `app_member`, held to one member by RESTRICTIVE policies, to an exact list of grants (`MEMBER_GRANTS`, and since 9 October `MEMBER_COLUMN_GRANTS` for six columns of `Claim`), and by the `member-isolation` check, which since then also counts a table the role holds only column grants on. Tests run raw SQL as that role with two members in one parlour
- A boundary that is shown to catch its own removal: `npm run verify:boundary` breaks it twenty-seven ways inside transactions that are rolled back, and CI fails if a break goes unnoticed. Twelve of the twenty-seven are on the member role, three of those on claims; two are on the member app's guards and four on the plan and call guards, one of those a single-column grant that lets the application rewrite a call; one limits the tenant policy to a single command, and one is a single-column grant, which the grant check used not to see
- A database that can be asked whether it is ready: `npm run check:database` is read-only, runs as the application's own role, and names any other role holding a table or a lookup. `npm run prove:hosted-setup` rebuilds the hosted setup in CI on a database whose admin is not a superuser, because that difference once refused every sign-in ([`DEPLOY.md`](DEPLOY.md), `THREAT-MODEL.md` §5)
- Audit log on **reads** of member and claim records, not only writes. The
  question "who looked at this family's file" needs an answer. A member
  reading their own cover is recorded as the member, in `actorMemberId`,
  never as a staff user
- Least-privilege roles: a driver sees collections, not the book. Enforced in
  the DAL (`src/lib/db/authorize.ts`); denials write `ACCESS_DENIED` on a
  second connection so a thrown refusal cannot erase its own trail.
  Since 6 November 2026 the owner can also name roles ("Receptionist",
  "Mortuary attendant") and tick which of ten areas each opens
  (`src/lib/roles.ts`, `ParlourRole`, migration `20261106120000_parlour_roles`).
  A role only narrows: it sits on staff or admin, the level's refusals still
  apply, and `assertRole` refuses every area left unticked, reading the role
  from the person's row inside each transaction rather than trusting the
  caller. Every guarded entity is mapped to an area in `src/lib/db/areas.ts`,
  and a new one that is not does not compile. The database keeps a role off
  the owner, off another parlour, and at the role's own level
- Refusals and faults are told apart by type, so a form never shows an internal error. A sentence written for the person at the form is thrown as a `Refusal` (`src/lib/refusal.ts`); a database guard's RAISE is turned back into one at the data layer's edge (`withActor`, `withMember`), carrying only the guard's own sentence. Anything else (Prisma's report of a failed call, which names source files, tables and columns; an unreachable database; a bug) is thrown on to `src/app/error.tsx`, which shows Next's digest as a reference to find in the server logs. Pages and actions get the signed-in person through `actorOrSignIn()` (`src/lib/db/actor.ts`), which sends only a missing or ended session to sign in, so a database fault is no longer disguised as being signed out (11 November 2026)
- The data layer is `src/lib/db/dal/`: `withActor` in `index.ts` is the only way in, each accessor (`dal.members`, `dal.cases`, ...) is one module holding its type and implementation, and `audit.ts` holds the read audit and `assertRole` every accessor goes through. It was one 7,000-line `dal.ts` until 11 November 2026, split without a change of behaviour
- Secrets in the platform's secret store; none in the repository. Gitleaks runs as a pre-commit hook and again in CI (`.github/workflows/ci.yml`)
- A build pipeline that holds only what each job needs (11 November 2026): the job that installs and runs third-party code cannot write a package or keep a token; a separate job pushes the exact image that was tested. Every action is pinned to a commit, the base image to a digest, and fetched tools to a SHA-256; Dependabot moves the pins after a cooldown. The built image is scanned by Trivy, which fails on a fixable HIGH or CRITICAL (with `.trivyignore.yaml` as the dated exception), and leaves a CycloneDX bill of materials with the run. actionlint and shellcheck check the workflows themselves (`ci.yml` says why each)
- Security headers on every response: HSTS, `frame-ancestors 'none'`, nosniff, a referrer policy, a Permissions-Policy that leaves only the camera, COOP. Checked against a running server and the image in CI, not only in config (`src/lib/security-headers.ts`). No `script-src` yet: `THREAT-MODEL.md` §10
- The Azure app described as code (`infra/`), compiled in CI, and compared with the live app every week by a read-only what-if (`infra/README.md`)
- Dependency and secret scanning in CI, and a build that fails on a high finding. An advisory that reaches only development tooling and has no fixed version can be accepted in `security/audit-exceptions.json`, by id, with a reason and a date after which the build fails again; one that reaches what is deployed cannot. Lint is blocking from commit one
- Sign-in for an account is held for fifteen minutes after five wrong passwords, worked out from the audit trail (`THREAT-MODEL.md` §7). A member's phone is held the same way after five wrong PINs, and ended after fifteen since its last good sign-in, so the member needs a new code from the office
- Demo data is a `Tenant.kind = DEMO` row, seeded only with `ALLOW_DEMO_SEED` and `--write`, and filtered out of LIVE aggregates by `liveTenants()`. A trial is a `Tenant.kind = TRIAL` row, opened only with `ALLOW_TRIAL_PROVISION` and `--write`. The guards that keep made-up people from a real person now read `kind <> 'LIVE'`, so they hold for both (§3)
- Backups with a restore that has actually been run, once, on purpose
- Short-lived signed URLs for documents; no public blob containers
- A written incident plan before the first client, not after the first incident. Drafted in [`INCIDENT-PLAN.md`](INCIDENT-PLAN.md); the names, the host's logs and the notification duty are still to fill in
- A written threat model of the tenant boundary, the login lookups, the operator role, and the member app: [`THREAT-MODEL.md`](THREAT-MODEL.md)
