# 0005. Hand-rolled sessions instead of Auth.js

- Status: Accepted
- Decided: September 2026, after a spike

## Context

Parlour staff have phones, not corporate identities. Members have no email
in the book at all. Every session must carry exactly one tenant, and every
table must carry `tenantId` ([0001](0001-tenant-isolation-in-postgres-rls.md)).

## Decision

- Staff: email and password, argon2id, a jose-signed cookie. The database
  stores a SHA-256 hash of the session token, never the token.
- Members: the office gives a one-time code at the desk, which enrols the
  member's own phone; a six-digit PIN then opens a thirty-minute session.
  Member tokens carry an audience the staff reader refuses.
- Five wrong passwords or PINs hold the account or phone for fifteen
  minutes; fifteen wrong PINs end the phone. A per-address limit protects
  the sign-in and enrolment pages.
- A disabled user and a wrong password get the same message.

## Alternatives considered

- **Auth.js v5.** Spiked and rejected: its adapter tables have no `tenantId`,
  so they would have been the only tables outside the tenant boundary.
- **Magic links or SMS codes.** The book holds no member email, and holding a
  phone number is not permission to text it.

## Consequences

- We own the security of the session code, so it has its own section in the
  threat model and its own tests.
- No OAuth or SSO; acceptable for a six-person business, revisited if a
  parlour group with an identity provider signs.

## How we know it holds

- `src/lib/auth/*.test.ts` (sessions, lockout, member sign-in, address limit).
- The `prove-address-limit` workflow exercises the limit from a fixed address.

Long form: [`THREAT-MODEL.md` §7](../THREAT-MODEL.md),
[`ARCHITECTURE.md` §1](../ARCHITECTURE.md).
