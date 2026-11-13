import { createHash } from "node:crypto";
import { Prisma, type PushSubscriptionEnd } from "@/generated/prisma/client";
import type { MemberPrincipal } from "@/lib/db/member";
import { endPermissions, lockPush, memberAppOpen, sweepPermissions } from "@/lib/db/push-permissions";
import { withTenant } from "@/lib/db/tenant-context";
import { notifyConsent } from "@/lib/member-words";
import { pushConfig } from "@/lib/push/config";
import { describeDbError, isGuardRefusal } from "@/lib/push/deliver";
import { normalisePushKeys, pushEndpointProblem, serviceHostOf } from "@/lib/push/endpoint";
import { recordForMember, recordRefusal } from "./member-audit";

/**
 * A member allowing, reading and turning off notifications on their own
 * phone.
 *
 * WHY THIS RUNS AS app_user AND NOT AS app_member
 *
 * The permission holds the push service's address for the phone, which is
 * a capability: with it and this system's key, anyone can wake the phone.
 * app_member holds nothing on that table, so a member's own pages could not
 * read an address even by mistake. What the member needs of it is read here
 * instead, as app_user inside their parlour, the way sign-in, enrolment and
 * the session check do (member-login.ts and member.ts); this is the fourth
 * place that acts for a member as app_user.
 *
 * Every query names principal.memberId and principal.deviceId explicitly,
 * because row-level security here keeps the parlour, not the member. Every
 * read and write is recorded as the member (member-audit.ts). Nothing here
 * returns, logs or records the address.
 */

export type NotificationOffer = {
  /** The member app is open in this parlour: a DEMO parlour in demonstration mode. */
  open: boolean;
  /** This system has a notification key. Without one, messages still appear in the app. */
  pushReady: boolean;
  /** The browser's applicationServerKey. Public by design. */
  publicKey: string | null;
  keyId: string | null;
  parlourName: string;
  demo: boolean;
};

export type NotificationPermission = {
  allowedAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
  endedReason: PushSubscriptionEnd | null;
  /** sha256 hex of the live address, so the page can tell whether the browser's subscription is the one on record. Never the address. */
  liveEndpointSha256: string | null;
  keyId: string;
};

type MemberContext = { purpose: string; route: string };

const DAY_MS = 86_400_000;
const PERMISSION_MS = 12 * 3_600_000;
/** Switching notifications on this many times in a day is a loop, not a person. */
const ALLOWS_PER_DAY = 10;

function sha256hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Whether this phone shows notifications, and whether it may be offered them. */
export async function memberNotifications(
  member: MemberPrincipal,
  context: MemberContext,
  now = new Date(),
  env: Record<string, string | undefined> = process.env,
): Promise<{ offer: NotificationOffer; permission: NotificationPermission | null }> {
  const config = pushConfig(env);
  return withTenant(member.tenantId, async (tx) => {
    // A permission past its time loses its address when the member looks,
    // not only when a notification is next attempted.
    await sweepPermissions(tx, now, { memberId: member.memberId });
    const open = await memberAppOpen(tx, member.tenantId);
    const tenant = await tx.tenant.findUnique({
      where: { id: member.tenantId },
      select: { name: true, kind: true },
    });
    const branding = await tx.tenantBranding.findUnique({
      where: { tenantId: member.tenantId },
      select: { legalName: true },
    });
    const row = await tx.memberPushSubscription.findFirst({
      where: { memberId: member.memberId, deviceId: member.deviceId },
      orderBy: { allowedAt: "desc" },
      select: {
        id: true,
        allowedAt: true,
        expiresAt: true,
        endedAt: true,
        endedReason: true,
        endpoint: true,
        vapidKeyId: true,
      },
    });
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "READ",
      entity: "MemberPushSubscription",
      entityId: row?.id ?? null,
      meta: { found: row !== null },
    });
    return {
      offer: {
        open,
        pushReady: config !== null,
        publicKey: config?.publicKeyB64 ?? null,
        keyId: config?.keyId ?? null,
        parlourName: branding?.legalName ?? tenant?.name ?? "",
        // Any parlour that is not live: the showcase and every trial.
        demo: tenant?.kind !== "LIVE",
      },
      permission: row
        ? {
            allowedAt: row.allowedAt,
            expiresAt: row.expiresAt,
            endedAt: row.endedAt,
            endedReason: row.endedReason,
            liveEndpointSha256: row.endedAt === null && row.endpoint ? sha256hex(row.endpoint) : null,
            keyId: row.vapidKeyId,
          }
        : null,
    };
  });
}

export type AllowOutcome = "ok" | "NOT_OFFERED" | "REFUSED_ADDRESS" | "TOO_MANY" | "SIGN_IN_AGAIN" | "TRY_AGAIN";

