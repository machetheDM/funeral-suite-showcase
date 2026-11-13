-- A third kind of parlour: a trial, one per prospect, made up from end to
-- end and removed on the day it ends (the owner's ask of 10 October 2026).
--
-- On its own because Postgres will not use an enum value inside the
-- transaction that adds it, and Prisma runs each migration in one
-- transaction (20261008090000 is the same case for APP). Every rule that
-- names TRIAL is in the next migration, 20261010120100.
--
-- No roles-file change: nothing here is read before a parlour is known.
--
-- Handwritten.

ALTER TYPE "TenantKind" ADD VALUE 'TRIAL';
