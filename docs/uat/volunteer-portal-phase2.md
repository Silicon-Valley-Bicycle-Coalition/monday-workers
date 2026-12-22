# UAT script: volunteer portal, Phase 2

**Status 2026-12-22: ready to test** in the test copy of the portal. This is the check that ends
Phase 2 of [the Volunteer's Journey execution plan](https://claude.ai/artifact/1CVYdRGynHHWHdXSyYQW9a):
five staff or volunteer testers sign in and cancel a test shift.

Thank you for helping! Phase 2 adds four things for volunteers:

- **Pending status:** after a first volunteer sign-up, the portal says you're signed up, and your
  membership starts after your first completed shift.
- **Your upcoming shifts:** the Volunteering tab lists your shifts to come, with the time, where to
  meet and what to bring, when staff have filled those in.
- **Cancel:** under your upcoming shifts, a line tells you how to cancel, with a link to your
  tickets on Eventbrite.
- **"Your Portal is ready" email:** sent once, after a first volunteer sign-up.

It takes about 15 minutes. Part A is for everyone. Part B is for testers who can read the shared
test inbox, `sandbox@bikesiliconvalley.org`.

## Part A: look around as a test volunteer (everyone, 5 minutes)

1. Open **https://member.sandbox.bikesiliconvalley.org** in a web browser.
2. Type `test-pending@example.org` and press the button. This test address signs you in at once,
   with no email. Everything you see is made up, and nothing you do is saved.
3. On the home page, check that it says you're signed up to volunteer, with no membership card and
   no Join button.
4. Open the **Volunteering** tab. Check that:
   - it says your membership starts after your next completed shift;
   - **Your upcoming shifts** lists one shift with its time, meeting point and what to bring;
   - under the list, a line starts "Need to cancel?" and ends with **Open my Eventbrite tickets**.
5. Click **Open my Eventbrite tickets**. A new tab opens Eventbrite. If you're signed in to
   Eventbrite, it shows your own orders; if not, it asks you to sign in. You don't need to cancel
   anything here.
6. Optional: pick another language at the top of the page and read the Volunteering tab again.
   Tell us if any wording reads oddly to you.

## Part B: sign up, see the shift, cancel it (testers with the test inbox, 10 minutes)

Before you start, ask dwk for the link to the private test shift on Eventbrite.

1. Open the test shift's link and sign up for one shift with **your own email**. Sign up only
   yourself: one person per order.
2. Wait about a minute.
3. Open **https://member.sandbox.bikesiliconvalley.org** and type your own email.
4. Open the shared test inbox, `sandbox@bikesiliconvalley.org`. Find the email whose subject starts
   with `[sandbox → your email]`, and type the code into **Got a code? Enter it here**.
5. Open the **Volunteering** tab. Check that your test shift is under **Your upcoming shifts**.
6. Click **Open my Eventbrite tickets**, open your order, and choose **Cancel Order**, then
   **Yes, cancel this order**.
7. Wait about a minute, then reload the Volunteering tab. Check that the shift is gone from
   **Your upcoming shifts**.

## What to send back

Reply to the message that asked you to test, with:

- **Part A and Part B:** worked, or what went wrong and at which step.
- **Anything confusing:** wording, a missing piece of information, a link that went somewhere
  unexpected.
- **Your browser and device**, for example "Safari on iPhone".

## For staff running this round

- **The test shift is a real Eventbrite event.** Make it private, under the
  "Silicon Valley Bicycle Coalition (volunteering)" organizer, free, one ticket per order. Both the
  sandbox and production copies of eventbrite-sync read every Eventbrite sign-up, so testers'
  sign-ups also reach the production Volunteers board. Delete the event and those rows after the
  round.
- **Why Cancel is a link.** Eventbrite's API refused to cancel orders (403 NOT_AUTHORIZED, Dec 22,
  2026), so volunteers cancel on Eventbrite's own page; eventbrite-sync then marks the sign-up
  Canceled. See the member-portal README, "Cancel from the portal".
- **Gate.** Phase 2 passes when five testers report Part B worked. Before Phase 2 goes to
  production, the non-English wording also needs a check by native speakers.