const SIGNED_IN_NOW = "Notifications are allowed from a phone that is signed in now, and from no other.";
const CLOSED = "The member app is closed for this parlour. No phone is woken from it.";

/**
 * Records the member's permission for this phone to be woken, from the
 * subscription their browser made. The words they agreed to are stored as
 * they read them. The database cuts it to twelve hours and to the phone's
 * own end, and refuses it from a session that is not live.
 */
export async function allowNotifications(
  member: MemberPrincipal,
  subscription: unknown,
  context: MemberContext,
  now = new Date(),
  env: Record<string, string | undefined> = process.env,
): Promise<AllowOutcome> {
  const config = pushConfig(env);
  if (!config) return "NOT_OFFERED";

  const given = (subscription ?? {}) as { endpoint?: unknown; keys?: unknown };
  const endpoint = given.endpoint;
  const keys = normalisePushKeys(given.keys);
  if (typeof endpoint !== "string" || pushEndpointProblem(endpoint) !== null || !keys) {
    let serviceHost: string | null = null;
    try {
      serviceHost = typeof endpoint === "string" ? serviceHostOf(endpoint).slice(0, 100) : null;
    } catch {
      serviceHost = null;
    }
    await recordRefusal(member.tenantId, member.memberId, context, {
      action: "CREATE",
      entity: "MemberPushSubscription",
      entityId: null,
      meta: { refused: "address", serviceHost },
    });
    return "REFUSED_ADDRESS";
  }

  try {
    return await withTenant(member.tenantId, async (tx): Promise<AllowOutcome> => {
      await lockPush(tx, member.tenantId);
      if (!(await memberAppOpen(tx, member.tenantId))) return "NOT_OFFERED";
      const session = await tx.memberSession.findFirst({
        where: {
          id: member.sessionId,
          memberId: member.memberId,
          deviceId: member.deviceId,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        select: { id: true },
      });
      if (!session) return "SIGN_IN_AGAIN";
      const recent = await tx.memberPushSubscription.count({
        where: { deviceId: member.deviceId, allowedAt: { gte: new Date(now.getTime() - DAY_MS) } },
      });
      if (recent >= ALLOWS_PER_DAY) return "TOO_MANY";

      await sweepPermissions(tx, now, { memberId: member.memberId });
      // One live permission per phone: allowing again replaces it. And the
      // browser's address now belongs to this phone row, so another member
      // of the parlour who signed in on the same browser loses theirs.
      const replaced =
        (await endPermissions(tx, { deviceId: member.deviceId }, "REPLACED", {}, now)) +
        (await endPermissions(tx, { endpoint }, "REPLACED", {}, now));
      const tenant = await tx.tenant.findUnique({ where: { id: member.tenantId }, select: { name: true } });
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true },
      });
      const serviceHost = serviceHostOf(endpoint);
      const row = await tx.memberPushSubscription.create({
        data: {
          tenantId: member.tenantId,
          memberId: member.memberId,
          deviceId: member.deviceId,
          allowedInSessionId: member.sessionId,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          serviceHost,
          vapidKeyId: config.keyId,
          consentText: notifyConsent(branding?.legalName ?? tenant?.name ?? ""),
          expiresAt: new Date(now.getTime() + PERMISSION_MS),
        },
        select: { id: true },
      });
      await recordForMember(tx, member.tenantId, member.memberId, context, {
        action: "CREATE",
        entity: "MemberPushSubscription",
        entityId: row.id,
        meta: { serviceHost, replaced },
      });
      return "ok";
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return "TRY_AGAIN";
    const message = error instanceof Error ? error.message : "";
    if (isGuardRefusal(error)) {
      if (message.includes(SIGNED_IN_NOW)) return "SIGN_IN_AGAIN";
      if (message.includes(CLOSED)) return "NOT_OFFERED";
      return "TRY_AGAIN";
    }
    console.error("Notifications were not allowed", { stage: "allow", ...describeDbError(error) });
    return "TRY_AGAIN";
  }
}

/**
 * The member turns notifications off on this phone. Recorded as ended by
 * their session, so the office reads that the member did it.
 */
export async function turnOffNotifications(
  member: MemberPrincipal,
  context: MemberContext,
  now = new Date(),
): Promise<"ok" | "NONE"> {
  return withTenant(member.tenantId, async (tx) => {
    await lockPush(tx, member.tenantId);
    const ended = await endPermissions(
      tx,
      { memberId: member.memberId, deviceId: member.deviceId },
      "MEMBER_WITHDREW",
      { sessionId: member.sessionId },
      now,
    );
    if (ended === 0) return "NONE";
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "UPDATE",
      entity: "MemberPushSubscription",
      entityId: null,
      meta: { ended },
    });
    return "ok";
  });
}
