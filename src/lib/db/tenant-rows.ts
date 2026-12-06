/**
 * Every row a parlour has, in the one order they can be deleted in.
 *
 * Three things remove a whole parlour: the showcase seeder before it
 * rewrites the demo (prisma/seed-demo.ts), the test fixtures between suites
 * (test-support.ts), and the end of a trial (scripts/trial.ts). Each used to
 * carry its own copy of this list, and each copy had to be found and edited
 * whenever a table was added. A table missed in one of them was found the
 * first time somebody's parlour had a row in it: the seeder or the teardown
 * stopped on a foreign key halfway through, inside its transaction, and
 * nothing was removed. One list, and tenant-rows.test.ts reads the
 * catalogue to say it names every table with a tenantId, children before the
 * tables they name.
 *
 * The foreign keys are ON DELETE RESTRICT on purpose. Removing a parlour
 * must never silently take its families' records with it, so children go
 * first and the parlour itself last. Nothing here sees past row-level
 * security: the caller has opened the one parlour's context as the
 * operator, and a parlour that is absent deletes nothing.
 */

/** Issue a query on whichever connection the caller opened. */
export type TenantRowsQuery = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;

/**
 * Children before the tables they name. Tenant is not in the list: it is
 * keyed on its own id, not a tenantId, and goes last.
 */
export const TENANT_DELETE_ORDER: readonly string[] = [
  // The trail of who did what in the parlour, then its sign-ins, each of
  // which names its user.
  "AuditLog",
  "Session",
  // A phone that allowed notifications holds a permission that names its
  // session, and attempts that name an inbox item. All three go before the
  // phone, the session and the message they point at.
  "MemberPushAttempt",
  "MemberPushSubscription",
  "MemberInboxItem",
  // A call names its member and whoever made it.
  "MemberCall",
  // A request names the session it was asked in, the person it would take
  // off the cover, and whoever handled it.
  "MemberRequest",
  // A payment from the app names the session it was started in; what the
  // provider said of it names the premium it recorded. Both go before the
  // session and the premium. The switch names who last changed it.
  "AppPaymentNotice",
  "AppPayment",
  "PaymentSettings",
  // A phone enrolled in the parlour names a member and a user. Without
  // these three a reseed of the showcase stops at Member the first time
  // somebody tries the member app on it.
  "MemberSession",
  "MemberDevice",
  "MemberAccessCode",
  // Rows of a case file, each naming its case and whoever recorded it.
  "MortuaryStay",
  "Payment",
  "Document",
  // The website's own words name whoever last saved them. The website and
  // letterhead themselves name only the parlour.
  "ParlourSitePage",
  "ParlourHelpPage",
  "ParlourSite",
  "TenantBranding",
  "TenantLogo",
  // A stock movement names its item and may name a case line. A service
  // day names the staff and vehicle booked for it.
  "StockMovement",
  "CaseLine",
  "StockItem",
  "ServiceEvent",
  "Staff",
  "Vehicle",
  "CollectionEvent",
  "CollectionJob",
  // A place names who placed it.
  "KnownPlace",
  // An informant may name a member (Informant.memberId, 10 October), so it
  // goes before Member as well as before its case.
  "Informant",
  "Deceased",
  "CaseReview",
  "AnniversaryOptIn",
  "TributePage",
  "TributeDraft",
  // A WhatsApp message names its draft and whoever replied.
  "WhatsAppMessage",
  "IntakeDraft",
  // A message names its member and its stand-in.
  "MemberMessage",
  "MessageStandIn",
  "MessageTemplate",
  "MessageSettings",
  "ClaimPaper",
  "ClaimPayout",
  "Claim",
  "Certificate",
  "MemberStatement",
  "PremiumEvent",
  // A premium names the hand-in that counted it, and a hand-in names two
  // people, so it goes after the premiums and before the people.
  "CashHandIn",
  "PremiumChange",
  "Dependant",
  // A trial's scenario tag names its member and the colleague who added it,
  // so it goes before both.
  "TrialAccountHolder",
  // Case names a member (Case.memberId) since 8 October, so it goes first.
  "Case",
  "Member",
  // A member names their plan, and a plan names who added and retired it.
  "Plan",
  "User",
  // A person names the role the owner gave them, so roles go after people.
  "ParlourRole",
];

/**
 * Deletes every row the parlour has, then the parlour. Returns how many rows
 * went from each table, so a script that erases a parlour can record what
 * it erased without naming anybody.
 */
export async function deleteTenantRows(q: TenantRowsQuery, tenantId: string): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {};
  for (const table of TENANT_DELETE_ORDER) {
    const result = await q(`DELETE FROM "${table}" WHERE "tenantId" = $1`, [tenantId]);
    deleted[table] = result.rowCount ?? 0;
  }
  const tenant = await q(`DELETE FROM "Tenant" WHERE "id" = $1`, [tenantId]);
  deleted.Tenant = tenant.rowCount ?? 0;
  return deleted;
}
