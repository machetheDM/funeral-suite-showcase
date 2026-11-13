import type { MortuaryStay } from "@/generated/prisma/client";
import { FIELD_REFUSALS, fieldTapProblem, type ColdRoomAdmitInput, type ColdRoomReleaseInput } from "@/lib/field/run";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { refuseTabletClock } from "./shared";

export type MortuaryDal = {
  /**
   * Who is in the cold room now: open stays, longest-resident first.
   * Released stays stay on the case file and off this list.
   */
  currentlyIn(): Promise<MortuaryRegisterEntry[]>;
  /** Every stay on a case, admission order. Includes those who have left. */
  listForCase(caseId: string): Promise<MortuaryStay[]>;
  /**
   * Into the cold room, tapped on the tablet. The stay's id was made on
   * the tablet, so the same admission sent again is "already", not a
   * second stay. A refusal is an Error with words the person can act on.
   */
  admitFromField(input: ColdRoomAdmitInput): Promise<"stored" | "already">;
  /**
   * Out of the cold room, tapped on the tablet. The release carries its
   * own id: sent again, it is "already"; a stay somebody else already
   * released is refused, not written over.
   */
  releaseFromField(input: ColdRoomReleaseInput): Promise<"stored" | "already">;
};

/** Someone still in the cold room, with the name the register is read by. */
export type MortuaryRegisterEntry = MortuaryStay & {
  case: {
    id: string;
    reference: string;
    deceased: { fullName: string } | null;
  };
};

export function makeMortuaryDal(tx: TenantClient, actor: Actor, context: AccessContext): MortuaryDal {
  return {
    async currentlyIn() {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay");
      const rows = await tx.mortuaryStay.findMany({
        where: { releasedAt: null },
        orderBy: [{ admittedAt: "asc" }, { createdAt: "asc" }],
        include: {
          case: {
            select: {
              id: true,
              reference: true,
              deceased: { select: { fullName: true } },
            },
          },
        },
      });
      await record(tx, actor, context, "READ", "MortuaryStay", null, {
        open: true,
        count: rows.length,
      });
      return rows;
    },
    async listForCase(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", caseId);
      const rows = await tx.mortuaryStay.findMany({
        where: { caseId },
        orderBy: [{ admittedAt: "asc" }, { createdAt: "asc" }],
      });
      await record(tx, actor, context, "READ", "MortuaryStay", null, {
        caseId,
        count: rows.length,
      });
      return rows;
    },
    async admitFromField(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", input.caseId);
      const problem = fieldTapProblem(input);
      if (problem) throw new Refusal(problem);
      refuseTabletClock(input.happenedAt);
      const kase = await tx.case.findUnique({ where: { id: input.caseId }, select: { status: true } });
      if (!kase) throw new Refusal(FIELD_REFUSALS.noCase);
      if (kase.status === "CLOSED") throw new Refusal(FIELD_REFUSALS.caseClosed);
      const location = input.location.trim();
      // ON CONFLICT DO NOTHING, for the reason recordEvent gives. With no
      // target it also stands back for the one-open-stay index: an
      // admission with a new id, for somebody already in the room, stores
      // nothing, and is told so below.
      const { count } = await tx.mortuaryStay.createMany({
        data: [
          {
            id: input.id,
            tenantId: actor.tenantId,
            caseId: input.caseId,
            location,
            nextDestination: input.nextDestination.trim(),
            admittedAt: new Date(input.happenedAt),
            admittedByUserId: actor.userId,
          },
        ],
        skipDuplicates: true,
      });
      if (count === 0) {
        const existing = await tx.mortuaryStay.findUnique({
          where: { id: input.id },
          select: { caseId: true, admittedByUserId: true },
        });
        if (!existing) throw new Refusal(FIELD_REFUSALS.alreadyIn);
        if (existing.caseId === input.caseId && existing.admittedByUserId === actor.userId) return "already";
        throw new Refusal(FIELD_REFUSALS.notStored);
      }
      if (kase.status === "OPEN") {
        await tx.case.update({ where: { id: input.caseId }, data: { status: "IN_PROGRESS" } });
      }
      await record(tx, actor, context, "CREATE", "MortuaryStay", input.id, {
        caseId: input.caseId,
        location,
        field: true,
      });
      return "stored";
    },
    async releaseFromField(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", input.stayId);
      const problem = fieldTapProblem(input);
      if (problem) throw new Refusal(problem);
      refuseTabletClock(input.happenedAt);
      const releasedAt = new Date(input.happenedAt);
      const sameRelease = (stay: { releaseTapId: string | null; releasedByUserId: string | null }) =>
        stay.releaseTapId === input.id && stay.releasedByUserId === actor.userId;
      const stay = await tx.mortuaryStay.findUnique({
        where: { id: input.stayId },
        select: { caseId: true, admittedAt: true, releasedAt: true, releaseTapId: true, releasedByUserId: true },
      });
      if (!stay) throw new Refusal(FIELD_REFUSALS.noStay);
      if (stay.releasedAt) {
        if (sameRelease(stay)) return "already";
        throw new Refusal(stay.releaseTapId === input.id ? FIELD_REFUSALS.notStored : FIELD_REFUSALS.alreadyLeft);
      }
      if (releasedAt.getTime() < stay.admittedAt.getTime()) throw new Refusal(FIELD_REFUSALS.leftBeforeAdmitted);
      // Only while still open. Two copies of one release sent at once:
      // the second waits on the first's row, finds it released, and
      // updates nothing; read again, it is this release, so "already".
      const { count } = await tx.mortuaryStay.updateMany({
        where: { id: input.stayId, releasedAt: null },
        data: { releasedAt, releasedByUserId: actor.userId, releaseTapId: input.id },
      });
      if (count === 0) {
        const now = await tx.mortuaryStay.findUnique({
          where: { id: input.stayId },
          select: { releaseTapId: true, releasedByUserId: true },
        });
        if (now && sameRelease(now)) return "already";
        throw new Refusal(FIELD_REFUSALS.alreadyLeft);
      }
      await record(tx, actor, context, "UPDATE", "MortuaryStay", input.stayId, {
        caseId: stay.caseId,
        released: true,
        field: true,
      });
      return "stored";
    },
  };
}
