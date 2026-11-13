-- The member's own app, as a channel a message can take (Customer app,
-- milestone 2, docs/PLAN.md §4).
--
-- On its own because Postgres will not use an enum value inside the
-- transaction that adds it, and Prisma runs each migration in one
-- transaction (20261007100000 names no SENDING for the same reason). Every
-- rule about APP is in the next migration.
--
-- Handwritten.

ALTER TYPE "MessageChannel" ADD VALUE 'APP';
