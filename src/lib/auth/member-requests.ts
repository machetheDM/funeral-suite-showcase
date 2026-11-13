import { Prisma } from "@/generated/prisma/client";
import type { MemberPrincipal } from "@/lib/db/member";
import { memberAppOpen } from "@/lib/db/push-permissions";
import { withTenant } from "@/lib/db/tenant-context";
import { REQUESTS_PER_DAY, type RequestInput } from "@/lib/member-requests";
import { isTrialPhone, markTrialName } from "@/lib/trial/marks";
import { recordForMember, recordRefusal } from "./member-audit";

/**
 * A member asking the office for something, from their own phone.
 *
 * WHY THIS RUNS AS app_user AND NOT AS app_member
 *
 * The database takes a request only from a phone signed in now, in a parlour
 * whose member app is open (migration 20261022090000). Those rules read the
 * parlour, its message settings and the member's sessions, which app_member
 * holds nothing on and should not. So the request is written for the member
 * as app_user, inside their parlour, the way notifications are
 * (member-push.ts); this is the fifth place that acts for a member as
 * app_user. A member's pages read their own requests back as app_member
 * (member-dal.ts), where the database holds them to one member.
 *
 * Every query names principal.memberId explicitly, because row-level
 * security here keeps the parlour, not the member. The write is recorded as
 * the member. What was asked (a number, a name) is personal information and
 * never goes into the audit trail: the kind does.
 */

export type AskOutcome =
  | "ok"
  | "CLOSED"
  | "SIGN_IN_AGAIN"
  | "ALREADY_WAITING"
  | "TOO_MANY"
  | "NOT_ON_COVER"
  | "TRIAL_NUMBER"
  | "TRY_AGAIN";

type MemberContext = { purpose: string; route: string };

const DAY_MS = 86_400_000;

// The guard's sentences (migration 20261022090000), matched to say the
// same in the member's words when the database is the one that refused.
const GUARD_CLOSED = "The member app is closed for this parlour. Nothing is asked from it.";
const GUARD_SIGNED_IN = "A request is asked from a phone that is signed in now, and from no other.";
const GUARD_TOO_MANY = "Five requests a day is the most a phone may send.";
const GUARD_NOT_ON_COVER = "Only somebody on the cover now can be asked to come off it.";
const GUARD_TRIAL_PHONE = "In a trial parlour a phone number is a made-up one";

/** Which of the guard's refusals this is, or null for anything else. */
function guardOutcome(message: string): AskOutcome | null {
  if (message.includes(GUARD_CLOSED)) return "CLOSED";
  if (message.includes(GUARD_SIGNED_IN)) return "SIGN_IN_AGAIN";
  if (message.includes(GUARD_TOO_MANY)) return "TOO_MANY";
  if (message.includes(GUARD_NOT_ON_COVER)) return "NOT_ON_COVER";
  if (message.includes(GUARD_TRIAL_PHONE)) return "TRIAL_NUMBER";
  return null;
}

/**
 * Records one request, asked first in the application so the member reads
 * a sentence, then by the database at the moment of writing, which is the
 * rule. Nothing on the book changes: the office does what was asked, by
 * hand, on the member's page.
 */
export async function askOffice(
  member: MemberPrincipal,
  input: RequestInput,
  context: MemberContext,
  now = new Date(),
): Promise<AskOutcome> {
  try {
    return await withTenant(member.tenantId, async (tx): Promise<AskOutcome> => {
      if (!(await memberAppOpen(tx, member.tenantId))) return "CLOSED";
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
      const waiting = await tx.memberRequest.findFirst({
        where: { memberId: member.memberId, kind: input.kind, status: "OPEN" },
        select: { id: true },
      });
      if (waiting) return "ALREADY_WAITING";
      const today = await tx.memberRequest.count({
        where: { memberId: member.memberId, askedAt: { gt: new Date(now.getTime() - DAY_MS) } },
      });
      if (today >= REQUESTS_PER_DAY) return "TOO_MANY";
      if (input.kind === "REMOVE_PERSON") {
        const person = await tx.dependant.findFirst({
          where: { id: input.dependantId, memberId: member.memberId, removedAt: null },
          select: { id: true },
        });
        if (!person) return "NOT_ON_COVER";
      }
      const tenant = await tx.tenant.findUnique({ where: { id: member.tenantId }, select: { kind: true } });
      const trial = tenant?.kind === "TRIAL";
      if (trial && input.kind === "NEW_NUMBER" && !isTrialPhone(input.phone)) return "TRIAL_NUMBER";

      const row = await tx.memberRequest.create({
        data: {
          tenantId: member.tenantId,
          memberId: member.memberId,
          kind: input.kind,
          phone: input.kind === "NEW_NUMBER" ? input.phone : null,
          // In a trial everybody is made up, and the name says so, as the
          // office's own forms write it (dal/shared.ts, personName).
          fullName: input.kind === "ADD_PERSON" ? (trial ? markTrialName(input.fullName) : input.fullName) : null,
          relation: input.kind === "ADD_PERSON" ? input.relation : null,
          dependantId: input.kind === "REMOVE_PERSON" ? input.dependantId : null,
          askedOnDeviceId: member.deviceId,
          askedInSessionId: member.sessionId,
        },
        select: { id: true },
      });
      await recordForMember(tx, member.tenantId, member.memberId, context, {
        action: "CREATE",
        entity: "MemberRequest",
        entityId: row.id,
        meta: { kind: input.kind },
      });
      return "ok";
    });
  } catch (error) {
    // Two taps at once: the second meets the one-open-of-a-kind index.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return "ALREADY_WAITING";
    const outcome = guardOutcome(error instanceof Error ? error.message : String(error));
    if (outcome) {
      await recordRefusal(member.tenantId, member.memberId, context, {
        action: "CREATE",
        entity: "MemberRequest",
        entityId: null,
        meta: { kind: input.kind, refused: outcome },
      });
      return outcome;
    }
    console.error("A member's request was not recorded", {
      stage: "ask",
      code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : null,
    });
    return "TRY_AGAIN";
  }
}
