# 0009. Demo and trial parlours are tenants that can never reach a real person

- Status: Accepted
- Decided: September 2026 (demo); trials 10 and 11 October 2026; the end
  of a trial enforced 11 November 2026

## Context

The product is sold cold, with a demo. A prospect may also try it for up to
thirty days with their own staff. Made-up people must never inflate a real
parlour's numbers, and no message, call or document from a demo may reach a
real person.

## Decision

- `Tenant.kind` is `LIVE`, `DEMO` or `TRIAL`. Demo and trial are ordinary
  tenants behind the same RLS; there is no separate code path.
- Every guard reads `kind <> 'LIVE'`, in the database and in code: messages
  in demonstration only, numbers never dialled, papers marked as
  demonstrations, excluded from every cross-parlour total via
  `liveTenants()`.
- Seeding and trial provisioning need an explicit environment flag and
  `--write`, preview by default, and re-check the tenant's kind at the
  moment of writing.
- A trial never becomes `LIVE`. A parlour that signs gets a new tenant and
  nothing is carried over.
- A trial ends on its date without anybody remembering. Every staff and
  member sign-in stops at midnight on the last day, and a member's phone
  can neither enrol nor use its PIN after it. Deleting the trial stays a
  person's act (`scripts/trial.ts end`, preview first): a daily job reads
  `app_lookup_trials_past_end`, which answers ids and end dates and no
  names, and stays red until somebody has ended each one.

## Consequences

- Sales can reset and re-show the demo from the office without an operator.
- Trial names, numbers (082 000 0000 to 082 000 9999) and the `(TRIAL)`
  suffix make made-up data visible on every screen.

## How we know it holds

- `src/lib/demo/*.test.ts`, `src/lib/trial/*.test.ts`, and a test asserting
  demo ids never appear in a `LIVE` aggregate.
- `demo-reset-only-demo` in `check:database`, with breaks in
  `verify:boundary`.
- `.github/workflows/trials-past-end.yml`, every morning.

Long form: [`ARCHITECTURE.md` §3](../ARCHITECTURE.md),
[`THREAT-MODEL.md` §8](../THREAT-MODEL.md).
