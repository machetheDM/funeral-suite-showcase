import { randomInt } from "node:crypto";
import type { PushSubscriptionEnd } from "@/generated/prisma/client";
import { hashToken } from "@/lib/auth/token";
import { ACCESS_CODE_ALPHABET, ACCESS_CODE_LENGTH, ACCESS_CODE_TTL_MS } from "@/lib/member-access";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import { endPermissions, lockPush, sweepPermissions } from "../push-permissions";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/**
 * A member's cover on their own phone (docs/PLAN.md §4). The office gives
 * a one-time code at the desk; the member's phone does the rest. Nothing
 * here returns a code after the moment it is issued, or any hash.
 */
export type MemberAppDal = {
  /** Whether a code is waiting, and the phone that is set up, if any. */
  status(memberId: string): Promise<MemberAppStatus>;
  /**
   * A new code, returned once and stored only as its SHA-256. Withdraws
   * any code still waiting, so one person never has two in a drawer.
   */
  issueCode(memberId: string): Promise<{ code: string; expiresAt: Date }>;
  /** Ends every phone and session, and withdraws a waiting code. */
  endAccess(memberId: string): Promise<{ phones: number; codes: number }>;
  /**
   * Ends every live permission to wake this member's phones, in the
   * office's name. The phone stays set up and its inbox keeps working.
   */
  endNotifications(memberId: string): Promise<{ ended: number }>;
};

export type MemberAppStatus = {
  /** A code issued and not yet used, withdrawn or out of date. */
  waitingCode: { issuedAt: Date; expiresAt: Date; issuedBy: string } | null;
  /** The phone set up for this member's cover. A new code ends the one before. */
  phone: { enrolledAt: Date; expiresAt: Date; lastSignedInAt: Date | null } | null;
  /**
   * The live phone's latest permission to be woken, ended or not. Never the
   * address: the office has no use for it, and a page is read more widely
   * than the permissions table.
   */
  notifications: {
    allowedAt: Date;
    expiresAt: Date;
    endedAt: Date | null;
    endedReason: PushSubscriptionEnd | null;
    /** Who in the office ended it, when the office did. */
    endedBy: string | null;
  } | null;
};

export function makeMemberAppDal(tx: TenantClient, actor: Actor, context: AccessContext): MemberAppDal {
  return {
    async status(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const now = new Date();
      const code = await tx.memberAccessCode.findFirst({
        where: { memberId, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
        orderBy: { issuedAt: "desc" },
        select: { issuedAt: true, expiresAt: true, issuedBy: { select: { name: true } } },
      });
      const phone = await tx.memberDevice.findFirst({
        where: { memberId, revokedAt: null, expiresAt: { gt: now } },
        orderBy: { enrolledAt: "desc" },
        select: { id: true, enrolledAt: true, expiresAt: true },
      });
      const lastSession = phone
        ? await tx.memberSession.findFirst({
            where: { deviceId: phone.id },
            orderBy: { createdAt: "desc" },
            select: { createdAt: true },
          })
        : null;
      // A permission past its time reads as ended, and has lost its
      // address, by the time the office reads it.
      await sweepPermissions(tx, now, { memberId });
      const notifications = phone
        ? await tx.memberPushSubscription.findFirst({
            where: { deviceId: phone.id },
            orderBy: { allowedAt: "desc" },
            select: {
              allowedAt: true,
              expiresAt: true,
              endedAt: true,
              endedReason: true,
              endedBy: { select: { name: true } },
            },
          })
        : null;
      await record(tx, actor, context, "READ", "MemberDevice", null, {
        memberId,
        phone: phone !== null,
        waitingCode: code !== null,
        notifications: notifications ? (notifications.endedAt ? "ended" : "live") : "none",
      });
      return {
        waitingCode: code
          ? { issuedAt: code.issuedAt, expiresAt: code.expiresAt, issuedBy: code.issuedBy.name }
          : null,
        phone: phone
          ? {
              enrolledAt: phone.enrolledAt,
              expiresAt: phone.expiresAt,
              lastSignedInAt: lastSession?.createdAt ?? null,
            }
          : null,
        notifications: notifications
          ? {
              allowedAt: notifications.allowedAt,
              expiresAt: notifications.expiresAt,
              endedAt: notifications.endedAt,
              endedReason: notifications.endedReason,
              endedBy: notifications.endedBy?.name ?? null,
            }
          : null,
      };
    },
    async issueCode(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "MemberAccessCode", memberId);
      const member = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      const now = new Date();
      // The waiting one first: MemberAccessCode_one_open_per_member would
      // refuse the new one otherwise, and should.
      const withdrawn = await tx.memberAccessCode.updateMany({
        where: { memberId, usedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      let code = "";
      for (let i = 0; i < ACCESS_CODE_LENGTH; i += 1) {
        code += ACCESS_CODE_ALPHABET[randomInt(ACCESS_CODE_ALPHABET.length)];
      }
      const expiresAt = new Date(now.getTime() + ACCESS_CODE_TTL_MS);
      const row = await tx.memberAccessCode.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          codeHash: hashToken(code),
          issuedAt: now,
          issuedByUserId: actor.userId,
          expiresAt,
        },
      });
      // The trail says a code was issued, to whom and by whom. Never the
      // code: the trail is read more widely than a member's phone.
      await record(tx, actor, context, "CREATE", "MemberAccessCode", row.id, {
        memberId,
        withdrewEarlier: withdrawn.count,
      });
      return { code, expiresAt };
    },
    async endAccess(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "MemberDevice", memberId);
      const member = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      const now = new Date();
      const codes = await tx.memberAccessCode.updateMany({
        where: { memberId, usedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      // Notifications first, in the office's name. Ending the phones below
      // would end them anyway (MemberDevice_ends_its_notifications), but
      // as PHONE_ENDED, and the member's page would not say it was the
      // parlour that turned them off.
      await lockPush(tx, actor.tenantId);
      const notifications = await endPermissions(tx, { memberId }, "OFFICE_ENDED", { userId: actor.userId }, now);
      await tx.memberSession.updateMany({
        where: { memberId, revokedAt: null },
        data: { revokedAt: now },
      });
      const phones = await tx.memberDevice.updateMany({
        where: { memberId, revokedAt: null },
        data: { revokedAt: now },
      });
      await record(tx, actor, context, "UPDATE", "MemberDevice", null, {
        memberId,
        access: "ended",
        phones: phones.count,
        codes: codes.count,
        notifications,
      });
      return { phones: phones.count, codes: codes.count };
    },
    async endNotifications(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "MemberPushSubscription", memberId);
      // The lock a delivery takes before it counts and claims, so a phone
      // being woken right now is either woken before this or not at all.
      await lockPush(tx, actor.tenantId);
      const ended = await endPermissions(tx, { memberId }, "OFFICE_ENDED", { userId: actor.userId });
      await record(tx, actor, context, "UPDATE", "MemberPushSubscription", null, { memberId, ended });
      return { ended };
    },
  };
}
