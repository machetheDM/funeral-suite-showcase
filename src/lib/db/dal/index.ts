import { databaseRefusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { withTenant, type TenantClient } from "../tenant-context";
import { makeAccessDal, type AccessDal } from "./access";
import { makeAccountDal, type AccountDal } from "./account";
import { makeAnniversariesDal, type AnniversariesDal } from "./anniversaries";
import { makeAnswersDal, type AnswersDal } from "./answers";
import { roleAreasOf, type AccessContext } from "./audit";
import { makeAuditTrailDal, type AuditTrailDal } from "./audit-trail";
import { makeCasesDal, type CasesDal } from "./cases";
import { makeCollectionJobsDal, type CollectionJobsDal } from "./collection-jobs";
import { makeDocumentsDal, type DocumentsDal } from "./documents";
import { makeFieldCashDal, type FieldCashDal } from "./field-cash";
import { makeFollowUpDal, type FollowUpDal } from "./follow-up";
import { makeInsightsDal, type InsightsDal } from "./insights";
import { makeMonthEndDal, type MonthEndDal } from "./month-end";
import { makeIntakeDraftsDal, type IntakeDraftsDal } from "./intake-drafts";
import { makeMemberAppDal, type MemberAppDal } from "./member-app";
import { makeMemberRequestsDal, type MemberRequestsDal } from "./member-requests";
import { makeMembersDal, type MembersDal } from "./members";
import { makeMessagesDal, type MessagesDal } from "./messages";
import { makeMortuaryDal, type MortuaryDal } from "./mortuary";
import { makeOverviewDal, type OverviewDal } from "./overview";
import { makePaymentsDal, type PaymentsDal } from "./payments";
import { makePlacesDal, type PlacesDal } from "./places";
import { makePlansDal, type PlansDal } from "./plans";
import { makeReviewsDal, type ReviewsDal } from "./reviews";
import { makeRolesDal, type RolesDal } from "./roles";
import { makeServiceEventsDal, type ServiceEventsDal } from "./service-events";
import { makeLogoDal, type LogoDal } from "./logo";
import { makePaymentSettingsDal, type PaymentSettingsDal } from "./payment-settings";
import { makeSitePageDal, type SitePageDal } from "./site-page";
import { makeHelpPagesDal, type HelpPagesDal } from "./help-pages";
import { makeStaffDal, type StaffDal } from "./staff";
import { makeStatementsDal, type StatementsDal } from "./statements";
import { makeBookImportDal, type BookImportDal } from "./book-import";
import { makeStockItemsDal, type StockItemsDal } from "./stock-items";
import { makeTenantBrandingDal, type TenantBrandingDal } from "./tenant-branding";
import { makeTrialDal, type TrialDal } from "./trial";
import { makeTributesDal, type TributesDal } from "./tributes";
import { makeVehiclesDal, type VehiclesDal } from "./vehicles";
import { makeWhatsAppDal, type WhatsAppDal } from "./whatsapp";

/**
 * The data access layer: one chokepoint for everything tenant-scoped.
 *
 * ---------------------------------------------------------------------------
 * HOW THIS FOLDER IS LAID OUT
 * ---------------------------------------------------------------------------
 *
 * `withActor` below is the only way in. It opens one transaction with the
 * tenant set, reads what the person's role opens, and hands `fn` a `Dal`:
 * one accessor per area of the business (`dal.members`, `dal.cases`, ...).
 *
 * Each accessor is one module here, named after it (`members.ts`,
 * `collection-jobs.ts`), holding its type (`MembersDal`: what it promises,
 * with the comments that say why) and its implementation
 * (`makeMembersDal`) side by side, with the helpers only it uses. What more
 * than one accessor needs is in `shared.ts` and `types.ts`; the audit trail
 * and the role check every accessor goes through are in `audit.ts`.
 *
 * Every accessor is built from the same three things: the transaction
 * (`tx`, tenant-scoped by row-level security), the `actor` with their role
 * re-read inside it, and the `context` that states the purpose for the audit
 * trail. None of them takes a tenant id; there is no way to ask for another
 * parlour's rows.
 *
 * Until November 2026 all of this was one 7,000-line dal.ts. It was split
 * without changing a line of behaviour: the public surface below is the one
 * dal.ts exported, and `@/lib/db/dal` still resolves to it.
 */

/**
 * ---------------------------------------------------------------------------
 * WHY A CHOKEPOINT, WHEN THE DATABASE ALREADY ENFORCES ISOLATION
 * ---------------------------------------------------------------------------
 *
 * Row-level security answers "can this request see that row". It cannot answer
 * "who looked at this family's file", because Postgres has no per-row SELECT
 * trigger and, even if it had, a trigger cannot record *why* a read was
 * legitimate. Only the caller knows that.
 *
 * So reads are recorded here, in application code, at the one place they all
 * pass through. Next 16's own authentication guide argues for the same shape
 * for a different reason: proxy.ts may be deployed to a CDN and cannot be
 * relied on for authorization, so the real checks belong close to the data.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS AUDITED, AND WHAT IS NOT
 * ---------------------------------------------------------------------------
 *
 * Reads of the records that belong to a family — see AUDITED_ON_READ. Not
 * every query: an audit log that records a homepage count is one nobody can
 * read, and a trail nobody reads answers nothing.
 *
 * The entry is written in the same transaction as the work it describes. If
 * the work rolls back the entry goes with it, because a read that was undone
 * did not happen.
 *
 * A *denied* access is different: an authorization throw would roll its own
 * record back if it shared the request transaction. Denials are therefore
 * written on a second connection (recordDenied below) so the evidence
 * survives. Without that, "who tried to open this family's file" has a hole
 * exactly where the interesting attempts sit.
 */

export { AccessDeniedError } from "../authorize";
export { AUDITED_ON_READ, roleAreasOf } from "./audit";
export type { AccessContext } from "./audit";
export { CASE_CLOSED_SENTENCE } from "./cases";
export type {
  AdmitMortuaryInput,
  CaseBookLeads,
  CaseFile,
  CaseLineInput,
  CaseReadinessFile,
  FirstCallInput,
  IssueDocumentInput,
  RecordPaymentInput,
  ReleaseMortuaryInput,
  ServiceEventInput,
} from "./cases";
export { COUNT_IN_ROLES } from "./field-cash";
export type { CollectorWaiting, DoorMember, DoorReceipt, FieldCashLine, HandInRow } from "./field-cash";
export type { FollowUpScreen, MemberCallLine, MemberCalls } from "./follow-up";
export { INSIGHTS_ROLES } from "./insights";
export type { OpenDraft, OpenDraftMessage } from "./intake-drafts";
export type { MemberAppStatus } from "./member-app";
export type { MemberRequestLine } from "./member-requests";
export { CLAIM_PAPERS_DECIDED, ClaimDecidedError, PlanNotOfferedError } from "./members";
export type {
  BookFile,
  BookLine,
  ClaimEvidence,
  ClaimFuneralEvidence,
  ClaimPayoutInput,
  RecordPremiumInput,
} from "./members";
export type {
  MessageLogRow,
  PlaceOutcome,
  AppRemindersPreview,
  PushAttemptLine,
  PushClaim,
  PushSkipReason,
  SmsDelivery,
  SmsResult,
  SmsToSend,
  SmsReceiptsPreview,
  SmsReceiptPreviewLine,
} from "./messages";
export type { MortuaryRegisterEntry } from "./mortuary";
export type { KnownPlaceView, RunPlaces } from "./places";
export type { PlanLine } from "./plans";
export type { DayServiceEvent } from "./service-events";
export { LetterheadRequiredError } from "./shared";
export type { StaffInput } from "./staff";
export type { BookImportWritten } from "./book-import";
export type { StatementBook, StatementEntry, StatementRecorded, StatementSampleFacts } from "./statements";
export type { StockItemInput } from "./stock-items";
export type { TenantBrandingInput } from "./tenant-branding";
export type { AssignedPerson, AssignedVehicle, MessageSetup, ScheduledService } from "./types";
export type { VehicleInput } from "./vehicles";
export { CASE_LINE_KINDS, isCaseLineKind } from "@/lib/case-line-kinds";
export type { CaseLineKindName } from "@/lib/case-line-kinds";
export { DOCUMENT_KINDS, defaultDocumentTitle, isDocumentKind } from "@/lib/document-kinds";
export type { DocumentKindName } from "@/lib/document-kinds";

export type Dal = {
  readonly actor: Actor;
  /**
   * The transaction, unwrapped.
   *
   * Named to be uncomfortable to type. Row-level security still applies — the
   * tenant boundary does not depend on this module — but nothing reached
   * through here is recorded, so a read of a family's records via `unaudited`
   * is invisible to the question this layer exists to answer. Use it for
   * tables with no audit obligation, and add an accessor above instead the
   * moment that stops being true.
   */
  unaudited: TenantClient;

  members: MembersDal;
  /** Premiums collected at members' doors: the receipt screen and the office counting the cash in. */
  fieldCash: FieldCashDal;
  plans: PlansDal;
  followUp: FollowUpDal;
  cases: CasesDal;
  collectionJobs: CollectionJobsDal;
  places: PlacesDal;
  serviceEvents: ServiceEventsDal;
  tributes: TributesDal;
  anniversaries: AnniversariesDal;
  memberApp: MemberAppDal;
  memberRequests: MemberRequestsDal;
  roles: RolesDal;
  access: AccessDal;
  account: AccountDal;
  reviews: ReviewsDal;
  answers: AnswersDal;
  overview: OverviewDal;
  insights: InsightsDal;
  monthEnd: MonthEndDal;
  trial: TrialDal;
  messages: MessagesDal;
  intakeDrafts: IntakeDraftsDal;
  whatsApp: WhatsAppDal;
  stockItems: StockItemsDal;
  staff: StaffDal;
  vehicles: VehiclesDal;
  documents: DocumentsDal;
  payments: PaymentsDal;
  mortuary: MortuaryDal;
  tenantBranding: TenantBrandingDal;
  logo: LogoDal;
  sitePage: SitePageDal;
  helpPages: HelpPagesDal;
  paymentSettings: PaymentSettingsDal;
  statements: StatementsDal;
  bookImport: BookImportDal;
  auditTrail: AuditTrailDal;
};

function build(tx: TenantClient, actor: Actor, context: AccessContext): Dal {
  return {
    actor,
    unaudited: tx,

    members: makeMembersDal(tx, actor, context),
    fieldCash: makeFieldCashDal(tx, actor, context),
    plans: makePlansDal(tx, actor, context),
    followUp: makeFollowUpDal(tx, actor, context),
    cases: makeCasesDal(tx, actor, context),
    collectionJobs: makeCollectionJobsDal(tx, actor, context),
    places: makePlacesDal(tx, actor, context),
    serviceEvents: makeServiceEventsDal(tx, actor, context),
    tributes: makeTributesDal(tx, actor, context),
    anniversaries: makeAnniversariesDal(tx, actor, context),
    memberApp: makeMemberAppDal(tx, actor, context),
    memberRequests: makeMemberRequestsDal(tx, actor, context),
    roles: makeRolesDal(tx, actor, context),
    access: makeAccessDal(tx, actor, context),
    account: makeAccountDal(tx, actor, context),
    reviews: makeReviewsDal(tx, actor, context),
    answers: makeAnswersDal(tx, actor, context),
    overview: makeOverviewDal(tx, actor, context),
    insights: makeInsightsDal(tx, actor, context),
    monthEnd: makeMonthEndDal(tx, actor, context),
    trial: makeTrialDal(tx, actor, context),
    messages: makeMessagesDal(tx, actor, context),
    intakeDrafts: makeIntakeDraftsDal(tx, actor, context),
    whatsApp: makeWhatsAppDal(tx, actor, context),
    stockItems: makeStockItemsDal(tx, actor, context),
    staff: makeStaffDal(tx, actor, context),
    vehicles: makeVehiclesDal(tx, actor, context),
    documents: makeDocumentsDal(tx, actor, context),
    payments: makePaymentsDal(tx, actor, context),
    mortuary: makeMortuaryDal(tx, actor, context),
    tenantBranding: makeTenantBrandingDal(tx, actor, context),
    logo: makeLogoDal(tx, actor, context),
    sitePage: makeSitePageDal(tx, actor, context),
    helpPages: makeHelpPagesDal(tx, actor, context),
    paymentSettings: makePaymentSettingsDal(tx, actor, context),
    statements: makeStatementsDal(tx, actor, context),
    bookImport: makeBookImportDal(tx, actor, context),
    auditTrail: makeAuditTrailDal(tx, actor, context),
  };
}

/**
 * Runs `fn` as `actor`, inside one transaction, with the tenant context open
 * and every audited access recorded.
 *
 * There is no tenant parameter. The tenant comes from `actor.tenantId` and
 * only from there, so no amount of user input can widen what a request sees.
 */
export async function withActor<T>(
  actor: Actor,
  context: AccessContext,
  fn: (dal: Dal) => Promise<T>,
): Promise<T> {
  if (!context.purpose?.trim()) {
    throw new Error(
      "withActor: every access needs a stated purpose. It is one short string, " +
        "and it is what makes the audit trail defensible rather than decorative.",
    );
  }

  try {
    return await withTenant(actor.tenantId, async (tx) => {
      // What the person's role opens is read here, inside the transaction,
      // from their own row, whatever the actor that came in says. The actor
      // a page holds is for drawing the menu; this is the one that refuses.
      const areas = await roleAreasOf(tx, actor);
      return fn(build(tx, { ...actor, areas }, context));
    });
  } catch (error) {
    // A database guard's sentence leaves the data layer as a Refusal, not
    // wrapped in Prisma's report of the call (refusal.ts says why).
    throw databaseRefusal(error) ?? error;
  }
}
