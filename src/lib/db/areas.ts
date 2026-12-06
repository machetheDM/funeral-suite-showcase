import type { RoleArea } from "@/lib/roles";

/**
 * Which part of the office each kind of record belongs to, for the role
 * check in assertRole (dal/audit.ts). Every entity the data layer guards is
 * listed, and the type makes it so: a new assertRole on an entity missing
 * from here does not compile.
 *
 * `null` means the record is not one area's: a person's own sign-in, the
 * audit trail of a file they already have open, the owner-only parlour
 * reads. The sign-in level still decides those.
 */
export const GUARD_AREA = {
  // Funerals
  Case: "cases",
  Deceased: "cases",
  ServiceEvent: "cases",
  CaseLine: "cases",
  Document: "cases",
  Payment: "cases",
  CaseReview: "cases",
  TributeDraft: "cases",
  TributePage: "cases",
  AnniversaryOptIn: "cases",
  // First calls
  IntakeDraft: "intake",
  WhatsAppMessage: "intake",
  // Cold room
  MortuaryStay: "cold_room",
  // Collections
  CollectionJob: "collections",
  CollectionEvent: "collections",
  KnownPlace: "collections",
  // Members
  Member: "book",
  Dependant: "book",
  PremiumEvent: "book",
  PremiumChange: "book",
  CashHandIn: "book",
  Certificate: "book",
  MemberStatement: "book",
  MemberCall: "book",
  MemberAccessCode: "book",
  MemberDevice: "book",
  MemberPushSubscription: "book",
  MemberRequest: "book",
  Plan: "book",
  // Claims
  Claim: "claims",
  ClaimPaper: "claims",
  ClaimPayout: "claims",
  // Messages to members
  MemberMessage: "messages",
  MemberPushAttempt: "messages",
  MessageSettings: "messages",
  MessageTemplate: "messages",
  MessageStandIn: "messages",
  // Stock and fleet
  StockItem: "stock_fleet",
  StockMovement: "stock_fleet",
  Staff: "stock_fleet",
  Vehicle: "stock_fleet",
  // Letterhead and website
  TenantBranding: "website",
  ParlourSitePage: "website",
  ParlourHelpPage: "website",
  TenantLogo: "website",
  // The parlour as a whole: the overview and answers ask for "overview" at
  // the call; the owner's own reads are the owner's whatever a role says.
  Tenant: null,
  User: null,
  AuditLog: null,
  ParlourRole: null,
  // Where members' money is sent: the owner's alone, whatever a role says.
  PaymentSettings: null,
} as const satisfies Record<string, RoleArea | null>;

export type GuardedEntity = keyof typeof GUARD_AREA;

export function areaForGuard(entity: GuardedEntity): RoleArea | null {
  return GUARD_AREA[entity];
}
