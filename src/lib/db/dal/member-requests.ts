import {
  Prisma,
  type DependantRelation,
  type MemberRequest,
  type MemberRequestKind,
  type MemberRequestStatus,
} from "@/generated/prisma/client";
import { REQUESTS_SHOWN } from "@/lib/member-requests";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { UUID_SHAPE } from "./shared";

/**
 * What members asked for from their own phones (the member app,
 * milestone 4). Anyone who works the book; a driver is refused as from the
 * book. Nothing here changes the book: a person does what was asked on the
 * member's page, then closes the request in their own name.
 */
export type MemberRequestsDal = {
  /** Every request still waiting, oldest first, the oldest hundred. One audit row, counts only. */
  waiting(): Promise<MemberRequestLine[]>;
  /** One member's, newest first, the latest twenty. */
  forMember(memberId: string): Promise<MemberRequestLine[]>;
  /** Once, as DONE or CLOSED, in this person's name. The database stamps the time. */
  close(requestId: string, status: Exclude<MemberRequestStatus, "OPEN">): Promise<MemberRequest>;
};

/**
 * One thing a member asked for from their phone, as the office reads it.
 */
export type MemberRequestLine = {
  id: string;
  memberId: string;
  member: { fullName: string; membershipNo: string };
  kind: MemberRequestKind;
  phone: string | null;
  fullName: string | null;
  relation: DependantRelation | null;
  /** The person a removal names, and whether they are still on the cover. */
  dependant: { id: string; fullName: string; removedAt: Date | null } | null;
  askedAt: Date;
  status: MemberRequestStatus;
  handledAt: Date | null;
  handledBy: string | null;
};

const memberRequestSelect = {
  id: true,
  memberId: true,
  kind: true,
  phone: true,
  fullName: true,
  relation: true,
  askedAt: true,
  status: true,
  handledAt: true,
  member: { select: { fullName: true, membershipNo: true } },
  dependant: { select: { id: true, fullName: true, removedAt: true } },
  handledBy: { select: { name: true } },
} as const;

function memberRequestLine(
  row: Prisma.MemberRequestGetPayload<{ select: typeof memberRequestSelect }>,
): MemberRequestLine {
  const { handledBy, ...rest } = row;
  return { ...rest, handledBy: handledBy?.name ?? null };
}

export function makeMemberRequestsDal(tx: TenantClient, actor: Actor, context: AccessContext): MemberRequestsDal {
  return {
    async waiting() {
      await assertRole(actor, context, BOOK_ROLES, "MemberRequest");
      const rows = await tx.memberRequest.findMany({
        where: { status: "OPEN" },
        orderBy: [{ askedAt: "asc" }, { id: "asc" }],
        take: 100,
        select: memberRequestSelect,
      });
      // Counts only, as the follow-up list records: a name or a number in
      // a trail more people read than the book spreads a family's
      // business wider than it needs to go.
      await record(tx, actor, context, "READ", "MemberRequest", null, { count: rows.length, waiting: true });
      return rows.map(memberRequestLine);
    },
    async forMember(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const rows = await tx.memberRequest.findMany({
        where: { memberId },
        orderBy: [{ askedAt: "desc" }, { id: "asc" }],
        take: REQUESTS_SHOWN,
        select: memberRequestSelect,
      });
      // Against the member, so "who looked at this family's file" finds it.
      await record(tx, actor, context, "READ", "Member", memberId, { requests: rows.length });
      return rows.map(memberRequestLine);
    },
    async close(requestId, status) {
      await assertRole(actor, context, BOOK_ROLES, "MemberRequest", requestId);
      if (status !== "DONE" && status !== "CLOSED") throw new Refusal("Choose done, or closed without a change.");
      const current = UUID_SHAPE.test(requestId)
        ? await tx.memberRequest.findUnique({ where: { id: requestId }, select: { status: true } })
        : null;
      if (!current) throw new Refusal("That request is not one of this parlour's.");
      if (current.status !== "OPEN") throw new Refusal("That request was already handled.");
      // handledAt is the database's own clock (MemberRequest_guard); the
      // value here only satisfies the check that open and handled agree.
      const row = await tx.memberRequest.update({
        where: { id: requestId },
        data: { status, handledByUserId: actor.userId, handledAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "MemberRequest", row.id, { status, kind: row.kind });
      return row;
    },
  };
}
