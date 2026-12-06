/**
 * Prove that the tenant boundary catches its own removal.
 *
 *   npm run verify:boundary
 *
 * WHY THIS EXISTS
 *
 * A passing test suite tells you the boundary holds today. It does not tell
 * you the suite would notice if the boundary were gone — and a security test
 * that cannot fail is worse than no test, because it is believed.
 *
 * That was verified once by hand, and a verification done once by hand is a
 * claim in a document by the following month. `../edu-portal` makes the same
 * argument for read-only health checks over stale lists: if it matters, make
 * it runnable.
 *
 * So: each break below is a plausible mistake — the shortcut somebody takes at
 * 11pm to clear a permissions error. Each is applied for real, checked with
 * the same code rls-structure.test.ts runs, and rolled back.
 *
 * WHAT IT DOES AND DOES NOT COVER
 *
 * Every break runs inside a transaction that always ends in ROLLBACK. Postgres
 * has transactional DDL, so a dropped policy or an added table is undone
 * completely; nothing is ever committed, even when the script fails partway.
 *
 * The consequence of that is that these are *structural* checks only — the
 * uncommitted break is invisible to any other connection, so this cannot also
 * demonstrate rows crossing between parlours. rls-isolation.test.ts does that,
 * against a committed schema.
 */
import { Pool, type PoolClient } from "pg";
import { boundaryChecks, checkById, type Query } from "../src/lib/db/boundary-checks";

type Break = {
  /** Reads as a sentence: "catches <name>". */
  name: string;
  /** Why somebody would plausibly do this. */
  motive: string;
  sql: string[];
  /** The check that must notice, and the item it must name. */
  expect: { check: string; offender: string };
};

const TENANT_CONDITION = `"tenantId" = app_current_tenant()`;

