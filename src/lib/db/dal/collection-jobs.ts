import type { CollectionJob } from "@/generated/prisma/client";
import { FIELD_REFUSALS, fieldEventProblem, phoneFor, type FieldEventInput, type FieldRun } from "@/lib/field/run";
import { parlourDayBounds, parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES, COLLECTION_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { refuseTabletClock } from "./shared";

export type CollectionJobsDal = {
  byId(id: string): Promise<CollectionJob | null>;
  list(): Promise<CollectionJob[]>;
  /**
   * Jobs still to do, in the order someone set. Done and cancelled stay
   * off the run. Unordered jobs sort last. Drivers may read and reorder.
   */
  openRun(): Promise<CollectionJob[]>;
  /** Rewrites routeOrder to 1..n. Ids must all be open jobs in this parlour. */
  setRoute(ids: string[]): Promise<void>;
  /**
   * What the tablet carries: the open run, and today's done jobs, each
   * with what it needs at the door and what has been tapped on it. The
   * informant's number only when they agreed to be contacted about the
   * case. Read once and kept on the tablet for when there is no signal.
   */
  fieldRun(): Promise<FieldRun>;
  /**
   * One tap from the tablet. The id was made on the tablet: the same
   * event sent again is "already", not a second row. A refusal is an
   * Error with words the driver can act on.
   */
  recordEvent(input: FieldEventInput): Promise<"stored" | "already">;
};

export function makeCollectionJobsDal(tx: TenantClient, actor: Actor, context: AccessContext): CollectionJobsDal {
  return {
    async byId(id) {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionJob", id);
      const row = await tx.collectionJob.findUnique({ where: { id } });
      await record(tx, actor, context, "READ", "CollectionJob", id, {
        found: row !== null,
      });
      return row;
    },
    async list() {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionJob");
      const rows = await tx.collectionJob.findMany({
        orderBy: { createdAt: "desc" },
      });
      await record(tx, actor, context, "READ", "CollectionJob", null, {
        count: rows.length,
      });
      return rows;
    },
    async openRun() {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionJob");
      const rows = await tx.collectionJob.findMany({
        where: { status: { in: ["PENDING", "ASSIGNED"] } },
        orderBy: [{ routeOrder: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
      });
      await record(tx, actor, context, "READ", "CollectionJob", null, {
        count: rows.length,
        run: true,
      });
      return rows;
    },
    async setRoute(ids) {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionJob");
      const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
      if (unique.length === 0) throw new Refusal("The run needs at least one collection.");
      const open = await tx.collectionJob.findMany({
        where: { id: { in: unique }, status: { in: ["PENDING", "ASSIGNED"] } },
        select: { id: true },
      });
      if (open.length !== unique.length) {
        throw new Refusal("Every stop must be an open collection in this parlour.");
      }
      await tx.collectionJob.updateMany({
        where: { status: { in: ["PENDING", "ASSIGNED"] } },
        data: { routeOrder: null },
      });
      for (let index = 0; index < unique.length; index += 1) {
        await tx.collectionJob.update({
          where: { id: unique[index] },
          data: { routeOrder: index + 1 },
        });
      }
      await record(tx, actor, context, "UPDATE", "CollectionJob", null, {
        order: unique.length,
      });
    },
    async fieldRun() {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionJob");
      const today = parlourDayBounds(parlourDayOf(new Date()));
      const rows = await tx.collectionJob.findMany({
        where: {
          OR: [
            { status: { in: ["PENDING", "ASSIGNED"] } },
            { status: "DONE", events: { some: { receivedAt: { gte: today?.start } } } },
          ],
        },
        orderBy: [{ routeOrder: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
        select: {
          id: true,
          status: true,
          routeOrder: true,
          collectFrom: true,
          deliverTo: true,
          notes: true,
          caseId: true,
          case: {
            select: {
              reference: true,
              deceased: { select: { fullName: true } },
              informant: { select: { fullName: true, phone: true, contactConsent: true } },
              serviceEvents: {
                where: { startsAt: { gte: new Date() } },
                orderBy: { startsAt: "asc" },
                take: 1,
                select: { venue: true },
              },
            },
          },
          events: {
            orderBy: { happenedAt: "asc" },
            select: { id: true, kind: true, note: true, happenedAt: true, recordedBy: { select: { name: true } } },
          },
        },
      });
      const me = await tx.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
      const parlour = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      const live = parlour?.kind === "LIVE";
      await record(tx, actor, context, "READ", "CollectionJob", null, { count: rows.length, field: true });
      // The cold room register, for those who keep it: who is in, and who
      // left today, so a release made at the door stays in sight. A driver
      // collects and does not keep the register, as in the office.
      let coldRoom: FieldRun["coldRoom"] = null;
      if (CASE_FILE_ROLES.includes(actor.role)) {
        const stays = await tx.mortuaryStay.findMany({
          where: { OR: [{ releasedAt: null }, { releasedAt: { gte: today?.start } }] },
          orderBy: [{ admittedAt: "asc" }, { createdAt: "asc" }],
          select: {
            id: true,
            caseId: true,
            location: true,
            nextDestination: true,
            admittedAt: true,
            releasedAt: true,
            case: { select: { reference: true, deceased: { select: { fullName: true } } } },
          },
        });
        await record(tx, actor, context, "READ", "MortuaryStay", null, { count: stays.length, field: true });
        coldRoom = {
          stays: stays.map((stay) => ({
            id: stay.id,
            caseId: stay.caseId,
            caseReference: stay.case.reference,
            deceasedName: stay.case.deceased?.fullName ?? null,
            location: stay.location,
            nextDestination: stay.nextDestination,
            admittedAt: stay.admittedAt.toISOString(),
            releasedAt: stay.releasedAt?.toISOString() ?? null,
          })),
        };
      }
      // This person's first calls from the tablet today: where each is
      // now, never its words, which went to the office and need not stay
      // on a tablet that can be lost.
      let firstCalls: FieldRun["firstCalls"] = null;
      if (CASE_FILE_ROLES.includes(actor.role)) {
        const drafts = await tx.intakeDraft.findMany({
          where: { source: "FIELD", createdByUserId: actor.userId, createdAt: { gte: today?.start } },
          orderBy: { createdAt: "asc" },
          select: { id: true, createdAt: true, status: true, case: { select: { reference: true } } },
        });
        firstCalls = drafts.map((draft) => ({
          id: draft.id,
          at: draft.createdAt.toISOString(),
          status: draft.status,
          caseReference: draft.case?.reference ?? null,
        }));
      }
      return {
        userId: actor.userId,
        userName: me?.name ?? "",
        readAt: new Date().toISOString(),
        coldRoom,
        firstCalls,
        jobs: rows.map((row) => ({
          id: row.id,
          status: row.status,
          routeOrder: row.routeOrder,
          collectFrom: row.collectFrom,
          deliverTo: row.deliverTo,
          notes: row.notes,
          caseId: row.caseId,
          caseReference: row.case.reference,
          deceasedName: row.case.deceased?.fullName ?? null,
          nextVenue: row.case.serviceEvents[0]?.venue ?? null,
          // A number held is not permission to use it (AGENTS.md, POPIA).
          // Outside a live parlour the number was made up: shown, marked,
          // never offered to dial (callNumber, as on the case file).
          informant: row.case.informant?.contactConsent
            ? { name: row.case.informant.fullName, ...phoneFor(row.case.informant.phone, live) }
            : null,
          events: row.events.map((event) => ({
            id: event.id,
            kind: event.kind,
            note: event.note,
            happenedAt: event.happenedAt.toISOString(),
            by: event.recordedBy.name,
          })),
        })),
      };
    },
    async recordEvent(input) {
      await assertRole(actor, context, COLLECTION_ROLES, "CollectionEvent", input.jobId);
      const problem = fieldEventProblem(input);
      if (problem) throw new Refusal(problem);
      const note = input.note?.trim() || null;
      const job = await tx.collectionJob.findUnique({ where: { id: input.jobId }, select: { status: true } });
      if (!job) throw new Refusal(FIELD_REFUSALS.noJob);
      if (job.status === "CANCELLED") throw new Refusal(FIELD_REFUSALS.cancelled);
      // The database checks again against its own clock, which is the one
      // that counts.
      refuseTabletClock(input.happenedAt);
      // ON CONFLICT DO NOTHING, not a caught unique violation: a violation
      // aborts the transaction, and two replays of one tap can arrive at
      // once from a tablet whose first answer was lost.
      const { count } = await tx.collectionEvent.createMany({
        data: [
          {
            id: input.id,
            tenantId: actor.tenantId,
            collectionJobId: input.jobId,
            kind: input.kind,
            note,
            happenedAt: new Date(input.happenedAt),
            recordedByUserId: actor.userId,
          },
        ],
        skipDuplicates: true,
      });
      if (count === 0) {
        const existing = await tx.collectionEvent.findUnique({
          where: { id: input.id },
          select: { collectionJobId: true, kind: true, recordedByUserId: true },
        });
        if (
          existing &&
          existing.collectionJobId === input.jobId &&
          existing.kind === input.kind &&
          existing.recordedByUserId === actor.userId
        ) {
          return "already";
        }
        throw new Refusal(FIELD_REFUSALS.notStored);
      }
      await record(tx, actor, context, "CREATE", "CollectionEvent", input.id, {
        jobId: input.jobId,
        kind: input.kind,
        happenedAt: input.happenedAt,
      });
      return "stored";
    },
  };
}
