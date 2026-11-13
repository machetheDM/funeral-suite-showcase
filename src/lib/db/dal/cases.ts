import {
  Prisma,
  type Case,
  type CaseLine,
  type CaseLineKind,
  type Claim,
  type CollectionEvent,
  type CollectionJob,
  type Deceased,
  type DependantRelation,
  type Document,
  type DocumentKind,
  type Informant,
  type MortuaryStay,
  type Payment,
  type PaymentKind,
  type PaymentMethod,
  type ServiceEvent,
  type StockItem,
  type TenantBranding,
  type UserRole,
} from "@/generated/prisma/client";
import { dateOfDeathProblem } from "@/lib/date-of-death";
import { defaultDocumentTitle, isDocumentKind, type DocumentKindName } from "@/lib/document-kinds";
import type { ReadinessCaseFile } from "@/lib/funeral-readiness";
import { nameWords, sameName } from "@/lib/name-match";
import { PAPERS_WITH_DATE_OF_DEATH, isPackPaper, type PackPaper, type PackSnapshot } from "@/lib/pack-snapshot";
import { parlourDayOf } from "@/lib/parlour-time";
import { isPaymentKind, isPaymentMethod, type PaymentKindName, type PaymentMethodName } from "@/lib/payment-kinds";
import { deriveCaseMoneyPosition, quotedCentsFromDocuments } from "@/lib/payment-position";
import type { QuotationLineSnapshot, QuotationSnapshot } from "@/lib/quotation-snapshot";
import { Refusal } from "@/lib/refusal";
import { idNumberProblem, normaliseIdNumber } from "@/lib/sa-id";
import type { Actor } from "../actor";
import { BOOK_ROLES, CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import {
  LetterheadRequiredError,
  ROSTER_ID,
  assertTrialPhone,
  demonstrationMark,
  parlourKind,
  parseCaseLineKind,
  personName,
  serviceAssignmentInclude,
} from "./shared";
import type { ScheduledService } from "./types";

export type CasesDal = {
  /**
   * `holdDays` is the parlour's own setting: how long after a funeral was
   * opened it still holds a member linked to it, so the file can say so.
   */
  byId(id: string): Promise<(CaseFile & { holdDays: number }) | null>;
  list(): Promise<Array<Case & { deceased: Deceased | null }>>;
  /**
   * Who on the book, and which other case files, may be about the person
   * this case is for: found by name or ID number, for a person to check.
   * Links nothing. One audit row on the case, naming how many were found.
   */
  bookLeads(caseId: string): Promise<CaseBookLeads>;
  /**
   * What the schedule needs to say, for each of these files, what is in
   * place before its funeral and what is still to do
   * (src/lib/funeral-readiness.ts). A closed file is left out, and so,
   * by row-level security, is another parlour's. One audit read on each
   * file returned.
   */
  readiness(caseIds: readonly string[]): Promise<CaseReadinessFile[]>;
  /**
   * Night-call intake: one case, one deceased, one informant, one
   * collection job, in a single transaction. WhatsApp and document AI are
   * not wired here — Phase 3.
   */
  openFromFirstCall(input: FirstCallInput): Promise<CaseFile>;
  /**
   * Schedules a service on an existing case. Optional staffId and vehicleId
   * name a roster person and a fleet vehicle. The second booking of the
   * same person or vehicle on one Johannesburg day is stored, not refused —
   * the day list has to show the clash.
   */
  scheduleService(caseId: string, input: ServiceEventInput): Promise<ServiceEvent>;
  /**
   * Changes a service in place, because the family moved it: a new time,
   * another church, another hearse. Refused on a closed case, as a new
   * service is. The audit row names what changed and when it was before.
   * Papers printed earlier keep what they said (pack-snapshot.ts); the
   * case file says which need printing again (funeral-readiness.ts).
   */
  changeService(serviceId: string, input: ServiceEventInput): Promise<ServiceEvent>;
  /**
   * Adds a line (coffin, tent, catering, …) to a case. When stockItemId is
   * set, an ISSUED movement takes it off quantityOnHand in the database,
   * which refuses the line if the count would go below nothing — without
   * that, two Saturday funerals can claim the same tent set.
   */
  addLine(caseId: string, input: CaseLineInput): Promise<CaseLine>;
  /**
   * Issues a pack document on a case. QUOTE freezes lines, totals, and
   * letterhead into snapshot so a later edit cannot rewrite the paper.
   */
  issueDocument(caseId: string, input: IssueDocumentInput): Promise<Document>;
  /**
   * Records one money event on a case. Does not store a balance and does
   * not move funds — the parlour already received or returned them.
   * A refund larger than net receipts is refused so the event log cannot
   * invent money that was never taken in.
   */
  recordPayment(caseId: string, input: RecordPaymentInput): Promise<Payment>;
  /**
   * Admits the body on this case into the cold room. Refuses a second open
   * stay — two open rows would show the same person twice. Does not create
   * Staff or Vehicle rows.
   */
  admitToMortuary(caseId: string, input: AdmitMortuaryInput): Promise<MortuaryStay>;
  /**
   * Sets releasedAt on the open stay. That is what takes them off the
   * register. Closing the case is a separate decision.
   */
  releaseFromMortuary(caseId: string, input?: ReleaseMortuaryInput): Promise<MortuaryStay>;
  /**
   * Changes where an occupied stay goes next. A blank destination would
   * leave the register unable to answer its own question.
   */
  setMortuaryDestination(caseId: string, nextDestination: string): Promise<MortuaryStay>;
  /**
   * Names the member whose cover this funeral is under, by membership
   * number. From then the family is held for a person: no reminder,
   * nothing placed in their app, no phone woken (app_message_hold_reason).
   * One member per case; linking again replaces the first.
   */
  /**
   * Adds or corrects what the death certificate says: the ID number,
   * the date of death and the place. The first call often has none of
   * them; the claim checks and the burial order need them. Held to the
   * same rules as the first call. The name is not changed here.
   */
  correctDeceased(
    caseId: string,
    input: { idNumber: string; idNumberNotSouthAfrican: boolean; dateOfDeath: Date | null; placeOfDeath: string },
  ): Promise<void>;
  linkMember(caseId: string, membershipNo: string): Promise<void>;
  /** Takes the member off the case. A claim naming the case still holds them. */
  unlinkMember(caseId: string): Promise<void>;
  /**
   * Closes the case in this person's name; the database stamps when. Owner
   * or admin. Refused while the deceased is still in the cold room. Money
   * still owed does not stop it: the person closing sees the figure, and
   * the audit records it. From then the case takes no new line, service,
   * collection or stay; a payment still can.
   */
  close(caseId: string): Promise<void>;
  /** Owner only, with a reason that goes into the audit trail. */
  reopen(caseId: string, reason: string): Promise<void>;
  /**
   * Says the case's informant is the member with this membership number.
   * A person types it; nothing is matched by the informant's name or
   * number. From then that member is held as if the funeral were on their
   * own cover (app_message_hold_reason), while the case is open and for
   * the hold days after it was opened. Linking again replaces the first.
   */
  linkInformant(caseId: string, membershipNo: string): Promise<void>;
  /** Takes the link off the informant, which releases a hold it made. */
  unlinkInformant(caseId: string): Promise<void>;
};

export type FirstCallInput = {
  /** Optional; generated when omitted so a night call is not blocked on numbering. */
  reference?: string;
  firstCallNotes?: string;
  deceased: {
    fullName: string;
    /** Checked as a South African ID number unless idNumberNotSouthAfrican (src/lib/sa-id.ts). */
    idNumber?: string;
    /** A person said this is a passport or another country's ID: kept as typed. */
    idNumberNotSouthAfrican?: boolean;
    dateOfDeath?: Date | null;
    placeOfDeath?: string;
  };
  informant: {
    fullName: string;
    phone: string;
    relationship?: string;
    /** May we contact them about this case. Required to be explicit. */
    contactConsent: boolean;
    /** Separate from contactConsent. Never implied by a phone number. */
    marketingConsent: boolean;
  };
  collection: {
    collectFrom: string;
    deliverTo: string;
    distanceKm?: number | null;
    notes?: string;
  };
};

export type ServiceEventInput = {
  startsAt: Date;
  venue: string;
  cemetery?: string;
  staffNotes?: string;
  vehicleNotes?: string;
  /** Roster id. Empty means the service does not name a person. */
  staffId?: string | null;
  /** Fleet id. Empty means the service does not name a vehicle. */
  vehicleId?: string | null;
  notes?: string;
};

export type CaseLineInput = {
  kind: CaseLineKind;
  description: string;
  quantity: number;
  unitPriceCents?: number | null;
  /** Optional stock touchpoint — decrements quantityOnHand when set. */
  stockItemId?: string | null;
  notes?: string;
};

export type IssueDocumentInput = {
  kind: DocumentKind;
  /** Optional; defaults from the kind so a night call is not blocked on titles. */
  title?: string;
  notes?: string;
};

export type RecordPaymentInput = {
  kind: PaymentKind;
  /** Positive cents. Direction is `kind`, never a negative amount. */
  amountCents: number;
  method: PaymentMethod;
  /** Reference on the parlour's own bank or till. We do not take the payment. */
  externalRef?: string;
  receivedAt?: Date;
  notes?: string;
};

/**
 * What the book and the other case files hold that may be about the person
 * a case file is for. Found by name or ID number for a person to check and
 * act on. It links nothing: the office still types the membership number,
 * and two people can share a name.
 */
export type CaseBookLeads = {
  /** A member, or somebody listed on a member's cover now, with the deceased's name. */
  onCover: {
    memberId: string;
    membershipNo: string;
    memberName: string;
    /** Null when the member is the person; else how the person is listed. */
    relation: DependantRelation | null;
    personName: string;
  }[];
  /** Other case files for what may be the same person. */
  sameDeceased: {
    caseId: string;
    reference: string;
    fullName: string;
    openedAt: Date;
    closed: boolean;
    why: "ID_NUMBER" | "NAME";
  }[];
};

export type AdmitMortuaryInput = {
  /** Shelf or room label. Not a capacity count — two bodies can share it. */
  location: string;
  /** Where they go after the cold room. The register exists to show this. */
  nextDestination: string;
  admittedAt?: Date;
  notes?: string;
};

export type ReleaseMortuaryInput = {
  releasedAt?: Date;
};

export type CaseFile = Case & {
  deceased: Deceased | null;
  /**
   * `member` is the member a person said the informant is, by membership
   * number, so a wrong link is visible on the file. While the case is open,
   * and for the hold days after it was opened, that member is held.
   */
  informant: (Informant & { member: { id: string; fullName: string; membershipNo: string } | null }) | null;
  /** Each with the taps from the field, oldest first, and who made them. */
  collectionJobs: Array<CollectionJob & { events: Array<CollectionEvent & { recordedBy: { name: string } }> }>;
  serviceEvents: ScheduledService[];
  caseLines: Array<CaseLine & { stockItem: StockItem | null }>;
  documents: Document[];
  payments: Payment[];
  mortuaryStays: MortuaryStay[];
  /**
   * The member whose cover this funeral is under, when a person linked one
   * or a claim named the case. While the case is open, and for the hold
   * days after it was opened, that family's messages are held.
   */
  member: { id: string; fullName: string; membershipNo: string } | null;
  /** Who closed the case, while it is closed and the closing was recorded. */
  closedBy: { name: string } | null;
  /**
   * Claims on a member's cover that name this funeral. The link between the
   * book and the case file is what a parlour that does both can see and
   * nobody else can (docs/ARCHITECTURE.md §4).
   */
  claims: Array<
    Claim & {
      member: { id: string; fullName: string; membershipNo: string };
      decidedBy: { name: string } | null;
    }
  >;
};

/** One file as the schedule reads it to say what is in place before the funeral. */
export type CaseReadinessFile = ReadinessCaseFile & { id: string; approvedTribute: string | null };

async function nextCaseReference(tx: TenantClient): Promise<string> {
  const count = await tx.case.count();
  return `C-${String(count + 1).padStart(4, "0")}`;
}

function parseDocumentKind(kind: DocumentKind | DocumentKindName | string): DocumentKind {
  if (!isDocumentKind(kind)) {
    throw new Refusal("Unknown document kind.");
  }
  return kind;
}

function parsePaymentKind(kind: PaymentKind | PaymentKindName | string): PaymentKind {
  if (!isPaymentKind(kind)) {
    throw new Refusal("Unknown payment kind.");
  }
  return kind;
}

function parsePaymentMethod(
  method: PaymentMethod | PaymentMethodName | string,
): PaymentMethod {
  if (!isPaymentMethod(method)) {
    throw new Refusal("Unknown payment method.");
  }
  return method;
}

function lineTotalCents(quantity: Prisma.Decimal, unitPriceCents: number | null): number | null {
  if (unitPriceCents == null) return null;
  // Quantity is Decimal; multiply in cents as a rounded integer so a quote
  // never stores a float that later disagrees with the printed total.
  return Math.round(Number(quantity) * unitPriceCents);
}

function buildQuotationSnapshot(input: {
  caseReference: string;
  deceasedName: string | null;
  informantName: string | null;
  branding: TenantBranding;
  lines: CaseLine[];
}): QuotationSnapshot {
  const lines: QuotationLineSnapshot[] = input.lines.map((line) => ({
    kind: line.kind,
    description: line.description,
    quantity: line.quantity.toString(),
    unitPriceCents: line.unitPriceCents,
    lineTotalCents: lineTotalCents(line.quantity, line.unitPriceCents),
  }));
  const priced = lines
    .map((line) => line.lineTotalCents)
    .filter((cents): cents is number => cents != null);
  return {
    version: 1,
    caseReference: input.caseReference,
    deceasedName: input.deceasedName,
    informantName: input.informantName,
    branding: {
      legalName: input.branding.legalName,
      address: input.branding.address,
      phone: input.branding.phone,
      email: input.branding.email,
      registrationNo: input.branding.registrationNo,
      tagline: input.branding.tagline,
    },
    lines,
    totalCents: priced.length === 0 ? null : priced.reduce((sum, cents) => sum + cents, 0),
  };
}

function buildPackSnapshot(input: {
  paper: PackPaper;
  caseReference: string;
  deceasedName: string | null;
  dateOfDeath: Date | null;
  informantName: string | null;
  informantPhone: string | null;
  firstCallNotes: string | null;
  branding: TenantBranding | null;
  collections: { collectFrom: string; deliverTo: string }[];
  services: { startsAt: Date; venue: string; cemetery: string | null }[];
  lines: CaseLine[];
  payments: { kind: PaymentKind; amountCents: number }[];
  tribute: string | null;
}): PackSnapshot {
  const lines: QuotationLineSnapshot[] = input.lines.map((line) => ({
    kind: line.kind,
    description: line.description,
    quantity: line.quantity.toString(),
    unitPriceCents: line.unitPriceCents,
    lineTotalCents: lineTotalCents(line.quantity, line.unitPriceCents),
  }));
  const priced = lines
    .map((line) => line.lineTotalCents)
    .filter((cents): cents is number => cents != null);
  const totalCents = priced.length === 0 ? null : priced.reduce((sum, cents) => sum + cents, 0);
  const netReceivedCents =
    input.paper === "INVOICE"
      ? deriveCaseMoneyPosition({
          payments: input.payments,
          quotedCents: totalCents,
        }).netReceivedCents
      : null;
  return {
    version: 1,
    paper: input.paper,
    caseReference: input.caseReference,
    deceasedName: input.deceasedName,
    ...(PAPERS_WITH_DATE_OF_DEATH.includes(input.paper)
      ? { dateOfDeath: input.dateOfDeath ? input.dateOfDeath.toISOString().slice(0, 10) : null }
      : {}),
    informantName: input.informantName,
    informantPhone: input.informantPhone,
    firstCallNotes: input.firstCallNotes,
    branding: input.branding
      ? {
          legalName: input.branding.legalName,
          address: input.branding.address,
          phone: input.branding.phone,
          email: input.branding.email,
          registrationNo: input.branding.registrationNo,
          tagline: input.branding.tagline,
        }
      : null,
    collections: input.collections.map((job) => ({
      collectFrom: job.collectFrom,
      deliverTo: job.deliverTo,
    })),
    services: input.services.map((service) => ({
      startsAt: service.startsAt.toISOString(),
      venue: service.venue,
      cemetery: service.cemetery,
    })),
    lines,
    totalCents,
    netReceivedCents,
    tribute: input.paper === "PROGRAMME" ? input.tribute : null,
  };
}

const caseFileInclude = {
  deceased: true,
  informant: { include: { member: { select: { id: true, fullName: true, membershipNo: true } } } },
  collectionJobs: {
    orderBy: { createdAt: "asc" as const },
    // The taps from the field, with both clocks: the office reads when the
    // driver says it happened and when it reached the office.
    include: {
      events: {
        orderBy: [{ happenedAt: "asc" as const }, { receivedAt: "asc" as const }],
        include: { recordedBy: { select: { name: true } } },
      },
    },
  },
  serviceEvents: {
    orderBy: { startsAt: "asc" as const },
    include: serviceAssignmentInclude,
  },
  caseLines: {
    orderBy: { createdAt: "asc" as const },
    include: { stockItem: true },
  },
  documents: { orderBy: { issuedAt: "desc" as const } },
  payments: { orderBy: [{ receivedAt: "asc" as const }, { createdAt: "asc" as const }] },
  mortuaryStays: { orderBy: [{ admittedAt: "asc" as const }, { createdAt: "asc" as const }] },
  member: { select: { id: true, fullName: true, membershipNo: true } },
  closedBy: { select: { name: true } },
  claims: {
    orderBy: { openedAt: "desc" as const },
    include: {
      member: { select: { id: true, fullName: true, membershipNo: true } },
      decidedBy: { select: { name: true } },
    },
  },
};

export const CASE_CLOSED_SENTENCE = "This case is closed. Reopen it before adding to it.";

const CASE_CLOSE_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

const CASE_REOPEN_ROLES: readonly UserRole[] = ["OWNER"];

function refuseClosedCase(kase: { status: string }): void {
  if (kase.status === "CLOSED") throw new Refusal(CASE_CLOSED_SENTENCE);
}

/**
 * Resolves an optional roster id under the current tenant. A missing row and
 * a non-uuid get the same sentence: another parlour's id is invisible under
 * RLS, and the error must not say which of those it was.
 */
/** A service's own fields, checked and trimmed as recorded. Shared by scheduling and changing one. */
function serviceFieldsChecked(input: ServiceEventInput) {
  const venue = input.venue.trim();
  if (!venue) {
    throw new Refusal("A service needs a venue, as recorded.");
  }
  if (!(input.startsAt instanceof Date) || Number.isNaN(input.startsAt.getTime())) {
    throw new Refusal("A service needs a start date and time.");
  }
  return {
    startsAt: input.startsAt,
    venue,
    cemetery: input.cemetery?.trim() || null,
    staffNotes: input.staffNotes?.trim() || null,
    vehicleNotes: input.vehicleNotes?.trim() || null,
    notes: input.notes?.trim() || null,
  };
}

/** The roster person and fleet vehicle a service names, each this parlour's or refused. */
async function serviceRoster(tx: TenantClient, input: ServiceEventInput): Promise<{ staffId: string | null; vehicleId: string | null }> {
  const staffId = await requireRosterRow(
    input.staffId,
    "That person is not on this parlour's roster.",
    (id) => tx.staff.findUnique({ where: { id }, select: { id: true } }),
  );
  const vehicleId = await requireRosterRow(
    input.vehicleId,
    "That vehicle is not in this parlour's fleet.",
    (id) => tx.vehicle.findUnique({ where: { id }, select: { id: true } }),
  );
  return { staffId, vehicleId };
}

async function requireRosterRow(
  id: string | null | undefined,
  missing: string,
  find: (id: string) => Promise<{ id: string } | null>,
): Promise<string | null> {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) return null;
  if (!ROSTER_ID.test(trimmed)) throw new Refusal(missing);
  const row = await find(trimmed);
  if (!row) throw new Refusal(missing);
  return row.id;
}