const BREAKS: Break[] = [
  {
    name: "FORCE ROW LEVEL SECURITY being dropped from a table",
    motive: "a migration that needed to backfill data and hit a policy",
    sql: [`ALTER TABLE "Member" NO FORCE ROW LEVEL SECURITY`],
    expect: { check: "rls-forced", offender: "Member" },
  },
  {
    name: "a new table shipped with no policy at all",
    motive: "a later table added in a hurry, without reading migration 0002",
    sql: [`CREATE TABLE "Scratchpad" ("id" uuid PRIMARY KEY, "tenantId" uuid NOT NULL)`],
    expect: { check: "rls-enabled", offender: "Scratchpad" },
  },
  {
    name: "the tenant policy being made PERMISSIVE instead of RESTRICTIVE",
    motive: "a feature to share members across branches of one group",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS PERMISSIVE
         USING (${TENANT_CONDITION}) WITH CHECK (${TENANT_CONDITION})`,
    ],
    expect: { check: "policy-restrictive", offender: "Member" },
  },
  {
    name: "the tenant policy being scoped TO app_user, exempting the owner",
    motive: "the operator role could not provision a parlour, so it was exempted",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE TO app_user
         USING (${TENANT_CONDITION}) WITH CHECK (${TENANT_CONDITION})`,
    ],
    expect: { check: "policy-binds-all-roles", offender: "Member" },
  },
  {
    name: "the policy condition being replaced with USING (true)",
    motive: "debugging why a query returned nothing, and never putting it back",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE
         USING (true) WITH CHECK (true)`,
    ],
    expect: { check: "policy-consults-context", offender: "Member" },
  },
  {
    name: "writes going unchecked while reads stay filtered",
    motive: "an insert kept failing, so WITH CHECK was loosened to (true)",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE
         USING (${TENANT_CONDITION}) WITH CHECK (true)`,
    ],
    expect: { check: "policy-checks-writes", offender: "Member" },
  },
  {
    name: "the tenant policy being limited to one command",
    motive: "a bulk update kept tripping the policy, so it was rewritten FOR UPDATE alone",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE FOR UPDATE
         USING (${TENANT_CONDITION}) WITH CHECK (${TENANT_CONDITION})`,
    ],
    expect: { check: "policy-exists", offender: "Member" },
  },
  {
    name: "a table being granted to every role in the database",
    motive: "a reporting tool could not read the book, and granting to PUBLIC made the error go away",
    sql: [`GRANT SELECT ON "Member" TO PUBLIC`],
    expect: { check: "no-other-grantees", offender: "Member" },
  },
  {
    name: "one column being granted where the table never was",
    motive: "a password-reset tool needed to write one column, and a column grant looked harmless",
    sql: [`GRANT UPDATE ("passwordHash") ON "User" TO PUBLIC`],
    expect: { check: "no-other-grantees", offender: "User.passwordHash" },
  },

  // The member role. Its own pages run as app_member, which may read one
  // member's cover and nothing else; these are the ways that stops being true.
  {
    name: "a member's pages being given a table that is not about them",
    motive: "a family wanted to follow a funeral's progress, so the member role was granted Case",
    sql: [`GRANT SELECT ON "Case" TO app_member`],
    expect: { check: "no-other-grantees", offender: "Case" },
  },
  {
    name: "a member's pages being allowed to change their own book",
    motive: "a member asked to correct a premium, and an UPDATE grant made the button work",
    sql: [`GRANT UPDATE ON "PremiumEvent" TO app_member`],
    expect: { check: "no-other-grantees", offender: "PremiumEvent" },
  },
  {
    name: "the member policy being dropped, leaving only the parlour's",
    motive: "a household page needed a spouse's dependants too, and the member policy was in the way",
    sql: [`DROP POLICY member_isolation ON "Dependant"`],
    expect: { check: "member-isolation", offender: "Dependant" },
  },
  {
    name: "the member policy being made PERMISSIVE instead of RESTRICTIVE",
    motive: "the same household page, done more quietly",
    sql: [
      `DROP POLICY member_isolation ON "Dependant"`,
      `CREATE POLICY member_isolation ON "Dependant" AS PERMISSIVE TO app_member
         USING ("memberId" = app_current_member()) WITH CHECK ("memberId" = app_current_member())`,
    ],
    expect: { check: "member-isolation", offender: "Dependant" },
  },
  {
    name: "the member policy being limited to one command, so it never binds a read",
    motive: "the same household page, with the policy left in place and looking right",
    sql: [
      `DROP POLICY member_isolation ON "Dependant"`,
      `CREATE POLICY member_isolation ON "Dependant" AS RESTRICTIVE FOR UPDATE TO app_member
         USING ("memberId" = app_current_member()) WITH CHECK ("memberId" = app_current_member())`,
    ],
    expect: { check: "member-isolation", offender: "Dependant (only UPDATE)" },
  },
  {
    name: "the member policy asking only that some member is named",
    motive: "a household page again: any signed-in member, rather than this one",
    sql: [
      `DROP POLICY member_isolation ON "Dependant"`,
      `CREATE POLICY member_isolation ON "Dependant" AS RESTRICTIVE TO app_member
         USING (app_current_member() IS NOT NULL) WITH CHECK (app_current_member() IS NOT NULL)`,
    ],
    expect: { check: "member-isolation", offender: "Dependant reads no member" },
  },
  {
    name: "a view over the book being granted to a member's pages",
    motive: "a household list built as a view, which reads its tables as its owner",
    sql: [
      `CREATE VIEW household AS SELECT id, "tenantId", "fullName" FROM "Member"`,
      `GRANT SELECT ON household TO app_member`,
    ],
    expect: { check: "member-isolation", offender: "household" },
  },

  // The demo owner's reset button. Its role may empty and rewrite a
  // parlour, so it must only ever reach a DEMO one.
  {
    name: "the demo-reset role's DEMO-only policy being dropped from the book",
    motive: "a reset stops on Member with a permission error, and dropping the policy makes it go through",
    sql: [`DROP POLICY demo_reset_only_demo ON "Member"`],
    expect: { check: "demo-reset-only-demo", offender: "Member" },
  },
  {
    name: "the demo-reset role's policy being widened to any parlour",
    motive: "resetting a trial parlour from the same button, as a favour",
    sql: [
      `DROP POLICY demo_reset_only_demo ON "Member"`,
      `CREATE POLICY demo_reset_only_demo ON "Member" AS RESTRICTIVE TO app_demo_reset
         USING (app_current_tenant_is_demo() OR true) WITH CHECK (app_current_tenant_is_demo())`,
    ],
    expect: { check: "demo-reset-only-demo", offender: "Member reads past the demo" },
  },
  {
    name: "the demo-reset role being allowed to turn a parlour into a demo",
    motive: "an old trial is to become a second showcase, and the button can do it",
    sql: [
      `DROP POLICY demo_reset_only_demo ON "Tenant"`,
      `CREATE POLICY demo_reset_only_demo ON "Tenant" AS RESTRICTIVE TO app_demo_reset
         USING (true) WITH CHECK (kind = 'DEMO'::"TenantKind")`,
    ],
    expect: { check: "demo-reset-only-demo", offender: "Tenant reads past the demo" },
  },
  {
    name: "the demo-reset role being given TRUNCATE, which no policy binds",
    motive: "a reset is faster if the audit trail is truncated rather than deleted",
    sql: [`GRANT TRUNCATE ON "AuditLog" TO app_demo_reset`],
    expect: { check: "no-other-grantees", offender: "AuditLog" },
  },

  // The member app's inbox and notifications. A member's pages read the
  // inbox and nothing beside it, and the guards that decide what may be
  // placed or sent stay on.
  {
    name: "a member's pages being given the message record, which holds stand-ins' numbers",
    motive: "the inbox wants a message's status, and one GRANT is quicker than an inbox column",
    sql: [`GRANT SELECT ON "MemberMessage" TO app_member`],
    expect: { check: "no-other-grantees", offender: "MemberMessage" },
  },
  {
    name: "a member's pages being given the notification permissions, which hold the push address",
    motive: "the inbox wants to show whether notifications are on, and reading it as the member looks tidier",
    sql: [`GRANT SELECT ON "MemberPushSubscription" TO app_member`],
    expect: { check: "no-other-grantees", offender: "MemberPushSubscription" },
  },
  {
    name: "the inbox guard being switched off to place a receipt by hand",
    motive: "a demonstration starts in ten minutes and the receipt will not place",
    sql: [`ALTER TABLE "MemberInboxItem" DISABLE TRIGGER "MemberInboxItem_only_what_was_written"`],
    expect: { check: "member-app-guards", offender: "MemberInboxItem_only_what_was_written" },
  },
  {
    name: "the application being allowed to delete what a member was told",
    motive: "clearing a test message out of the demo before a visit",
    sql: [`GRANT DELETE ON "MemberMessage" TO app_user`],
    expect: { check: "member-app-guards", offender: "MemberMessage: app_user may DELETE" },
  },

  // A member's claims on their phone: six columns of their own claims, and
  // nothing else of any claim.
  {
    name: "a member's pages being given the basis a person wrote for a claim",
    motive: "a family asked why a claim was not approved, and showing the basis looked like the answer",
    sql: [`GRANT SELECT ("basis") ON "Claim" TO app_member`],
    expect: { check: "member-claim-columns", offender: "Claim.basis" },
  },
  {
    name: "a member's pages being given the whole claims table",
    motive: "the claims card wanted one more column, and a table grant made every column work at once",
    sql: [`GRANT SELECT ON "Claim" TO app_member`],
    expect: { check: "member-claim-columns", offender: "Claim: app_member may SELECT the whole table" },
  },
  {
    name: "the member policy on claims being dropped, where the role holds only column grants",
    motive: "the claims card showed nothing for a member whose claim was opened under a relative's name",
    sql: [`DROP POLICY member_isolation ON "Claim"`],
    expect: { check: "member-isolation", offender: "Claim" },
  },

  // Plans and the office's calls. A plan's terms never change and a call is
  // never rewritten, and the guards that say so stay on.
  {
    name: "the application being allowed to rewrite a call it logged",
    motive: "an outcome was logged as no answer by mistake, and correcting it in place looked tidier than a second call",
    sql: [`GRANT UPDATE ON "MemberCall" TO app_user`],
    expect: { check: "plan-and-call-guards", offender: "MemberCall: app_user may UPDATE" },
  },
  {
    name: "the application being allowed to rewrite one column of a call it logged",
    motive: "only the note was wrong, and a grant on that one column looked too small to matter",
    sql: [`GRANT UPDATE ("note") ON "MemberCall" TO app_user`],
    expect: { check: "plan-and-call-guards", offender: "MemberCall: app_user may UPDATE" },
  },
  {
    name: "the guard that freezes a plan's terms being dropped",
    motive: "the parlour's price went up, and editing the plan was quicker than retiring it and adding a new one",
    sql: [`DROP TRIGGER "Plan_terms_are_frozen" ON "Plan"`],
    expect: { check: "plan-and-call-guards", offender: "Plan_terms_are_frozen" },
  },
  {
    name: "the guard on logging a call being dropped",
    motive: "a call to a member with no permission recorded would not save, and the office was on the phone with them",
    sql: [`DROP TRIGGER "MemberCall_guard" ON "MemberCall"`],
    expect: { check: "plan-and-call-guards", offender: "MemberCall_guard" },
  },

  // The trial parlour. A trial stays a trial, holds a capped book of
  // made-up people, and keeps its scenario tags from a member's pages.
  {
    name: "the cap of two per trial scenario being dropped",
    motive: "a prospect wanted to show the whole office the enrolment at once, and the third one would not save",
    sql: [`DROP TRIGGER "TrialAccountHolder_guard" ON "TrialAccountHolder"`],
    expect: { check: "trial-guards", offender: "TrialAccountHolder_guard" },
  },
  {
    name: "a trial parlour that could be turned live",
    motive: "the prospect signed on the spot and wanted to keep what they had typed in",
    sql: [`DROP TRIGGER "Tenant_trial_stays_a_trial" ON "Tenant"`],
    expect: { check: "trial-guards", offender: "Tenant_trial_stays_a_trial" },
  },
  {
    name: "a trial parlour that takes members outside any scenario",
    motive: "staff wanted to enrol from the book page in a trial, and it refused at the last step",
    sql: [`ALTER TABLE "Member" DISABLE TRIGGER "Member_in_a_trial_has_a_scenario"`],
    expect: { check: "trial-guards", offender: "Member_in_a_trial_has_a_scenario" },
  },
  {
    name: "a trial member's id that could be moved onto another's scenario tag",
    motive: "a holder was enrolled twice, and giving the copy the first one's id looked like a tidy merge",
    sql: [`DROP TRIGGER "Member_in_a_trial_keeps_its_id" ON "Member"`],
    expect: { check: "trial-guards", offender: "Member_in_a_trial_keeps_its_id" },
  },
  {
    name: "a trial that takes a real name or number",
    motive: "the owner wanted to try the reminder on their own phone number",
    sql: [`DROP TRIGGER "Member_trial_marked" ON "Member"`],
    expect: { check: "trial-guards", offender: "Member_trial_marked" },
  },
  {
    name: "a made-up example sign-in that could be switched on",
    motive: "somebody wanted to sign in as the office to show what it had recorded",
    sql: [`DROP TRIGGER "User_example_stays_example" ON "User"`],
    expect: { check: "trial-guards", offender: "User_example_stays_example" },
  },
  {
    name: "the application being allowed to remove a scenario tag",
    motive: "a holder was put in the wrong scenario, and removing the tag looked like the fix",
    sql: [`GRANT DELETE ON "TrialAccountHolder" TO app_user`],
    expect: { check: "trial-guards", offender: "TrialAccountHolder: app_user may DELETE" },
  },
  {
    name: "the application being allowed to move one scenario tag",
    motive: "only the scenario was wrong, and a grant on that one column looked too small to matter",
    sql: [`GRANT UPDATE ("scenario") ON "TrialAccountHolder" TO app_user`],
    expect: { check: "trial-guards", offender: "TrialAccountHolder: app_user may UPDATE" },
  },
  {
    name: "a member's pages being given the scenario tags",
    motive: "the member app wanted to say which example a trial's member was, to show the prospect",
    sql: [`GRANT SELECT ON "TrialAccountHolder" TO app_member`],
    expect: { check: "no-other-grantees", offender: "TrialAccountHolder" },
  },
  // A member's requests to the office from their own phone.
  {
    name: "the guard on a member's requests being dropped",
    motive: "a member's session had ended halfway through typing, and the request would not save",
    sql: [`DROP TRIGGER "MemberRequest_guard" ON "MemberRequest"`],
    expect: { check: "member-request-guards", offender: "MemberRequest_guard" },
  },
  {
    name: "a trial whose members' requests take a real name or number",
    motive: "the prospect wanted to see their own phone number arrive at the office",
    sql: [`ALTER TABLE "MemberRequest" DISABLE TRIGGER "MemberRequest_trial_marked"`],
    expect: { check: "member-request-guards", offender: "MemberRequest_trial_marked" },
  },
  {
    name: "the application being allowed to remove a member's request",
    motive: "a member asked the same thing twice by phone and in the app, and removing one looked tidier",
    sql: [`GRANT DELETE ON "MemberRequest" TO app_user`],
    expect: { check: "member-request-guards", offender: "MemberRequest: app_user may DELETE" },
  },
  {
    name: "a member's pages being allowed to write their requests directly",
    motive: "writing as the member looked simpler than writing for them",
    sql: [`GRANT INSERT ON "MemberRequest" TO app_member`],
    expect: { check: "no-other-grantees", offender: "MemberRequest" },
  },
  {
    name: "stock movements no longer moving the count",
    motive: "loading last year's stock sheet was quicker with the count written straight in",
    sql: [`ALTER TABLE "StockMovement" DISABLE TRIGGER "StockMovement_applies"`],
    expect: { check: "stock-ledger-guards", offender: "StockMovement_applies" },
  },
  {
    name: "the count on hand being writable on its own",
    motive: "somebody counted the chairs on Monday and wanted to just type the number",
    sql: [`DROP TRIGGER "StockItem_count_guard" ON "StockItem"`],
    expect: { check: "stock-ledger-guards", offender: "StockItem_count_guard" },
  },
  {
    name: "the application being allowed to remove a stock movement",
    motive: "a line was added to the wrong funeral and deleting its movement looked like the fix",
    sql: [`GRANT DELETE ON "StockMovement" TO app_user`],
    expect: { check: "stock-ledger-guards", offender: "StockMovement: app_user may DELETE" },
  },
  {
    name: "a case closed by nobody, at a time the caller chose",
    motive: "an import from last year's paper files wanted to set its own closing dates",
    sql: [`DROP TRIGGER "Case_close_guard" ON "Case"`],
    expect: { check: "case-closing-guards", offender: "Case_close_guard" },
  },
  {
    name: "a closed case taking a new line",
    motive: "the family came back for a second tent and reopening felt like paperwork",
    sql: [`ALTER TABLE "CaseLine" DISABLE TRIGGER "CaseLine_case_open"`],
    expect: { check: "case-closing-guards", offender: "CaseLine_case_open" },
  },
  {
    name: "a member's premium typed straight over",
    motive: "the yearly increase was quicker as one UPDATE across the book",
    sql: [`DROP TRIGGER "Member_premium_guard" ON "Member"`],
    expect: { check: "premium-change-guards", offender: "Member_premium_guard" },
  },
  {
    name: "the application being allowed to edit a premium change",
    motive: "a change was entered as R150 instead of R105 and fixing the row looked simplest",
    sql: [`GRANT UPDATE ON "PremiumChange" TO app_user`],
    expect: { check: "premium-change-guards", offender: "PremiumChange: app_user may UPDATE" },
  },
  {
    name: "a premium edited after the member was handed its receipt",
    motive: "the collector typed R105 for R150 at the door and fixing the row looked simplest",
    sql: [`DROP TRIGGER "PremiumEvent_guard" ON "PremiumEvent"`],
    expect: { check: "field-cash-and-receipt-guards", offender: "PremiumEvent_guard" },
  },
  {
    name: "the application being allowed to edit a hand-in",
    motive: "the count was R40 short on Friday and the cash turned up on Monday",
    sql: [`GRANT UPDATE ON "CashHandIn" TO app_user`],
    expect: { check: "field-cash-and-receipt-guards", offender: "CashHandIn: app_user may UPDATE" },
  },
  {
    name: "a receipt sent to whatever number was on the message",
    motive: "the member gave a new number at the door and waiting for the office felt slow",
    sql: [`ALTER TABLE "MemberMessage" DISABLE TRIGGER "MemberMessage_receipt_sms_guard"`],
    expect: { check: "field-cash-and-receipt-guards", offender: "MemberMessage_receipt_sms_guard" },
  },
  {
    name: "a paper ticked on a claim after it was decided",
    motive: "the death certificate came in a week after the approval and the file looked incomplete",
    sql: [`DROP TRIGGER "ClaimPaper_while_open" ON "ClaimPaper"`],
    expect: { check: "claim-paper-guards", offender: "ClaimPaper_while_open" },
  },
  {
    name: "the application being allowed to edit a payout",
    motive: "the amount was typed as R15 000 instead of R1 500 and fixing the row looked simplest",
    sql: [`GRANT UPDATE ON "ClaimPayout" TO app_user`],
    expect: { check: "claim-paper-guards", offender: "ClaimPayout: app_user may UPDATE" },
  },
  {
    name: "a tap from the tablet taken at its word for the time",
    motive: "a driver's tablet was a day out and the office wanted the taps in anyway",
    sql: [`DROP TRIGGER "CollectionEvent_arrives" ON "CollectionEvent"`],
    expect: { check: "collection-event-guards", offender: "CollectionEvent_arrives" },
  },
  {
    name: "the application being allowed to edit a tap from the tablet",
    motive: "Collected was tapped on the wrong job and changing the row looked simplest",
    sql: [`GRANT UPDATE ON "CollectionEvent" TO app_user`],
    expect: { check: "collection-event-guards", offender: "CollectionEvent: app_user may UPDATE" },
  },
  {
    name: "a stay in the cold room changed after they left",
    motive: "the release was tapped at the wrong time and editing the row looked simplest",
    sql: [`DROP TRIGGER "MortuaryStay_guard" ON "MortuaryStay"`],
    expect: { check: "cold-room-guards", offender: "MortuaryStay_guard" },
  },
  {
    name: "the application being allowed to delete a stay from the register",
    motive: "a body was admitted on the wrong case and deleting the stay looked tidier than a release",
    sql: [`GRANT DELETE ON "MortuaryStay" TO app_user`],
    expect: { check: "cold-room-guards", offender: "MortuaryStay: app_user may DELETE" },
  },
  {
    name: "the cap on demonstration stand-ins being dropped",
    motive: "the whole office wanted to see the demonstration message arrive on their own phones",
    sql: [`DROP TRIGGER "MessageStandIn_at_most_five" ON "MessageStandIn"`],
    expect: { check: "member-app-guards", offender: "MessageStandIn_at_most_five" },
  },

  // The one table outside every parlour: the sign-in count by address
  // (migration 20261117120000). It has no tenant policy, so its shape is
  // the whole of its protection.
  {
    name: "a parlour's id being added to the sign-in count",
    motive: "somebody wanted to see which parlour a run of failed sign-ins was aimed at",
    sql: [`ALTER TABLE "SignInAttempt" ADD COLUMN "tenantId" uuid`],
    expect: { check: "outside-tenants", offender: "SignInAttempt.tenantId" },
  },
  {
    name: "the application being allowed to change a counted attempt",
    motive: "a locked-out office asked to be let back in early, and an UPDATE looked quicker than waiting",
    sql: [`GRANT UPDATE ON "SignInAttempt" TO app_user`],
    expect: { check: "outside-tenants", offender: "SignInAttempt: app_user holds DELETE,INSERT,SELECT,UPDATE" },
  },
  {
    name: "the sign-in count being granted to the member role",
    motive: "the member app wanted to show a phone how many tries it had left",
    sql: [`GRANT SELECT ON "SignInAttempt" TO app_member`],
    expect: { check: "outside-tenants", offender: "SignInAttempt: app_member holds SELECT" },
  },
];

function loadEnv(): void {
  if (!process.env.MIGRATE_DATABASE_URL) {
    try {
      process.loadEnvFile();
    } catch {
      // CI supplies real environment variables and has no .env file.
    }
  }
}

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

/** Applies a break, runs the expected check, and always rolls back. */
async function attempt(client: PoolClient, b: Break): Promise<string | null> {
  const q: Query = (sql, params) => client.query(sql, params);

  await client.query("BEGIN");
  try {
    for (const statement of b.sql) await client.query(statement);

    const check = checkById(b.expect.check);
    const offenders = await check.offenders(q);

    if (offenders.length === 0) {
      return `${check.id} found nothing. The break was applied and went unnoticed.`;
    }
    if (!offenders.some((o) => o.includes(b.expect.offender))) {
      return `${check.id} fired, but named ${JSON.stringify(offenders)} rather than ${b.expect.offender}.`;
    }
    return null;
  } finally {
    // Always. Including when a check threw — nothing here is ever committed.
    await client.query("ROLLBACK");
  }
}

async function main(): Promise<void> {
  loadEnv();

  if (process.env.NODE_ENV === "production") {
    // It only ever rolls back, but a script that deliberately drops security
    // policies has no business running against production even so.
    throw new Error("verify:boundary does not run with NODE_ENV=production.");
  }

  const pool = new Pool({ connectionString: process.env.MIGRATE_DATABASE_URL });
  const client = await pool.connect();
  let failures = 0;

  try {
    const who = await client.query<{ current_user: string }>(`SELECT current_user`);
    console.log(
      `\nVerifying the tenant boundary notices its own removal.` +
        `\nConnected as ${who.rows[0].current_user}. Every break is rolled back; nothing is committed.\n`,
    );

    // Establish the baseline first. If the boundary is already broken, a check
    // firing proves nothing at all — it was going to fire anyway.
    const q: Query = (sql, params) => client.query(sql, params);
    const preexisting: string[] = [];
    for (const check of boundaryChecks) {
      const offenders = await check.offenders(q);
      if (offenders.length > 0) preexisting.push(`${check.id}: ${offenders.join(", ")}`);
    }

    if (preexisting.length > 0) {
      console.error(red("The boundary is already broken, so this proves nothing:\n"));
      for (const p of preexisting) console.error(`  ${p}`);
      console.error(`\nRun 'npm run db:reset' and try again.\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`${green("baseline")}  all ${boundaryChecks.length} checks clean\n`);

    for (const b of BREAKS) {
      const problem = await attempt(client, b);
      if (problem) {
        failures += 1;
        console.log(`${red("UNCAUGHT")}  ${b.name}`);
        console.log(`          ${problem}\n`);
      } else {
        console.log(`${green("caught")}    ${b.name}`);
        console.log(dim(`          ${b.motive}`));
        console.log(dim(`          by: ${checkById(b.expect.check).name}\n`));
      }
    }

    // Belt and braces: confirm the rollbacks actually happened.
    const after: string[] = [];
    for (const check of boundaryChecks) {
      const offenders = await check.offenders(q);
      if (offenders.length > 0) after.push(`${check.id}: ${offenders.join(", ")}`);
    }
    if (after.length > 0) {
      failures += 1;
      console.error(red(`\nA break survived the rollback — the database is dirty:\n`));
      for (const a of after) console.error(`  ${a}`);
      console.error(`\nRun 'npm run db:reset'.\n`);
    }

    if (failures === 0) {
      console.log(
        green(`${BREAKS.length} of ${BREAKS.length} breaks caught.`) +
          ` The suite would fail if the boundary were removed.\n`,
      );
    } else {
      console.error(red(`${failures} break(s) went uncaught. The suite is not protecting you.\n`));
      process.exitCode = 1;
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
