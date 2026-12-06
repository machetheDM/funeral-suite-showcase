import { randomBytes } from "node:crypto";
import type {
  Certificate,
  Claim,
  ClaimPaperKind,
  ClaimStatus,
  Dependant,
  DependantRelation,
  Member,
  MemberStatement,
  PaymentMethod,
  Plan,
  PremiumEvent,
  PremiumKind,
  UserRole,
} from "@/generated/prisma/client";
import type { CertificateSnapshot, StatementSnapshot } from "@/lib/book-papers";
import {
  isPremiumPeriod,
  memberStanding,
  netPremiumCents,
  premiumOwedFor,
  previousPremiumPeriod,
} from "@/lib/book-position";
import { isClaimPaperKind } from "@/lib/claim-papers";
import { normalisePhone } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import { quotedCentsFromDocuments } from "@/lib/payment-position";
import { Refusal } from "@/lib/refusal";
import { areaOpen } from "@/lib/roles";
import { TrialEndedError, trialEndedLine, trialHasEnded } from "@/lib/trial/ended";
import {
  MAX_STAFF_PER_SCENARIO,
  SCENARIO_REQUIRED,
  SCENARIO_TRIAL_ONLY,
  TrialScenarioFullError,
  TrialScenarioRefusal,
  parseTrialScenario,
  type TrialScenarioName,
} from "@/lib/trial/scenarios";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import {
  LetterheadRequiredError,
  PREMIUM_STEPS,
  ROSTER_ID,
  UUID_SHAPE,
  assertTrialPhone,
  demonstrationMark,
  parlourKind,
  personName,
  writeReceiptMessage,
} from "./shared";

export type MembersDal = {
  /** Records the read whether or not the member exists. */
  byId(id: string): Promise<Member | null>;
  list(): Promise<Member[]>;
  /**
   * The whole book in one read: every member with the premium events
   * their standing comes from. One audit entry, whatever the size of the
   * book. The book screen used to open each member's file in turn, which
   * was a query and an audit row per member on every visit.
   */
  book(): Promise<BookLine[]>;
  /**
   * Enrols a member. With a plan and no premium given, they pay the plan's
   * listed premium; with neither, nothing (on the list, not on cover).
   *
   * In a trial parlour the member is made up: `trialScenario` is required,
   * DEMO is put in front of the name, the scenario takes at most two the
   * staff added, and nobody is added after the trial's end date. Anywhere
   * else a scenario is refused.
   */
  create(input: {
    membershipNo: string;
    fullName: string;
    monthlyPremiumCents?: number;
    planId?: string | null;
    trialScenario?: TrialScenarioName | null;
  }): Promise<Member>;
  /**
   * Puts a member on a plan the parlour still offers, or on none. What
   * they pay is not changed: their premium is their own, and changing it
   * would re-rate months already paid.
   */
  setPlan(memberId: string, planId: string | null): Promise<Member>;
  /**
   * Changes what the member pays, from this parlour month, in this
   * person's name. Owner or admin. The database writes the figure it
   * replaced and moves the member's premium (migration 20261023130000);
   * a month before this one still owes what it owed. The reason goes in
   * the audit trail, not on the row the member's phone reads.
   */
  changePremium(memberId: string, input: { amountCents: number; reason: string }): Promise<void>;
  /**
   * The member, the people still on their cover, and every premium event.
   * Standing is not on the row — the caller derives it.
   */
  file(id: string): Promise<BookFile | null>;
  /**
   * What the claim checks compare a claim with: everyone ever on the
   * cover, and each claimed funeral's deceased, quotation and other
   * claims. One audit row on the member and one on each case read.
   */
  claimEvidence(memberId: string): Promise<ClaimEvidence>;
  addDependant(
    memberId: string,
    input: { fullName: string; relation: DependantRelation },
  ): Promise<Dependant>;
  /**
   * Takes somebody off the cover by setting removedAt. The row stays, so
   * who was covered when a claim is later asked about is still known, and
   * a certificate already issued still says who it froze.
   */
  removeDependant(memberId: string, dependantId: string): Promise<Dependant>;
  /**
   * Corrects how somebody still on the cover is recorded: their name as
   * the member gives it, or how they are related. A certificate already
   * issued keeps what it froze. The audit says which fields changed and
   * not to what: the row is the record of the name, and the trail of who
   * corrected it.
   */
  correctDependant(
    memberId: string,
    dependantId: string,
    input: { fullName: string; relation: DependantRelation },
  ): Promise<Dependant>;
  /**
   * One premium movement for one month. A refund larger than that month's
   * net receipts is refused so the log cannot invent money never received.
   */
  recordPremium(memberId: string, input: RecordPremiumInput): Promise<PremiumEvent>;
  /** Freezes cover onto paper. The token is what the QR carries. */
  issueCertificate(memberId: string): Promise<Certificate>;
  /**
   * Opens a claim. Does not approve it. slaDueAt is the clock the parlour
   * set; this software does not invent a regulatory deadline.
   */
  openClaim(memberId: string, input: { slaDueAt: Date; caseId?: string }): Promise<Claim>;
  /**
   * A person approves or declines. Basis is required. A second decision
   * is refused so the first name on the claim cannot be overwritten.
   */
  decideClaim(
    claimId: string,
    input: { status: Exclude<ClaimStatus, "OPEN">; basis: string },
  ): Promise<Claim>;
  /**
   * Ticks a paper as in hand for an open claim, in this person's name, or
   * takes a tick off that was made by mistake. Once a person has decided
   * the claim its papers stay as they were.
   */
  receiveClaimPaper(claimId: string, kind: ClaimPaperKind): Promise<void>;
  withdrawClaimPaper(claimId: string, kind: ClaimPaperKind): Promise<void>;
  /**
   * Records what the payment provider paid out on an approved claim. The
   * money never passes through this software; this is the office's note
   * of where it went. Once per claim.
   */
  recordClaimPayout(claimId: string, input: ClaimPayoutInput): Promise<void>;
  /** Freezes one month of premium events. Later receipts do not rewrite it. */
  issueStatement(memberId: string, period: string): Promise<MemberStatement>;
  /**
   * The number a member gave for messages about their cover, which
   * channels they agreed to, and whether they agreed to be phoned on it.
   * A consent with no number is refused. Left out, callConsent is false:
   * a permission is never assumed. This does not undo a stop: only
   * `resumeMessages` does.
   */
  setMessageContact(
    memberId: string,
    input: { phone: string | null; smsConsent: boolean; whatsappConsent: boolean; callConsent?: boolean },
  ): Promise<Member>;
  /** The member said stop. Nothing is prepared for them after this. */
  stopMessages(memberId: string): Promise<Member>;
  /** The member asked for messages again. A person records that. */
  resumeMessages(memberId: string): Promise<Member>;
};

