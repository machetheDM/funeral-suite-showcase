-- The member app: telling a member, in the app, that the office has looked
-- at something they asked for (docs/PLAN.md §4, milestone 4, "Not built: a
-- notification to the member when the office closes a request").
--
-- Kept on the phone, as inboxSeenAt is (20261022100000): the time this
-- phone last opened Ask the office. A request the office closed after it is
-- news on this phone. The request is never changed by being seen.
--
-- Not a push notification. A phone is woken for a receipt only, with a
-- fixed sentence the licence holder approved; the news waits in the app,
-- on Home and on More, until the member opens Ask the office.
--
-- Written for the member as app_user with the database's own clock
-- (src/lib/auth/member-requests-seen.ts). app_member still holds nothing
-- on MemberDevice.

ALTER TABLE "MemberDevice" ADD COLUMN "requestsSeenAt" TIMESTAMP(3);
