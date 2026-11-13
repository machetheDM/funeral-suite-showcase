-- The member app: which messages are new on this phone (docs/PLAN.md §4,
-- the member app as an app on the phone, "Not built: an unread count").
--
-- One column on the phone, not on the message. An inbox item is never
-- changed (MemberInboxItem_only_what_was_written): the member was shown it
-- as it was written, and "read" is not something that happened to the
-- message. It is something that happened on a phone, so it is kept there:
-- the time this phone last opened Messages. A message placed after it is
-- new on this phone. A phone set up again starts with everything new.
--
-- Written for the member as app_user, with the database's own clock, from
-- the Messages page once it is on the screen (src/lib/auth/member-inbox-seen.ts).
-- app_member still holds nothing on MemberDevice.

ALTER TABLE "MemberDevice" ADD COLUMN "inboxSeenAt" TIMESTAMP(3);
