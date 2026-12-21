# Column locks on 🔒 columns

A 🔒 column is written by a Worker, and a hand edit is overwritten on the next run. The 🔒 marker and
the column description (both set by `scripts/mark-read-only-columns.mjs`) tell staff this. A column
lock stops the edit: Monday's **Restrict column editing** lets only the people on a list edit the
column. Issue: GL#297 / GitHub #297.

Monday has no API for column permissions or board ownership, so this is done by hand in the Monday
UI. This runbook is the record of what is locked and how.

## What a lock does and does not do

- **Board owners can always edit.** A lock has no effect for an owner, so it only helps on a board
  with few owners. Keep owners to the people who maintain the board's structure; editors can still
  edit every item.
- **The Worker still writes.** The integration user is on each lock's list: SVBC Integration in
  production, Sandbox Integration in the sandbox. Tested on 2026-12-15 in the sandbox: 🔒 Lifetime
  Giving on People (sandbox v4) locked, then `scripts/smoke-donation-entry.mjs --rollups` passed
  (the rollup wrote through the lock).
- **A Monday automation runs as the person who made it.** If an automation writes a 🔒 column and its
  creator is not on the list or a board owner, the automation fails. Add that person to the lock.
- Column permissions are available on SVBC's Pro plan.

## How to lock a column

1. Open the board's **Main table** in `bikesiliconvalley.monday.com` (not `svbc.monday.com`, which is
   another account).
2. On the column header, open the column menu (**⋯**), point at **Settings**, then choose **Restrict
   column editing**. For a Connect boards column, only point at Settings: a click opens the column
   panel instead of the submenu.
3. In **Choose who can edit this column**, type `SVBC Integ` and pick **SVBC Integration** (shown in
   the search as "SVBC Integ ration (Bot)"). In the sandbox, pick **SVBC Sandbox Integration**.
4. Check that the list shows the board owners and the integration user, then click outside the
   dialog. The header now shows a small lock icon after the title.

On a column that is already locked, the Settings submenu shows **Permissions settings** (to change
the list) and **Remove restriction** instead of Restrict column editing.

When a Worker starts writing a new column, lock it as well as adding it to `MARKED_COLUMNS`.

## Production state (2026-12-16)

Every 🔒 column on these boards is locked, with SVBC Integration as the only allowed editor besides
the board owners (151 columns):

| Board | 🔒 columns | Owners at lock time |
|---|---|---|
| People | 32 | dwk |
| People (Historical) | 32 | dwk |
| Organizations | 14 | dwk |
| Pledge to Ride | 14 | dwk |
| Member Email Results | 12 | dwk |
| Donations | 9 | dwk, one staff member |
| Recurring Gifts | 9 | dwk |
| Event Registrations | 8 | dwk |
| Volunteers | 7 | dwk |
| Affiliations | 5 | dwk |
| Annual Giving Summary | 5 | dwk, SVBC Integration |
| Events | 4 | dwk |

Not locked, because staff own them and a lock would have no effect for them:

- **Grants & Contracts** (🔒 Contacts): four owners, three of them staff.
- **2027 PROSPECTING - Sponsorships** (🔒 Contacts): seven owners. Locked by hand on 2026-12-03,
  but the lock does not apply to its owners.

To lock these, staff first decide who needs to own the board (see #297), then lock as above.

## Sandbox state

🔒 Lifetime Giving on People (sandbox v4) is locked (David W. Keith and Sandbox Integration). The rest
of the sandbox is not locked.