export type BookFile = Member & {
  dependants: Dependant[];
  premiums: PremiumEvent[];
  /** Changes to the premium, in the order recorded (book-position.ts, premiumOwedFor). */
  premiumChanges: {
    fromPeriod: string;
    previousCents: number;
    amountCents: number;
    recordedAt: Date;
    recordedBy: { name: string };
  }[];
  /**
   * Each claim with the funeral it is for and the person who decided it.
   * "A named person decides" is only worth storing if the name is shown.
   */
  claims: Array<
    Claim & {
      decidedBy: { name: string } | null;
      case: { id: string; reference: string; deceased: { fullName: string } | null } | null;
      /** The papers ticked as in hand, and by whom. */
      papers: { kind: ClaimPaperKind; receivedAt: Date; receivedBy: { name: string } }[];
      /** What the payment provider paid out, as the office recorded it. */
      payout: {
        amountCents: number;
        paidTo: string;
        paidOn: Date;
        providerReference: string;
        recordedAt: Date;
        recordedBy: { name: string };
      } | null;
    }
  >;
  certificates: Certificate[];
  statements: MemberStatement[];
  /** The plan they are on, retired or not. A retired one is theirs still. */
  plan: Plan | null;
};

/**
 * What the claim checks read beyond the member's file (src/lib/claim-checks.ts):
 * everyone ever listed on the cover, with the day each was added and taken
 * off, and for each claim that names a funeral, that funeral's deceased,
 * its latest quotation and any other claim on it. Read for a person to
 * compare. Nothing here decides anything.
 */
export type ClaimEvidence = {
  people: { fullName: string; relation: DependantRelation; createdAt: Date; removedAt: Date | null }[];
  /** Keyed by claim id. A claim that names no funeral has no entry. */
  funerals: Record<string, ClaimFuneralEvidence>;
};

export type ClaimFuneralEvidence = {
  deceased: { fullName: string; idNumber: string | null; dateOfDeath: Date | null } | null;
  quotedCents: number | null;
  alsoClaimedOn: { membershipNo: string; fullName: string; status: ClaimStatus }[];
};

/**
 * One line of the book: who they are, what they are due each month, and
 * the premium events their standing is worked out from. No dependants, no
 * claims, no paper — the member's own page reads those.
 */
export type BookLine = {
  id: string;
  membershipNo: string;
  fullName: string;
  monthlyPremiumCents: number;
  createdAt: Date;
  premiums: { kind: PremiumKind; amountCents: number; period: string }[];
  premiumChanges: { fromPeriod: string; previousCents: number }[];
};

