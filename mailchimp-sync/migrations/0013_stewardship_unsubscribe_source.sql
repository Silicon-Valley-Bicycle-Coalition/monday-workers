-- Where a member-emails opt-out came from (src/stewardship/memberEmails.ts): 'link' for an email's
-- unsubscribe link (the page, a mail app's one-click POST, or the portal's email-settings session),
-- 'portal' for a signed-in member on the Profile tab. NULL (rows from before this column) reads as
-- 'link'. It picks the wording of the timeline entry.
ALTER TABLE stewardship_unsubscribes ADD COLUMN source TEXT;
