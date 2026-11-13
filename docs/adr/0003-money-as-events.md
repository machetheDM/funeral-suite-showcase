# 0003. Money is recorded as events; balances are derived

- Status: Accepted
- Decided: September 2026

## Context

The owner's question is "how many paid-up members do I have right now?".
A stored balance answers it until the first correction, back-dated receipt or
refund, and after that nobody can say why the number is what it is. The
software also never holds money (refusal 3): the parlour has already been
paid by the time anything is recorded.

## Decision

- Premiums and case payments are events: a premium received or refunded
  for a calendar month, a case payment received or refunded, a premium
  change from a given month in a person's name. There is no balance or
  paid-up column.
- Positions (paid up, due, lapsed; what is outstanding on a case) are derived
  from those events, the member's schedule and frozen snapshots, such as the
  quotation a family accepted.
- Documents (quote, contract, invoice) are frozen snapshots at issue, so a
  later price change cannot rewrite what a family signed.

## Alternatives considered

- **A stored balance updated in the same transaction.** Faster reads, but two
  sources of truth that drift apart silently.

## Consequences

- Reads do more work. A small parlour has hundreds to a few thousand
  members, so the derivation is cheap; it has not needed a cache.
- Every figure on the owner's dashboard can be explained back to the rows
  that produced it, which is what an auditor or a disputing family needs.
- Bank-statement matching compares events to statement lines; it never edits
  either.

## How we know it holds

- `prisma/schema.prisma` has no balance or paid-up field on any model.
- `book-position.test.ts`, `book-summary.test.ts`, `quotation-snapshot.test.ts`
  and `bank-statement.test.ts` derive positions from events.

Long form: [`ARCHITECTURE.md` §4](../ARCHITECTURE.md), [`AGENTS.md`](../../AGENTS.md).
