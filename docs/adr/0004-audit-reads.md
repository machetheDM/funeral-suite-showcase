# 0004. Reads are audited, and refusals survive a rollback

- Status: Accepted
- Decided: September 2026; refusals on a second connection in Phase 1

## Context

Under POPIA, members and dependants are data subjects. "Who looked at this
family's file?" is a question a parlour owner, a regulator or a family can
ask, and a write-only audit log cannot answer it.

## Decision

- Every tenant-scoped access goes through `withActor` (staff,
  `src/lib/db/dal/index.ts`) or `withMember` (a member,
  `src/lib/db/member-dal.ts`), which writes an `AuditLog` row with the actor, the purpose and
  the record for **reads** as well as writes.
- The actor's email is copied into the row, not joined, so the trail stays
  readable after a staff member leaves.
- A refused access is written as `ACCESS_DENIED` on a **second connection**,
  so the exception that rolls back the request cannot roll back its own
  evidence.
- The assistant's tool calls go through the same layer, with "assistant" in
  the purpose.
- Sign-in lockouts and the assistant's daily caps are counted from the audit
  trail, not from a separate counter that could disagree with it.

## Alternatives considered

- **Database-level logging (pgaudit).** Not available on the free Supabase
  tier, and it records SQL, not which person asked for which family.

## Consequences

- The audit table is the busiest table in the database. It is indexed by
  tenant and time, by record, by staff actor and by member actor, for the
  questions that read it.
- `dal.unaudited` is an escape hatch for the few reads that are not about a
  person. RLS still applies there, and each use is a review question.

## How we know it holds

- DAL tests (`dal.test.ts`, `case-file.test.ts` and others) assert the audit
  rows; `lockout.ts` stores nothing of its own and `lockout.test.ts` derives
  the hold from the trail.

Long form: [`HANDOVER.md` §6.5](../HANDOVER.md),
[`ARCHITECTURE.md` §6](../ARCHITECTURE.md).