function requirePresent(value: string | undefined, emptyMessage: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw new Refusal(emptyMessage);
  return trimmed;
}

function requireInstant(
  value: Date | undefined,
  fallback: Date,
  invalidMessage: string,
): Date {
  const when = value ?? fallback;
  if (!(when instanceof Date) || Number.isNaN(when.getTime())) {
    throw new Refusal(invalidMessage);
  }
  return when;
}

export function makeCasesDal(tx: TenantClient, actor: Actor, context: AccessContext): CasesDal {
  return {
    async byId(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", id);
      const row = await tx.case.findUnique({
        where: { id },
        include: caseFileInclude,
      });
      // Whose family the file is tied to is part of what was read: "who
      // looked at this family's file" has to find a case read as well. The
      // informant's member is shown on the file by name, so it is part of
      // the read too, by id and never by name.
      await record(tx, actor, context, "READ", "Case", id, {
        found: row !== null,
        memberId: row?.memberId ?? null,
        informantMemberId: row?.informant?.memberId ?? null,
      });
      if (!row) return null;
      const settings = await tx.messageSettings.findUnique({
        where: { tenantId: actor.tenantId },
        select: { holdDaysAfterClaim: true },
      });
      // The database's default when a parlour has saved no settings.
      return { ...row, holdDays: settings?.holdDaysAfterClaim ?? 30 };
    },
    async list() {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case");
      const rows = await tx.case.findMany({
        orderBy: { openedAt: "desc" },
        include: { deceased: true },
      });
      await record(tx, actor, context, "READ", "Case", null, { count: rows.length });
      return rows;
    },
    async readiness(caseIds) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case");
      const ids = [...new Set(caseIds)];
      if (ids.length === 0) return [];
      const rows = await tx.case.findMany({
        where: { id: { in: ids }, status: { not: "CLOSED" } },
        orderBy: { openedAt: "asc" },
        select: {
          id: true,
          deceased: { select: { fullName: true, idNumber: true, dateOfDeath: true } },
          collectionJobs: { orderBy: { createdAt: "asc" }, select: { status: true, collectFrom: true } },
          mortuaryStays: { select: { releasedAt: true } },
          // Only the papers the readiness reads: an intake or an invoice
          // says nothing about whether Saturday is ready.
          documents: {
            where: { kind: { in: ["QUOTE", "BURIAL_ORDER", "PROGRAMME"] } },
            select: { kind: true, issuedAt: true, snapshot: true },
          },
          caseLines: { orderBy: { createdAt: "asc" }, select: { kind: true, description: true, quantity: true, unitPriceCents: true } },
          payments: { select: { kind: true, amountCents: true } },
          tributeDrafts: {
            where: { status: "APPROVED" },
            orderBy: { approvedAt: "desc" },
            take: 1,
            select: { body: true },
          },
        },
      });
      // Each file was read, so each has its row: "who looked at this
      // family's file" finds the schedule as well as the file itself.
      for (const row of rows) {
        await record(tx, actor, context, "READ", "Case", row.id, { for: "before the funeral" });
      }
      return rows.map(({ tributeDrafts, ...row }) => ({ ...row, approvedTribute: tributeDrafts[0]?.body ?? null }));
    },
    async bookLeads(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", caseId);
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const deceased = await tx.deceased.findUnique({
        where: { caseId },
        select: { fullName: true, idNumber: true },
      });
      if (!deceased) {
        await record(tx, actor, context, "READ", "Case", caseId, { bookLeads: 0 });
        return { onCover: [], sameDeceased: [] };
      }
      // Names are compared in code (name-match.ts), so the candidates are
      // read by the words they share with the deceased's name. A parlour's
      // book is a few thousand rows; the words keep the read small anyway.
      const words = nameWords(deceased.fullName).filter((word) => word.length >= 2);
      const anyWord = words.map((word) => ({ fullName: { contains: word, mode: "insensitive" as const } }));
      const members = anyWord.length
        ? await tx.member.findMany({
            where: { OR: anyWord },
            select: { id: true, membershipNo: true, fullName: true },
            take: 200,
          })
        : [];
      const listed = anyWord.length
        ? await tx.dependant.findMany({
            where: { removedAt: null, OR: anyWord },
            select: {
              fullName: true,
              relation: true,
              member: { select: { id: true, membershipNo: true, fullName: true } },
            },
            take: 200,
          })
        : [];
      const onCover: CaseBookLeads["onCover"] = [
        ...members
          .filter((member) => sameName(member.fullName, deceased.fullName))
          .map((member) => ({
            memberId: member.id,
            membershipNo: member.membershipNo,
            memberName: member.fullName,
            relation: null,
            personName: member.fullName,
          })),
        ...listed
          .filter((person) => sameName(person.fullName, deceased.fullName))
          .map((person) => ({
            memberId: person.member.id,
            membershipNo: person.member.membershipNo,
            memberName: person.member.fullName,
            relation: person.relation,
            personName: person.fullName,
          })),
      ].slice(0, 5);

      // Another file for the same person: the same ID number on any case,
      // or the same name on one opened within a month either side. Two
      // relatives phoning about one death is the common way it happens.
      const idNumber = normaliseIdNumber(deceased.idNumber);
      const self = await tx.case.findUnique({ where: { id: caseId }, select: { openedAt: true } });
      const opened = self?.openedAt ?? new Date();
      const month = 31 * 86_400_000;
      const others = await tx.case.findMany({
        where: {
          id: { not: caseId },
          OR: [
            ...(idNumber ? [{ deceased: { idNumber } }] : []),
            {
              openedAt: { gte: new Date(opened.getTime() - month), lte: new Date(opened.getTime() + month) },
              ...(anyWord.length ? { deceased: { OR: anyWord } } : {}),
            },
          ],
        },
        select: {
          id: true,
          reference: true,
          openedAt: true,
          status: true,
          deceased: { select: { fullName: true, idNumber: true } },
        },
        orderBy: { openedAt: "desc" },
        take: 50,
      });
      const sameDeceased: CaseBookLeads["sameDeceased"] = [];
      for (const other of others) {
        if (!other.deceased) continue;
        const sameId = idNumber !== "" && normaliseIdNumber(other.deceased.idNumber) === idNumber;
        const nearby = Math.abs(other.openedAt.getTime() - opened.getTime()) <= month;
        const why = sameId ? "ID_NUMBER" : nearby && sameName(other.deceased.fullName, deceased.fullName) ? "NAME" : null;
        if (!why) continue;
        sameDeceased.push({
          caseId: other.id,
          reference: other.reference,
          fullName: other.deceased.fullName,
          openedAt: other.openedAt,
          closed: other.status === "CLOSED",
          why,
        });
      }
      await record(tx, actor, context, "READ", "Case", caseId, {
        bookLeads: onCover.length,
        memberIds: onCover.map((lead) => lead.memberId).join(","),
        sameDeceased: sameDeceased.map((lead) => lead.caseId).join(","),
      });
      return { onCover, sameDeceased: sameDeceased.slice(0, 5) };
    },
    async openFromFirstCall(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case");

      const deceasedName = input.deceased.fullName.trim();
      const informantName = input.informant.fullName.trim();
      if (!deceasedName || !informantName) {
        throw new Refusal("Deceased and informant names are required, as recorded.");
      }
      if (!input.informant.phone.trim()) {
        throw new Refusal("Informant phone is required for the first call.");
      }
      if (!input.collection.collectFrom.trim() || !input.collection.deliverTo.trim()) {
        throw new Refusal("Collection needs a from and a to.");
      }
      // The number goes on the burial order the family takes to Home
      // Affairs, so a digit misheard on the phone is caught here and not
      // at the counter there.
      const idProblem = idNumberProblem(input.deceased.idNumber, {
        notSouthAfrican: input.deceased.idNumberNotSouthAfrican,
      });
      if (idProblem) throw new Refusal(idProblem);
      const deathProblem = dateOfDeathProblem(
        input.deceased.dateOfDeath?.toISOString().slice(0, 10),
        parlourDayOf(new Date()),
      );
      if (deathProblem) throw new Refusal(deathProblem);
      // An intake draft becomes a case through here too, so a trial's
      // intake is marked with everything else.
      const parlour = await parlourKind(tx, actor.tenantId);
      assertTrialPhone(parlour, input.informant.phone.trim());

      const reference =
        input.reference?.trim() || (await nextCaseReference(tx));

      const created = await tx.case.create({
        data: {
          tenantId: actor.tenantId,
          reference,
          status: "OPEN",
          firstCallNotes: input.firstCallNotes?.trim() || null,
          deceased: {
            create: {
              tenantId: actor.tenantId,
              fullName: personName(parlour, deceasedName),
              idNumber: normaliseIdNumber(input.deceased.idNumber) || null,
              dateOfDeath: input.deceased.dateOfDeath ?? null,
              placeOfDeath: input.deceased.placeOfDeath?.trim() || null,
            },
          },
          informant: {
            create: {
              tenantId: actor.tenantId,
              fullName: personName(parlour, informantName),
              phone: input.informant.phone.trim(),
              relationship: input.informant.relationship?.trim() || null,
              contactConsent: input.informant.contactConsent,
              // Marketing is never implied by a phone number or by case contact.
              marketingConsent: input.informant.marketingConsent,
            },
          },
          collectionJobs: {
            create: {
              tenantId: actor.tenantId,
              collectFrom: input.collection.collectFrom.trim(),
              deliverTo: input.collection.deliverTo.trim(),
              distanceKm:
                input.collection.distanceKm == null
                  ? null
                  : new Prisma.Decimal(input.collection.distanceKm),
              notes: input.collection.notes?.trim() || null,
              status: "PENDING",
            },
          },
        },
        include: caseFileInclude,
      });

      await record(tx, actor, context, "CREATE", "Case", created.id, {
        reference: created.reference,
      });
      return created;
    },
    async scheduleService(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "ServiceEvent", caseId);

      const fields = serviceFieldsChecked(input);
      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }
      refuseClosedCase(existing);
      const roster = await serviceRoster(tx, input);

      const row = await tx.serviceEvent.create({
        data: { tenantId: actor.tenantId, caseId, ...fields, ...roster },
      });

      // Opening a service moves the case off "first call only".
      if (existing.status === "OPEN") {
        await tx.case.update({
          where: { id: caseId },
          data: { status: "IN_PROGRESS" },
        });
      }

      await record(tx, actor, context, "CREATE", "ServiceEvent", row.id, {
        caseId,
        startsAt: row.startsAt.toISOString(),
      });
      return row;
    },
    async changeService(serviceId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "ServiceEvent", serviceId);

      const fields = serviceFieldsChecked(input);
      const existing = await tx.serviceEvent.findUnique({
        where: { id: serviceId },
        include: { case: { select: { status: true } } },
      });
      if (!existing) {
        throw new Refusal("That service is not on this parlour's schedule.");
      }
      // The database refuses a new row on a closed case; a change to an
      // old one is refused here, with the same sentence.
      refuseClosedCase(existing.case);
      const next = { ...fields, ...(await serviceRoster(tx, input)) };

      const changed = (Object.keys(next) as (keyof typeof next)[]).filter((key) =>
        key === "startsAt" ? existing.startsAt.getTime() !== next.startsAt.getTime() : existing[key] !== next[key],
      );
      if (changed.length === 0) return existing;

      const row = await tx.serviceEvent.update({ where: { id: serviceId }, data: next });
      // What changed, by field name, and the time it was: never the words
      // typed, which may name people.
      await record(tx, actor, context, "UPDATE", "ServiceEvent", row.id, {
        caseId: row.caseId,
        changed: changed.join(","),
        startsAt: row.startsAt.toISOString(),
        wasStartsAt: existing.startsAt.toISOString(),
      });
      return row;
    },
    async addLine(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "CaseLine", caseId);

      const kind = parseCaseLineKind(input.kind);
      const description = input.description.trim();
      if (!description) {
        throw new Refusal("A line needs a description, as recorded.");
      }
      if (!Number.isFinite(input.quantity) || input.quantity <= 0) {
        throw new Refusal("A line needs a quantity greater than zero.");
      }
      if (
        input.unitPriceCents != null &&
        (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0)
      ) {
        throw new Refusal("Unit price must be a whole number of cents, or empty.");
      }

      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }
      refuseClosedCase(existing);

      const quantity = new Prisma.Decimal(input.quantity);
      const stockItemId = input.stockItemId?.trim() || null;
      let stockBefore: Prisma.Decimal | null = null;
      let unitPriceCents = input.unitPriceCents ?? null;

      if (stockItemId) {
        const stock = await tx.stockItem.findUnique({ where: { id: stockItemId } });
        if (!stock) {
          throw new Refusal("Stock item not found in this parlour.");
        }
        if (unitPriceCents == null && stock.unitPriceCents != null) {
          unitPriceCents = stock.unitPriceCents;
        }
        // Without this check two Saturday funerals can both claim the last
        // tent set; quantity would go negative and clashes stay invisible.
        if (stock.quantityOnHand.lessThan(quantity)) {
          throw new Refusal(
            `Not enough ${stock.name} on hand (${stock.quantityOnHand.toString()} ${stock.unit}).`,
          );
        }
        stockBefore = stock.quantityOnHand;
        await record(tx, actor, context, "UPDATE", "StockItem", stockItemId, {
          caseId,
          deducted: quantity.toString(),
          before: stockBefore.toString(),
        });
      }

      const row = await tx.caseLine.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          kind,
          description,
          quantity,
          unitPriceCents,
          stockItemId,
          notes: input.notes?.trim() || null,
        },
      });

      // The ISSUED movement is what takes it off the count: the database
      // moves quantityOnHand with the row, with the item locked, and
      // refuses it if another line took the last one first (migration
      // 20261022110000). The check above only gives the sentence sooner.
      if (stockItemId) {
        await tx.stockMovement
          .create({
            data: {
              tenantId: actor.tenantId,
              stockItemId,
              kind: "ISSUED",
              quantity,
              caseLineId: row.id,
              recordedByUserId: actor.userId,
            },
          })
          .catch((error: unknown) => {
            // The losing side of a race reads the database's sentence,
            // which is the same one the check above would have given.
            const said = error instanceof Error ? /Not enough .+ on hand \([^)]*\)\./.exec(error.message) : null;
            throw said ? new Error(said[0]) : error;
          });
      }

      if (existing.status === "OPEN") {
        await tx.case.update({
          where: { id: caseId },
          data: { status: "IN_PROGRESS" },
        });
      }

      await record(tx, actor, context, "CREATE", "CaseLine", row.id, {
        caseId,
        kind,
        stockItemId,
      });
      return row;
    },
    async issueDocument(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Document", caseId);

      const kind = parseDocumentKind(input.kind);
      const title =
        input.title?.trim() || defaultDocumentTitle(kind);
      if (!title) {
        throw new Refusal("A document needs a title, as recorded.");
      }

      const existing = await tx.case.findUnique({
        where: { id: caseId },
        include: {
          deceased: true,
          informant: true,
          caseLines: { orderBy: { createdAt: "asc" } },
          collectionJobs: { orderBy: { createdAt: "asc" } },
          serviceEvents: { orderBy: { startsAt: "asc" } },
          payments: true,
        },
      });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }

      let snapshot: Prisma.InputJsonValue | undefined;

      if (kind === "QUOTE") {
        // A quotation without lines or letterhead is paper nobody can use
        // in a demo — and a live screen that rewrites when lines change.
        if (existing.caseLines.length === 0) {
          throw new Refusal("A quotation needs at least one case line.");
        }
        const branding = await tx.tenantBranding.findUnique({
          where: { tenantId: actor.tenantId },
        });
        if (!branding) {
          throw new LetterheadRequiredError();
        }
        snapshot = {
          ...buildQuotationSnapshot({
            caseReference: existing.reference,
            deceasedName: existing.deceased?.fullName ?? null,
            informantName: existing.informant?.fullName ?? null,
            branding,
            lines: existing.caseLines,
          }),
          ...(await demonstrationMark(tx, actor.tenantId)),
        };
      } else if (isPackPaper(kind)) {
        const branding = await tx.tenantBranding.findUnique({
          where: { tenantId: actor.tenantId },
        });
        const approved =
          kind === "PROGRAMME"
            ? await tx.tributeDraft.findFirst({
                where: { caseId, status: "APPROVED" },
                orderBy: { approvedAt: "desc" },
              })
            : null;
        const pack = buildPackSnapshot({
          paper: kind,
          caseReference: existing.reference,
          deceasedName: existing.deceased?.fullName ?? null,
          dateOfDeath: existing.deceased?.dateOfDeath ?? null,
          informantName: existing.informant?.fullName ?? null,
          informantPhone: existing.informant?.phone ?? null,
          firstCallNotes: existing.firstCallNotes,
          branding,
          collections: existing.collectionJobs,
          services: existing.serviceEvents,
          lines: existing.caseLines,
          payments: existing.payments,
          tribute: approved?.body ?? null,
        });
        // The rest of the pack is paper a family holds too: a contract or
        // an invoice from a trial must say what it is as plainly as the
        // quotation beside it.
        snapshot = { ...pack, ...(await demonstrationMark(tx, actor.tenantId)) };
      }

      const row = await tx.document.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          kind,
          title,
          issuedByUserId: actor.userId,
          // DbNull is SQL NULL. A plain null is not a valid JSON input in
          // this client, and a missing snapshot must stay empty so a
          // non-quote pack item is not stored as the JSON value null.
          snapshot: snapshot ?? Prisma.DbNull,
          notes: input.notes?.trim() || null,
        },
      });

      if (existing.status === "OPEN") {
        await tx.case.update({
          where: { id: caseId },
          data: { status: "IN_PROGRESS" },
        });
      }

      await record(tx, actor, context, "CREATE", "Document", row.id, {
        caseId,
        kind,
      });
      return row;
    },
    async recordPayment(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Payment", caseId);

      const kind = parsePaymentKind(input.kind);
      const method = parsePaymentMethod(input.method);
      // Zero or negative would be a balance tweak wearing an event's clothes.
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        throw new Refusal("A payment needs a positive whole number of cents.");
      }
      const receivedAt = input.receivedAt ?? new Date();
      if (!(receivedAt instanceof Date) || Number.isNaN(receivedAt.getTime())) {
        throw new Refusal("A payment needs the date it was received.");
      }

      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }

      if (kind === "REFUNDED") {
        const prior = await tx.payment.findMany({
          where: { caseId },
          select: { kind: true, amountCents: true },
        });
        const position = deriveCaseMoneyPosition({
          payments: prior,
          quotedCents: null,
        });
        // Cap is the sum of events, not a stored balance. A larger refund
        // would claim the parlour returned money it never recorded taking in.
        if (input.amountCents > position.netReceivedCents) {
          throw new Refusal(
            "A refund cannot exceed what this case has recorded as received.",
          );
        }
      }

      const row = await tx.payment.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          kind,
          amountCents: input.amountCents,
          method,
          externalRef: input.externalRef?.trim() || null,
          receivedAt,
          recordedByUserId: actor.userId,
          notes: input.notes?.trim() || null,
        },
      });

      // A payment means the file is no longer "first call only". Closing
      // the case when outstanding hits zero is a named decision, not a
      // side effect of the arithmetic — and we do not settle the funds.
      if (existing.status === "OPEN") {
        await tx.case.update({
          where: { id: caseId },
          data: { status: "IN_PROGRESS" },
        });
      }

      await record(tx, actor, context, "CREATE", "Payment", row.id, {
        caseId,
        kind,
        amountCents: input.amountCents,
        method,
      });
      return row;
    },
    async admitToMortuary(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", caseId);

      const location = requirePresent(
        input.location,
        "A cold-room stay needs a location.",
      );
      const nextDestination = requirePresent(
        input.nextDestination,
        "Say where they go next. The register cannot answer that if it is blank.",
      );
      const admittedAt = requireInstant(
        input.admittedAt,
        new Date(),
        "A stay needs the date they were admitted.",
      );

      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }
      refuseClosedCase(existing);

      const open = await tx.mortuaryStay.findFirst({
        where: { caseId, releasedAt: null },
      });
      // The partial unique index is the race backstop. This check is the
      // message staff see: the same person cannot occupy two shelves at once.
      if (open) {
        throw new Refusal("This person is already in the cold room.");
      }

      let row: MortuaryStay;
      try {
        row = await tx.mortuaryStay.create({
          data: {
            tenantId: actor.tenantId,
            caseId,
            location,
            nextDestination,
            admittedAt,
            admittedByUserId: actor.userId,
            notes: input.notes?.trim() || null,
          },
        });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          throw new Refusal("This person is already in the cold room.");
        }
        throw error;
      }

      if (existing.status === "OPEN") {
        await tx.case.update({
          where: { id: caseId },
          data: { status: "IN_PROGRESS" },
        });
      }

      await record(tx, actor, context, "CREATE", "MortuaryStay", row.id, {
        caseId,
        location,
      });
      return row;
    },
    async releaseFromMortuary(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", caseId);

      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }

      const open = await tx.mortuaryStay.findFirst({
        where: { caseId, releasedAt: null },
      });
      if (!open) {
        throw new Refusal("This person is not in the cold room.");
      }

      const releasedAt = requireInstant(
        input?.releasedAt,
        new Date(),
        "A release needs the date they left.",
      );
      // The column check is the database's copy of this rule. Without it,
      // a typed-over release time could put them leaving before they arrived.
      if (releasedAt.getTime() < open.admittedAt.getTime()) {
        throw new Refusal("A body cannot leave the cold room before it was admitted.");
      }

      const row = await tx.mortuaryStay.update({
        where: { id: open.id },
        data: { releasedAt, releasedByUserId: actor.userId },
      });

      await record(tx, actor, context, "UPDATE", "MortuaryStay", row.id, {
        caseId,
        released: true,
      });
      return row;
    },
    async setMortuaryDestination(caseId, nextDestination) {
      await assertRole(actor, context, CASE_FILE_ROLES, "MortuaryStay", caseId);

      const destination = requirePresent(
        nextDestination,
        "Say where they go next. The register cannot answer that if it is blank.",
      );

      const existing = await tx.case.findUnique({ where: { id: caseId } });
      if (!existing) {
        throw new Refusal("Case not found in this parlour.");
      }

      const open = await tx.mortuaryStay.findFirst({
        where: { caseId, releasedAt: null },
      });
      if (!open) {
        throw new Refusal("This person is not in the cold room.");
      }

      const row = await tx.mortuaryStay.update({
        where: { id: open.id },
        data: { nextDestination: destination },
      });

      await record(tx, actor, context, "UPDATE", "MortuaryStay", row.id, {
        caseId,
        nextDestination: destination,
      });
      return row;
    },
    async correctDeceased(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Deceased", caseId);
      const idProblem = idNumberProblem(input.idNumber, { notSouthAfrican: input.idNumberNotSouthAfrican });
      if (idProblem) throw new Refusal(idProblem);
      const deathProblem = dateOfDeathProblem(input.dateOfDeath?.toISOString().slice(0, 10), parlourDayOf(new Date()));
      if (deathProblem) throw new Refusal(deathProblem);
      const existing = await tx.deceased.findUnique({
        where: { caseId },
        select: { id: true, idNumber: true, dateOfDeath: true, placeOfDeath: true },
      });
      if (!existing) throw new Refusal("That case file has no deceased to correct.");
      const next = {
        idNumber: normaliseIdNumber(input.idNumber) || null,
        dateOfDeath: input.dateOfDeath,
        placeOfDeath: input.placeOfDeath.trim() || null,
      };
      await tx.deceased.update({ where: { id: existing.id }, data: next });
      // Which fields changed, not to what: the row is the record, and the
      // trail says who changed it and when.
      await record(tx, actor, context, "UPDATE", "Deceased", existing.id, {
        caseId,
        idNumber: (existing.idNumber ?? null) !== next.idNumber,
        dateOfDeath: (existing.dateOfDeath?.getTime() ?? null) !== (next.dateOfDeath?.getTime() ?? null),
        placeOfDeath: (existing.placeOfDeath ?? null) !== next.placeOfDeath,
      });
    },
    async linkMember(caseId, membershipNo) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", caseId);
      const number = membershipNo.trim();
      if (!number) throw new Refusal("Type the membership number.");
      // Row-level security hides another parlour's book, so a number from
      // the next parlour reads exactly like a number nobody has. The sentence
      // must not say which it was.
      const member = await tx.member.findFirst({ where: { membershipNo: number }, select: { id: true } });
      if (!member) throw new Refusal("No member on this parlour's book has that membership number.");
      const existing = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!existing) throw new Refusal("Case not found in this parlour.");
      await tx.case.update({ where: { id: caseId }, data: { memberId: member.id } });
      await record(tx, actor, context, "UPDATE", "Case", caseId, { memberId: member.id });
    },
    async unlinkMember(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", caseId);
      const existing = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!existing) throw new Refusal("Case not found in this parlour.");
      await tx.case.update({ where: { id: caseId }, data: { memberId: null } });
      await record(tx, actor, context, "UPDATE", "Case", caseId, { memberId: null });
    },
    async close(caseId) {
      await assertRole(actor, context, CASE_CLOSE_ROLES, "Case", caseId);
      const kase = await tx.case.findUnique({
        where: { id: caseId },
        select: {
          status: true,
          mortuaryStays: { where: { releasedAt: null }, select: { id: true } },
          payments: { select: { kind: true, amountCents: true } },
          documents: { select: { kind: true, issuedAt: true, snapshot: true } },
        },
      });
      if (!kase) throw new Refusal("Case not found in this parlour.");
      if (kase.status === "CLOSED") throw new Refusal("This case is already closed.");
      // The register would say nobody is in the cold room for a case
      // nobody is working on any more.
      if (kase.mortuaryStays.length > 0) {
        throw new Refusal("The deceased is still in the cold room. Record the release first.");
      }
      const money = deriveCaseMoneyPosition({
        payments: kase.payments,
        quotedCents: quotedCentsFromDocuments(kase.documents),
      });
      await tx.case.update({ where: { id: caseId }, data: { status: "CLOSED", closedByUserId: actor.userId } });
      await record(tx, actor, context, "UPDATE", "Case", caseId, {
        closed: true,
        outstandingCents: money.outstandingCents,
      });
    },
    async reopen(caseId, reason) {
      await assertRole(actor, context, CASE_REOPEN_ROLES, "Case", caseId);
      const why = reason.trim();
      if (!why) throw new Refusal("Say why the case is being reopened. It goes on the record.");
      if (why.length > 500) throw new Refusal("Keep the reason to 500 characters.");
      const kase = await tx.case.findUnique({ where: { id: caseId }, select: { status: true, closedAt: true } });
      if (!kase) throw new Refusal("Case not found in this parlour.");
      if (kase.status !== "CLOSED") throw new Refusal("This case is not closed.");
      await tx.case.update({ where: { id: caseId }, data: { status: "IN_PROGRESS" } });
      await record(tx, actor, context, "UPDATE", "Case", caseId, {
        reopened: true,
        reason: why,
        closedAt: kase.closedAt?.toISOString() ?? null,
      });
    },
    async linkInformant(caseId, membershipNo) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", caseId);
      const number = membershipNo.trim();
      if (!number) throw new Refusal("Type the membership number.");
      const informant = await tx.informant.findUnique({ where: { caseId }, select: { id: true } });
      if (!informant) throw new Refusal("This case has no informant on file.");
      // Row-level security hides another parlour's book, so its number
      // reads exactly like a number nobody has, and the sentence does not
      // say which. The key names the parlour with the member as well, so
      // a row written past this would be refused by the database.
      const member = await tx.member.findFirst({ where: { membershipNo: number }, select: { id: true } });
      if (!member) throw new Refusal("No member on this parlour's book has that membership number.");
      await tx.informant.update({ where: { id: informant.id }, data: { memberId: member.id } });
      // That a link was made, and nothing else. The trail is read more
      // widely than the case file, and "this informant is that member" is
      // a fact about two families: no name, number or membership number.
      await record(tx, actor, context, "UPDATE", "Informant", informant.id, { linked: true });
    },
    async unlinkInformant(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Case", caseId);
      const informant = await tx.informant.findUnique({ where: { caseId }, select: { id: true } });
      if (!informant) throw new Refusal("This case has no informant on file.");
      await tx.informant.update({ where: { id: informant.id }, data: { memberId: null } });
      await record(tx, actor, context, "UPDATE", "Informant", informant.id, { linked: false });
    },
  };
}