export type RecordPremiumInput = {
  kind: PremiumKind;
  amountCents: number;
  /** "YYYY-MM", a parlour calendar month. */
  period: string;
  method: PaymentMethod;
  /**
   * Cash taken at the member's door by the person recording it. It stays
   * theirs to account for until somebody else in the office counts it in
   * (dal.fieldCash.countIn). Only cash received; a refund is the office's.
   */
  inField?: boolean;
};

/**
 * The database's own sentence (app_case_still_open, migration
 * 20261023110000), said first by the application so the form can show it.
 */
/** Said by the application and by the database (migration 20261024090000). */
export const CLAIM_PAPERS_DECIDED = "This claim has a decision. Its papers stay as they were when it was decided.";

/** What a family pays is the owner's or an admin's to change, not the desk's. */
const PREMIUM_CHANGE_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

/** A payout is money leaving the parlour's account: the owner's or an admin's to record. */
const CLAIM_PAYOUT_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

export type ClaimPayoutInput = {
  amountCents: number;
  paidTo: string;
  /** "YYYY-MM-DD", the parlour day the provider paid. */
  paidOn: string;
  providerReference: string;
};

/**
 * A second decision on a claim. Its own class so the member page, which may
 * have been opened before the first, can be drawn again with the decision
 * that stands beside the refusal, rather than still showing the claim Open.
 */
export class ClaimDecidedError extends Refusal {
  constructor() {
    super("This claim already has a decision. It is not overwritten.");
    this.name = "ClaimDecidedError";
  }
}

/**
 * A plan a member cannot be put on: not this parlour's, or no longer
 * offered. Its own class so the enrolment form shows the sentence under
 * the plan it is about. As a plain Error it landed under the member's
 * name, where a worker reads it as something wrong with the name.
 */
export class PlanNotOfferedError extends Refusal {
  constructor(message: string) {
    super(message);
    this.name = "PlanNotOfferedError";
  }
}

/**
 * A plan of this parlour that is still offered, or a sentence saying why
 * not. Asked before a member is put on one, so the office reads the same
 * sentence the database would refuse with (Member_plan_still_offered),
 * not a trigger's error. The database still asks: this is the courtesy,
 * that is the rule.
 *
 * An id that is not a uuid gets the same sentence as one this parlour does
 * not hold, and never reaches Prisma, whose own error names the column.
 */
async function offeredPlan(tx: TenantClient, planId: string): Promise<Plan> {
  const notOurs = "That plan is not one of this parlour's.";
  if (!ROSTER_ID.test(planId)) throw new PlanNotOfferedError(notOurs);
  const plan = await tx.plan.findUnique({ where: { id: planId } });
  if (!plan) throw new PlanNotOfferedError(notOurs);
  if (plan.retiredAt) throw new PlanNotOfferedError("A member is put only on a plan the parlour still offers.");
  return plan;
}

// The database's words for a third staff-added holder (TrialAccountHolder_guard).
// Met only when two people enrol into the last place at once: each counted
// one before either wrote, and the guard, which counts under a lock, lets
// only the first in.
const STAFF_CAP_RAISE = "A trial parlour adds at most two account holders to each scenario.";

