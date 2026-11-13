import { parlourDayOf } from "@/lib/parlour-time";
import { trialEndsOnDay } from "@/lib/trial/ended";
import type { GuideFacts } from "@/lib/trial/guide";
import type { TrialScenarioName } from "@/lib/trial/scenarios";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import { FAMILY_CASES } from "../family-cases";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS } from "./shared";

export type TrialDal = {
  /**
   * The trial guide's records (src/lib/trial/guide.ts reads them): every
   * account holder with what Follow-up reads of them and the counts the
   * guide's steps ask about, the funeral cases by the names a step may
   * use, the parlour's hold and waiting-period days, the end date, and
   * whether the owner's four setup steps are done. Null in any parlour
   * that is not a trial. Anyone who works the book; a driver is refused
   * as from the book. One audit row, counts only.
   */
  guide(): Promise<GuideFacts | null>;
  /**
   * How many account holders the staff have added to each scenario, for
   * the enrolment form to mark a full one before anybody types a name. An
   * empty record in a parlour that is not a trial. Counts of the trial's
   * own tags, no person: no audit row, as the count enrolment makes is
   * not recorded either.
   */
  staffAdded(): Promise<Partial<Record<TrialScenarioName, number>>>;
};

/**
 * The newest calls the trial guide reads a holder's steps from. A step asks
 * whether a call reached them and whether last month came in after it; a
 * trial is a fortnight long, and twenty calls to one made-up person is more
 * than a demonstration makes.
 */
const GUIDE_CALLS = 20;

export function makeTrialDal(tx: TenantClient, actor: Actor, context: AccessContext): TrialDal {
  return {
    async staffAdded() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      // Row-level security keeps this to the actor's parlour, and only a
      // trial has tags, so anywhere else this is an empty record.
      const rows = await tx.trialAccountHolder.groupBy({
        by: ["scenario"],
        where: { origin: "STAFF" },
        _count: { _all: true },
      });
      return Object.fromEntries(rows.map((row) => [row.scenario, row._count._all]));
    },
    async guide() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      // createdAt is the trial's first day: the trial script writes the
      // tenant row and dates the seeded holders from the same day, so the
      // guide can say the 1st the trial has crossed (src/lib/trial/guide.ts).
      const tenant = await tx.tenant.findUnique({
        where: { id: actor.tenantId },
        select: { kind: true, trialEndsOn: true, createdAt: true },
      });
      // The showcase and a live parlour have no scenarios, and nothing is
      // read or recorded for a guide that is not there.
      if (tenant?.kind !== "TRIAL") return null;
      const settings = await tx.messageSettings.findUnique({
        where: { tenantId: actor.tenantId },
        select: { holdDaysAfterClaim: true },
      });
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
        select: { address: true, phone: true, waitingPeriodDays: true },
      });
      // A trial holds at most forty account holders (two seeded and two
      // added in each of ten scenarios, held by the database), so the whole
      // list is one small read.
      const holders = await tx.trialAccountHolder.findMany({
        orderBy: { addedAt: "asc" },
        select: {
          scenario: true,
          origin: true,
          member: {
            select: {
              id: true,
              fullName: true,
              membershipNo: true,
              monthlyPremiumCents: true,
              createdAt: true,
              coverStartedOn: true,
              planId: true,
              messagePhone: true,
              callConsent: true,
              messagesStoppedAt: true,
              // What the follow-up list reads, so the guide says what it says.
              premiumChanges: PREMIUM_STEPS,
              premiums: { select: { kind: true, amountCents: true, period: true, createdAt: true } },
              ...FAMILY_CASES,
              // The claims as the hold reads them, and as the member page's
              // Claims card shows them: the deadline, and who decided and
              // when, so a decision shows on the guide as well as the record.
              claims: {
                select: {
                  ...FAMILY_CASES.claims.select,
                  slaDueAt: true,
                  decidedAt: true,
                  decidedBy: { select: { name: true } },
                },
              },
              calls: { orderBy: { calledAt: "desc" }, take: GUIDE_CALLS, select: { calledAt: true, outcome: true } },
              _count: {
                select: {
                  dependants: { where: { removedAt: null } },
                  certificates: true,
                  accessCodes: true,
                },
              },
            },
          },
        },
      });
      // The funeral cases, by the names the guide's steps use for them, so
      // "the case for DEMO Mmakgabo Rakgoale" can open it. A trial has a
      // handful; the newest hundred is every one of them.
      const cases = await tx.case.findMany({
        orderBy: { openedAt: "desc" },
        take: 100,
        select: {
          id: true,
          reference: true,
          deceased: { select: { fullName: true } },
          informant: { select: { fullName: true } },
        },
      });
      const templates = await tx.messageTemplate.findMany({ select: { kind: true } });
      const activeStandIns = await tx.messageStandIn.count({ where: { removedAt: null } });
      // A colleague is a sign-in of the parlour's own that is not an
      // owner's and not the made-up office sign-in the examples are
      // credited to, which never signs in.
      const colleagues = await tx.user.count({ where: { exampleOnly: false, role: { not: "OWNER" } } });

      // One entry for the visit, counts only, as on the follow-up list:
      // the guide names every holder, and a name in the trail would put a
      // reading beside it there too.
      await record(tx, actor, context, "READ", "Member", null, {
        trialGuide: true,
        holders: holders.length,
        staffAdded: holders.filter((holder) => holder.origin === "STAFF").length,
        cases: cases.length,
      });

      return {
        startedOn: parlourDayOf(tenant.createdAt),
        endsOn: trialEndsOnDay(tenant.trialEndsOn),
        settings: {
          holdDaysAfterClaim: settings?.holdDaysAfterClaim ?? 30,
          waitingPeriodDays: branding?.waitingPeriodDays ?? null,
        },
        holders: holders.map(({ scenario, origin, member }) => {
          const { _count: counts, id, coverCases, arranging, claims, ...rest } = member;
          return {
            ...rest,
            memberId: id,
            scenario,
            origin,
            claims: claims.map(({ decidedBy, ...claim }) => ({ ...claim, decidedBy: decidedBy?.name ?? null })),
            coverCases,
            arranging: arranging.map((informant) => informant.case),
            dependants: counts.dependants,
            certificates: counts.certificates,
            accessCodes: counts.accessCodes,
          };
        }),
        cases: cases.map((kase) => ({
          id: kase.id,
          reference: kase.reference,
          deceased: kase.deceased?.fullName ?? null,
          informant: kase.informant?.fullName ?? null,
        })),
        setup: {
          approvedKinds: templates.map((template) => template.kind),
          activeStandIns,
          colleagues,
          letterhead: branding ? { address: branding.address, phone: branding.phone } : null,
        },
      };
    },
  };
}
