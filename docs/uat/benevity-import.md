# UAT script: Benevity import

**Status 2026-09-30: testable now.** The sandbox copy was moved onto the `(sandbox v4)` boards
on 2026-09-30 and checked with a one-row test report: the employee gift and the company match
both appeared on Donations (sandbox v4) about ten seconds later. The test items were removed
afterwards, so the Uploads board starts empty.

## What it does

Benevity (the workplace-giving platform Apple, Google, and others use) sends SVBC a disbursement
report each period: employee gifts plus the employer's matching gifts. Today someone keys each
row into Salesforce by hand. Here, you drop the report file on a board and the gifts create
themselves: one **Donation** item for the employee's gift and one **Matching Donation** item for
the company's match, linked to the right People and Organizations items. Anything it can't match
with confidence becomes a row on a worklist for a person to resolve, rather than a wrong guess.

It only writes to Monday.

## Try it

1. Open
   [Benevity Uploads (sandbox v3)](https://bikesiliconvalley.monday.com/boards/18439574423).
   Create a new item named for the report (for example "Benevity Sep 2026") and attach the
   report CSV to its **Report** file column. Use a real report if you have one, ideally the file
   as downloaded from Benevity (one opened in Numbers or Excel and exported back to CSV works too).
   Don't use the board's **Import** menu: that is Monday's own spreadsheet importer, which rejects
   every row of a Benevity report with "Name must not be empty". A report is
   taken only if its **Period Ending** is **2026-09-16 or later**; an older report is skipped
   whole, because those gifts are already in the migrated history.
2. Within a few seconds, on
   [Donations (sandbox v4)](https://bikesiliconvalley.monday.com/boards/18437342657), look for
   pairs of new items: `<Donor> - Donation <date> (Benevity)` with Gift Type Donation, and
   `<Company> - Employer Matching …` with Gift Type Matching Donation and **Matched By** set to the
   company's Organizations item. Both carry Status Received, Fiscal Year Ending, **Benevity
   Disbursement Date** (the report's Period Ending), the Benevity Transaction ID, and
   **Anonymous Donor** checked where the employee withheld their name.
3. Back on the Uploads board, rows the import couldn't place appear as items in the worklist
   group with a **Reason**: no matching person or company, a currency other than USD, or a
   report whose totals don't add up. Read the reasons: are they clear enough to act on?
   Fix one row's cause (for example, add the missing person), then set its **Retry** to Retry: it
   should go Queued, then Done, or back to Needs review with a new Reason.
4. Upload the same file again. Nothing new should appear; rows already imported are recognised by
   their transaction ID.
5. Open the donor on People. Their totals reflect the gift (see
   [donation rollups](donation-rollups.md)), and by next morning the gift's Funding Stream reads
   **Matching Donations** for the match and **Individual Giving** for the employee's gift.

## Try the Box drop-off

**Not testable until** the sandbox Box app exists and its service account is invited to the
folder (see the [runbook](../runbooks/benevity-box-dropoff.md)). The folder is
**IT private - David only › Benevity drop-off (sandbox)** (`446096865191`); share it with the tester. This is the first test of this path against live Box and
Monday, so report anything odd.

1. Save a Benevity report CSV (as downloaded, with a **Period Ending** of 2026-09-16 or later) into
   that folder. Save it directly in the folder, not in a subfolder.
2. Within a minute or so, on the Uploads group of
   [Benevity Uploads (sandbox v3)](https://bikesiliconvalley.monday.com/boards/18439574423),
   a new item appears, named like `Benevity 261130 1498.16`, with the CSV attached in its
   **Report** column. **Please confirm the file is really there and opens**: Monday's file upload
   from the Worker has not been tried against the live service before.
3. The import then runs as in "Try it": Donations items appear, and anything unresolved shows on the
   worklist.
4. Back in the Box folder, a workbook named `YYMMDD Benevity <net>.xlsx` has appeared (the date is
   the latest donation date in the report, the amount the report's Net Total Payment) and the CSV
   is gone (it is in Box's trash). Open the workbook: it should hold the report's lines.
5. Save the **same** CSV into the folder again. A new item may appear on the Uploads board, but no
   second workbook is written, no duplicate Donations items are created, and the CSV is gone again.
6. Drop an `.xlsx` (any) into the folder. Nothing happens: no item, and the file stays.
7. Optional: save a CSV in a subfolder, or a CSV that isn't a Benevity report. Nothing happens and
   the file stays.

If a **Review** item appears on the Uploads board named `Benevity drop-off …`, read its reason. For
most reasons, fix the cause and save the CSV into the folder again.

## Don't report these


- **Thank You Sent** is deliberately left unchecked on Benevity gifts; Benevity's own receipt is
  not SVBC's acknowledgment.
- Benevity's comment, cause, and project text isn't carried onto the item.
- **Fiscal Year Ending** reads like `2027-06-30` on Benevity gifts imported before the fix; new
  ones read `2027` like every other gift. Giving totals are not affected.
- A company name that matches under a different spelling isn't learned for next time; each upload
  matches afresh.

---

*Engineers: [`benevity-import/README.md`](../../benevity-import/README.md) has the report
format, the matching rules, and the two `salesforce-import` column changes needed before
cutover.*