export function makeMembersDal(tx: TenantClient, actor: Actor, context: AccessContext): MembersDal {
  return {
    async byId(id) {
      await assertRole(actor, context, BOOK_ROLES, "Member", id);
      const row = await tx.member.findUnique({ where: { id } });
      // Recorded even when nothing came back. "Who tried to open this
      // family's file" is as much a question as who succeeded, and a trail
      // that only records hits cannot answer it.
      await record(tx, actor, context, "READ", "Member", id, { found: row !== null });
      return row;
    },
    async list() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const rows = await tx.member.findMany({ orderBy: { fullName: "asc" } });
      // One entry with a count, not one per member. A list of four hundred
      // members must not produce four hundred rows nobody will ever read.
      await record(tx, actor, context, "READ", "Member", null, { count: rows.length });
      return rows;
    },
    async book() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const rows = await tx.member.findMany({
        orderBy: { fullName: "asc" },
        select: {
          id: true,
          membershipNo: true,
          fullName: true,
          monthlyPremiumCents: true,
          createdAt: true,
          premiumChanges: PREMIUM_STEPS,
          premiums: { select: { kind: true, amountCents: true, period: true } },
        },
      });
      // One entry for the visit. Four hundred entries a visit would bury
      // the one that matters: who opened a single family's file.
      await record(tx, actor, context, "READ", "Member", null, { count: rows.length, book: true });
      return rows;
    },
    async create(input) {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const typedName = input.fullName.trim();
      const membershipNo = input.membershipNo.trim();
      if (!typedName || !membershipNo) {
        throw new Refusal("Name and membership number are required, as recorded.");
      }
      const parlour = await parlourKind(tx, actor.tenantId);
      // Read as the database names them, so a value typed into an address
      // or a form is a scenario or nothing.
      const scenario = input.trialScenario ? parseTrialScenario(input.trialScenario) : null;
      if (parlour.kind === "TRIAL") {
        if (parlour.trialEndsOn && trialHasEnded(parlour.trialEndsOn, parlourDayOf(new Date()))) {
          throw new TrialEndedError(`${trialEndedLine(parlour.trialEndsOn)} It takes no new account holders.`);
        }
        if (!scenario) throw new TrialScenarioRefusal(SCENARIO_REQUIRED);
        // Counted here so the office reads a sentence about the scenario
        // before anything is written. The database counts again, under a
        // lock, and its count is the rule.
        const staffAdded = await tx.trialAccountHolder.count({ where: { scenario, origin: "STAFF" } });
        if (staffAdded >= MAX_STAFF_PER_SCENARIO) throw new TrialScenarioFullError();
      } else if (input.trialScenario) {
        throw new TrialScenarioRefusal(SCENARIO_TRIAL_ONLY);
      }
      const fullName = personName(parlour, typedName);
      const plan = input.planId ? await offeredPlan(tx, input.planId) : null;
      // The plan's listed premium only fills a premium nobody gave. One
      // typed at the desk is what was agreed with this member, and stays.
      const monthlyPremiumCents = input.monthlyPremiumCents ?? plan?.monthlyPremiumCents ?? 0;
      if (!Number.isInteger(monthlyPremiumCents) || monthlyPremiumCents < 0) {
        throw new Refusal("Monthly premium must be zero or a whole number of cents.");
      }
      const row = await tx.member.create({
        data: {
          tenantId: actor.tenantId,
          fullName,
          membershipNo,
          monthlyPremiumCents,
          planId: plan?.id ?? null,
        },
      });
      if (parlour.kind !== "TRIAL" || !scenario) {
        await record(tx, actor, context, "CREATE", "Member", row.id, plan ? { planId: plan.id } : undefined);
        return row;
      }
      // The tag goes in the member's own transaction: the database checks
      // at COMMIT that nobody in a trial is outside a scenario, and a
      // refused tag takes the member back out with it.
      let holder;
      try {
        holder = await tx.trialAccountHolder.create({
          data: {
            tenantId: actor.tenantId,
            memberId: row.id,
            scenario,
            origin: "STAFF",
            addedByUserId: actor.userId,
          },
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes(STAFF_CAP_RAISE)) throw new TrialScenarioFullError();
        throw error;
      }
      await record(tx, actor, context, "CREATE", "Member", row.id, {
        ...(plan ? { planId: plan.id } : {}),
        trialScenario: scenario,
      });
      await record(tx, actor, context, "CREATE", "TrialAccountHolder", holder.id, { scenario });
      return row;
    },
    async changePremium(memberId, input) {
      await assertRole(actor, context, PREMIUM_CHANGE_ROLES, "PremiumChange", memberId);
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        throw new Refusal("The new premium must be more than nothing. Taking somebody off cover is not a premium change.");
      }
      const reason = input.reason.trim();
      if (!reason) throw new Refusal("Say why the premium is changing. It goes on the record.");
      if (reason.length > 500) throw new Refusal("Keep the reason to 500 characters.");
      const member = await tx.member.findUnique({
        where: { id: memberId },
        select: { id: true, monthlyPremiumCents: true },
      });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      if (member.monthlyPremiumCents === input.amountCents) throw new Refusal("That is already their premium.");
      const fromPeriod = parlourDayOf(new Date()).slice(0, 7);
      const row = await tx.premiumChange.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          fromPeriod,
          amountCents: input.amountCents,
          recordedByUserId: actor.userId,
        },
        select: { id: true, previousCents: true },
      });
      await record(tx, actor, context, "CREATE", "PremiumChange", row.id, {
        memberId,
        fromPeriod,
        previousCents: row.previousCents,
        amountCents: input.amountCents,
        reason,
      });
    },
    async setPlan(memberId, planId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const existing = await tx.member.findUnique({
        where: { id: memberId },
        select: { id: true, planId: true },
      });
      if (!existing) throw new Refusal("That member is not on this parlour's book.");
      const toPlanId = planId || null;
      // Choosing the plan they are already on asks nothing of it, so a
      // member on a plan since retired can save the form unchanged.
      if (toPlanId === existing.planId) {
        return tx.member.findUniqueOrThrow({ where: { id: memberId } });
      }
      if (toPlanId) await offeredPlan(tx, toPlanId);
      const row = await tx.member.update({ where: { id: memberId }, data: { planId: toPlanId } });
      await record(tx, actor, context, "UPDATE", "Member", memberId, {
        fromPlanId: existing.planId,
        toPlanId,
      });
      return row;
    },
    async file(id) {
      await assertRole(actor, context, BOOK_ROLES, "Member", id);
      // A role that does not open Claims gets the member's file without
      // them: not fetched, so not on the page and not in the read.
      const claimsOpen = actor.role === "OWNER" || areaOpen(actor.areas, "claims");
      const row = await tx.member.findUnique({
        where: { id },
        include: {
          dependants: { where: { removedAt: null }, orderBy: { fullName: "asc" } },
          premiumChanges: {
            orderBy: { recordedAt: "asc" },
            select: {
              fromPeriod: true,
              previousCents: true,
              amountCents: true,
              recordedAt: true,
              recordedBy: { select: { name: true } },
            },
          },
          premiums: { orderBy: { createdAt: "desc" } },
          claims: {
            where: claimsOpen ? {} : { id: { in: [] } },
            orderBy: { openedAt: "desc" },
            include: {
              decidedBy: { select: { name: true } },
              case: {
                select: { id: true, reference: true, deceased: { select: { fullName: true } } },
              },
              papers: {
                orderBy: { receivedAt: "asc" },
                select: { kind: true, receivedAt: true, receivedBy: { select: { name: true } } },
              },
              payout: {
                select: {
                  amountCents: true,
                  paidTo: true,
                  paidOn: true,
                  providerReference: true,
                  recordedAt: true,
                  recordedBy: { select: { name: true } },
                },
              },
            },
          },
          certificates: { orderBy: { issuedAt: "desc" } },
          statements: { orderBy: { issuedAt: "desc" } },
          plan: true,
        },
      });
      await record(tx, actor, context, "READ", "Member", id, { found: row !== null, claims: claimsOpen });
      return row;
    },
    async claimEvidence(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      await assertRole(actor, context, BOOK_ROLES, "Claim", memberId);
      // Taken off as well as on: who was covered on the day of a death is
      // the question, and the row stays for exactly this (removeDependant).
      const people = await tx.dependant.findMany({
        where: { memberId },
        orderBy: { createdAt: "asc" },
        select: { fullName: true, relation: true, createdAt: true, removedAt: true },
      });
      const claims = await tx.claim.findMany({
        where: { memberId, caseId: { not: null } },
        select: {
          id: true,
          caseId: true,
          case: {
            select: {
              deceased: { select: { fullName: true, idNumber: true, dateOfDeath: true } },
              documents: { where: { kind: "QUOTE" }, select: { kind: true, issuedAt: true, snapshot: true } },
              claims: {
                select: { id: true, status: true, member: { select: { membershipNo: true, fullName: true } } },
              },
            },
          },
        },
      });
      await record(tx, actor, context, "READ", "Member", memberId, { claimEvidence: claims.length });
      const funerals: Record<string, ClaimFuneralEvidence> = {};
      for (const claim of claims) {
        if (!claim.case || !claim.caseId) continue;
        // The deceased's name and number are the case file's, so the read
        // is on the case too: "who looked at this family's file" finds it.
        await record(tx, actor, context, "READ", "Case", claim.caseId, { for: "claim checks", claimId: claim.id });
        funerals[claim.id] = {
          deceased: claim.case.deceased,
          quotedCents: quotedCentsFromDocuments(claim.case.documents),
          alsoClaimedOn: claim.case.claims
            .filter((other) => other.id !== claim.id)
            .map((other) => ({ membershipNo: other.member.membershipNo, fullName: other.member.fullName, status: other.status })),
        };
      }
      return { people, funerals };
    },
    async addDependant(memberId, input) {
      await assertRole(actor, context, BOOK_ROLES, "Dependant", memberId);
      const fullName = input.fullName.trim();
      if (!fullName) {
        throw new Refusal("The dependant's name is required, as recorded.");
      }
      const member = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!member) {
        throw new Refusal("That member is not on this parlour's book.");
      }
      const parlour = await parlourKind(tx, actor.tenantId);
      const row = await tx.dependant.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          fullName: personName(parlour, fullName),
          relation: input.relation,
        },
      });
      await record(tx, actor, context, "CREATE", "Dependant", row.id);
      return row;
    },
    async removeDependant(memberId, dependantId) {
      await assertRole(actor, context, BOOK_ROLES, "Dependant", dependantId);
      const person = UUID_SHAPE.test(dependantId)
        ? await tx.dependant.findFirst({ where: { id: dependantId, memberId }, select: { removedAt: true } })
        : null;
      if (!person) throw new Refusal("That person is not on this member's cover.");
      if (person.removedAt) throw new Refusal("That person has already come off this cover.");
      const row = await tx.dependant.update({ where: { id: dependantId }, data: { removedAt: new Date() } });
      await record(tx, actor, context, "UPDATE", "Dependant", row.id, { memberId, removed: true });
      return row;
    },
    async correctDependant(memberId, dependantId, input) {
      await assertRole(actor, context, BOOK_ROLES, "Dependant", dependantId);
      const typed = input.fullName.trim();
      if (!typed) throw new Refusal("The name is required, as recorded.");
      const person = UUID_SHAPE.test(dependantId)
        ? await tx.dependant.findFirst({ where: { id: dependantId, memberId } })
        : null;
      if (!person) throw new Refusal("That person is not on this member's cover.");
      if (person.removedAt) throw new Refusal("That person has come off this cover. Their record stays as it was.");
      const fullName = personName(await parlourKind(tx, actor.tenantId), typed);
      const changed = [
        ...(fullName !== person.fullName ? ["fullName"] : []),
        ...(input.relation !== person.relation ? ["relation"] : []),
      ];
      if (changed.length === 0) return person;
      const row = await tx.dependant.update({
        where: { id: dependantId },
        data: { fullName, relation: input.relation },
      });
      await record(tx, actor, context, "UPDATE", "Dependant", row.id, { memberId, corrected: changed.join(",") });
      return row;
    },
    async recordPremium(memberId, input) {
      await assertRole(actor, context, BOOK_ROLES, "PremiumEvent", memberId);
      if (!isPremiumPeriod(input.period)) {
        throw new Refusal("Choose the month this premium covers.");
      }
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        throw new Refusal("Premium amount must be a positive number of cents.");
      }
      if (input.inField && (input.kind !== "RECEIVED" || input.method !== "CASH")) {
        throw new Refusal("Money collected at a member's door is cash received. A refund is made at the office.");
      }
      const member = await tx.member.findUnique({
        where: { id: memberId },
        select: { id: true, fullName: true },
      });
      if (!member) {
        throw new Refusal("That member is not on this parlour's book.");
      }
      if (input.kind === "REFUNDED") {
        const existing = await tx.premiumEvent.findMany({
          where: { memberId, period: input.period },
          select: { kind: true, amountCents: true, period: true },
        });
        const net = netPremiumCents(existing, input.period);
        if (net - input.amountCents < 0) {
          throw new Refusal("A refund cannot exceed the premium recorded for that month.");
        }
      }
      const row = await tx.premiumEvent.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          kind: input.kind,
          amountCents: input.amountCents,
          period: input.period,
          method: input.method,
          recordedByUserId: actor.userId,
          collectedInField: input.inField === true,
        },
      });
      await record(tx, actor, context, "CREATE", "PremiumEvent", row.id, {
        period: input.period,
        kind: input.kind,
        ...(input.inField ? { inField: true } : {}),
      });
      if (input.kind === "RECEIVED") {
        await writeReceiptMessage(tx, actor, context, row, member.fullName);
      }
      return row;
    },
    async issueCertificate(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Certificate", memberId);
      const branding = await tx.tenantBranding.findUnique({ where: { tenantId: actor.tenantId } });
      if (!branding) throw new LetterheadRequiredError();
      const member = await tx.member.findUnique({
        where: { id: memberId },
        include: {
          dependants: { where: { removedAt: null }, orderBy: { fullName: "asc" } },
          plan: true,
        },
      });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      // The parlour's word and the plan are frozen with the rest: a
      // certificate says what was true the day it was handed over, and a
      // plan retired next year, or a new word on the letterhead, must not
      // change it. Both are optional in the shape, so a certificate issued
      // before either existed still prints.
      const snapshot: CertificateSnapshot = {
        version: 1 as const,
        legalName: branding.legalName,
        address: branding.address,
        phone: branding.phone,
        memberTerm: branding.memberTerm,
        memberName: member.fullName,
        membershipNo: member.membershipNo,
        monthlyPremiumCents: member.monthlyPremiumCents,
        dependants: member.dependants.map((person) => ({
          fullName: person.fullName,
          relation: person.relation,
        })),
        plan: member.plan
          ? {
              name: member.plan.name,
              tier: member.plan.tier,
              coverAmountCents: member.plan.coverAmountCents,
              benefits: member.plan.benefits,
            }
          : null,
        ...(await demonstrationMark(tx, actor.tenantId)),
      };
      const row = await tx.certificate.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          token: randomBytes(32).toString("base64url"),
          snapshot,
          issuedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "Certificate", row.id);
      return row;
    },
    async openClaim(memberId, input) {
      await assertRole(actor, context, BOOK_ROLES, "Claim", memberId);
      const member = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      if (Number.isNaN(input.slaDueAt.getTime())) {
        throw new Refusal("The claim needs a decision deadline.");
      }
      const linked = input.caseId
        ? await tx.case.findUnique({ where: { id: input.caseId }, select: { id: true, memberId: true } })
        : null;
      if (input.caseId && !linked) throw new Refusal("That case is not in this parlour.");
      const row = await tx.claim.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          caseId: input.caseId,
          slaDueAt: input.slaDueAt,
        },
      });
      await record(tx, actor, context, "CREATE", "Claim", row.id);
      // A claim against a funeral says whose family it is. Nobody linked the
      // case, so it is linked here, and the family is held from this moment
      // rather than from whenever somebody remembers to link it. A case
      // already linked to another member keeps that member: a case names
      // one member, and which one is a person's choice on the case file.
      if (linked && linked.memberId === null) {
        await tx.case.update({ where: { id: linked.id }, data: { memberId } });
        await record(tx, actor, context, "UPDATE", "Case", linked.id, { memberId, by: "claim" });
      }
      return row;
    },
    async decideClaim(claimId, input) {
      await assertRole(actor, context, BOOK_ROLES, "Claim", claimId);
      const basis = input.basis.trim();
      if (!basis) throw new Refusal("A decision needs the basis it was made on.");
      if (input.status !== "APPROVED" && input.status !== "DECLINED") {
        throw new Refusal("A person approves or declines. The software does not.");
      }
      const existing = await tx.claim.findUnique({ where: { id: claimId } });
      if (!existing) throw new Refusal("That claim is not on this parlour's book.");
      if (existing.status !== "OPEN") throw new ClaimDecidedError();
      const row = await tx.claim.update({
        where: { id: claimId },
        data: {
          status: input.status,
          basis,
          decidedAt: new Date(),
          decidedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "UPDATE", "Claim", row.id, { status: input.status });
      return row;
    },
    async receiveClaimPaper(claimId, kind) {
      await assertRole(actor, context, BOOK_ROLES, "ClaimPaper", claimId);
      if (!isClaimPaperKind(kind)) throw new Refusal("Choose a paper from the list.");
      const claim = await tx.claim.findUnique({
        where: { id: claimId },
        select: { id: true, status: true, papers: { where: { kind }, select: { id: true } } },
      });
      if (!claim) throw new Refusal("That claim is not on this parlour's book.");
      if (claim.status !== "OPEN") throw new Refusal(CLAIM_PAPERS_DECIDED);
      if (claim.papers.length > 0) return;
      const row = await tx.claimPaper.create({
        data: { tenantId: actor.tenantId, claimId, kind, receivedByUserId: actor.userId },
        select: { id: true },
      });
      await record(tx, actor, context, "CREATE", "ClaimPaper", row.id, { claimId, kind });
    },
    async withdrawClaimPaper(claimId, kind) {
      await assertRole(actor, context, BOOK_ROLES, "ClaimPaper", claimId);
      if (!isClaimPaperKind(kind)) throw new Refusal("Choose a paper from the list.");
      const claim = await tx.claim.findUnique({
        where: { id: claimId },
        select: { id: true, status: true, papers: { where: { kind }, select: { id: true } } },
      });
      if (!claim) throw new Refusal("That claim is not on this parlour's book.");
      if (claim.status !== "OPEN") throw new Refusal(CLAIM_PAPERS_DECIDED);
      const paper = claim.papers[0];
      if (!paper) return;
      await tx.claimPaper.delete({ where: { id: paper.id } });
      await record(tx, actor, context, "DELETE", "ClaimPaper", paper.id, { claimId, kind });
    },
    async recordClaimPayout(claimId, input) {
      await assertRole(actor, context, CLAIM_PAYOUT_ROLES, "ClaimPayout", claimId);
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        throw new Refusal("Enter the amount the provider paid out.");
      }
      const paidTo = input.paidTo.trim();
      if (!paidTo) throw new Refusal("Say who the provider paid, as the confirmation names them.");
      if (paidTo.length > 200) throw new Refusal("Keep the name to 200 characters.");
      const reference = input.providerReference.trim();
      if (!reference) throw new Refusal("Enter the provider's reference for the payment, from its confirmation.");
      if (reference.length > 100) throw new Refusal("Keep the reference to 100 characters.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn) || Number.isNaN(Date.parse(`${input.paidOn}T00:00:00Z`))) {
        throw new Refusal("Enter the day the provider paid.");
      }
      if (input.paidOn > parlourDayOf(new Date())) {
        throw new Refusal("A payout is recorded once the provider has paid, not before.");
      }
      const claim = await tx.claim.findUnique({
        where: { id: claimId },
        select: { id: true, status: true, payout: { select: { id: true } } },
      });
      if (!claim) throw new Refusal("That claim is not on this parlour's book.");
      if (claim.status !== "APPROVED") throw new Refusal("A payout is recorded only on a claim a person approved.");
      if (claim.payout) throw new Refusal("This claim's payout is already recorded. It is not overwritten.");
      const row = await tx.claimPayout.create({
        data: {
          tenantId: actor.tenantId,
          claimId,
          amountCents: input.amountCents,
          paidTo,
          paidOn: new Date(`${input.paidOn}T00:00:00Z`),
          providerReference: reference,
          recordedByUserId: actor.userId,
        },
        select: { id: true },
      });
      // Who was paid is on the row, which only the office reads; the audit
      // keeps the amount and the day, not the name.
      await record(tx, actor, context, "CREATE", "ClaimPayout", row.id, {
        claimId,
        amountCents: input.amountCents,
        paidOn: input.paidOn,
      });
    },
    async issueStatement(memberId, period) {
      await assertRole(actor, context, BOOK_ROLES, "MemberStatement", memberId);
      if (!isPremiumPeriod(period)) throw new Refusal("Choose the month this statement covers.");
      const branding = await tx.tenantBranding.findUnique({ where: { tenantId: actor.tenantId } });
      if (!branding) throw new LetterheadRequiredError();
      // The month before as well. Standing asks whether the previous
      // month was paid; with only this month's receipts loaded it saw the
      // previous month as empty, and froze "Lapsed" onto the paper of a
      // member who was only due (found 8 October 2026). The paper itself
      // lists this month's receipts and no others.
      const previous = previousPremiumPeriod(period);
      const member = await tx.member.findUnique({
        where: { id: memberId },
        include: { premiumChanges: PREMIUM_STEPS, premiums: { where: { period: { in: previous ? [period, previous] : [period] } } } },
      });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      const standing = memberStanding({
        monthlyPremiumCents: member.monthlyPremiumCents,
        events: member.premiums,
        currentPeriod: period,
        joinedPeriod: parlourDayOf(member.createdAt).slice(0, 7),
        premiumChanges: member.premiumChanges,
      });
      const snapshot: StatementSnapshot = {
        version: 1 as const,
        legalName: branding.legalName,
        address: branding.address,
        phone: branding.phone,
        memberTerm: branding.memberTerm,
        memberName: member.fullName,
        membershipNo: member.membershipNo,
        period,
        // What this month owed, which a later change does not rewrite.
        monthlyPremiumCents: premiumOwedFor(member.monthlyPremiumCents, member.premiumChanges, period),
        events: member.premiums
          .filter((event) => event.period === period)
          .map((event) => ({
            kind: event.kind,
            amountCents: event.amountCents,
            method: event.method,
          })),
        standing,
        ...(await demonstrationMark(tx, actor.tenantId)),
      };
      const row = await tx.memberStatement.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          period,
          snapshot,
          issuedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "MemberStatement", row.id, { period });
      return row;
    },
    async setMessageContact(memberId, input) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const typed = input.phone?.trim() ?? "";
      // First, so a number outside the block in a trial is answered with
      // the block, not with how to write a real one.
      assertTrialPhone(await parlourKind(tx, actor.tenantId), typed);
      const phone = typed ? normalisePhone(typed) : null;
      if (typed && !phone) {
        throw new Refusal("That is not a South African mobile number. Write it like 082 123 4567.");
      }
      const callConsent = input.callConsent === true;
      if ((input.smsConsent || input.whatsappConsent || callConsent) && !phone) {
        // Agreeing to be messaged, or phoned, on a number nobody wrote
        // down is not consent to anything. The database refuses it too.
        throw new Refusal("Record the number they gave before recording that they agreed.");
      }
      const existing = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!existing) throw new Refusal("That member is not on this parlour's book.");
      const row = await tx.member.update({
        where: { id: memberId },
        data: {
          messagePhone: phone,
          smsConsent: input.smsConsent,
          whatsappConsent: input.whatsappConsent,
          callConsent,
          messageConsentAt: new Date(),
          messageConsentByUserId: actor.userId,
        },
      });
      // The trail says consent changed and who recorded it. It does not
      // repeat the number: the audit log is read more widely than the book.
      await record(tx, actor, context, "UPDATE", "Member", memberId, {
        messageContact: true,
        sms: input.smsConsent,
        whatsapp: input.whatsappConsent,
        calls: callConsent,
        hasNumber: phone !== null,
      });
      return row;
    },
    async stopMessages(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const existing = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!existing) throw new Refusal("That member is not on this parlour's book.");
      const row = await tx.member.update({
        where: { id: memberId },
        data: { messagesStoppedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "Member", memberId, { messages: "stopped" });
      return row;
    },
    async resumeMessages(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const existing = await tx.member.findUnique({ where: { id: memberId }, select: { id: true } });
      if (!existing) throw new Refusal("That member is not on this parlour's book.");
      const row = await tx.member.update({
        where: { id: memberId },
        data: { messagesStoppedAt: null },
      });
      await record(tx, actor, context, "UPDATE", "Member", memberId, { messages: "resumed" });
      return row;
    },
  };
}
