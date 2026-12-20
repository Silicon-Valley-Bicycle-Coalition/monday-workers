-- Pending membership (Volunteer's Journey spec, automation 6): a Volunteers-board sign-up still
-- to come (RSVP or Confirmed, dated today or later). It never counts as membership activity; it
-- only lets the recompute write Membership Status = Pending for someone who is not a current
-- member. Recomputed by every Volunteers-board load, so it turns off once the shift date passes.
ALTER TABLE volunteer_activity ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
