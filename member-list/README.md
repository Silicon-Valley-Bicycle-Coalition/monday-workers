# member-list

Answers "who was a member on this date?" from Monday. Staff add an item to the **Member List
Requests** board, pick a date in **As of** and set **Status** to **Build list**. The Worker writes the
member count back to the item and attaches two CSV files: an Election Runner voter import and a list
of members with no email.

How it works, the boards and columns it touches, the write switch and failure modes are in the IT
manual chapter: [docs/manual/workers/member-list.md](../docs/manual/workers/member-list.md).

## Operator setup (per environment)

1. Apply `donation-rollups` migration `0016_membership_runs` to that environment's D1, and run the
   donation-rollups membership backfill so `membership_runs` is filled.
2. Create the queues:

   ```sh
   pnpm exec wrangler queues create member-list-requests-sandbox
   pnpm exec wrangler queues create member-list-requests-sandbox-dlq
   ```

   (Without `-sandbox` for production.)
3. Set the webhook signing secret (the Staff sync app's Signing Secret):

   ```sh
   pnpm exec wrangler secret put MONDAY_SIGNING_SECRET --env sandbox
   ```

4. Deploy: `pnpm run deploy:sandbox`.
5. Subscribe a `change_status_column_value` webhook on the requests board's Status column, as the
   Staff sync app, to `https://svbc-member-list-sandbox.<account>.workers.dev/webhooks/monday/member-list`.
6. Turn writes on: `node scripts/flags.mjs member-list writes on --env sandbox`.
7. Test: add a request for 2026-11-16 and set Build list. Production should give 1,682 members,
   1,643 with email and 39 without.

Production also needs the requests board made and its ids put in `config/svbc.json`
(`requestsBoard` is `null` until then), and a `production` entry in `.github/workers.json`.
