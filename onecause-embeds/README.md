# onecause-embeds

Two pages for the OneCause event site of Connect Silicon Valley (Friday, March 26, 2027, Menlo
Park). OneCause's Story Editor takes iframes but no custom code or CSS, so these pages are hosted
here and embedded with iframes.

| Page | What it shows |
| --- | --- |
| `countdown.html` | Days, hours and minutes to 5:30 PM Pacific on March 26, 2027. Then "Happening Tonight" until 9:00 PM, then a thank-you. |
| `tabs.html` | Getting There, Program, Fund A Need, FAQ and Contact Us tabs. Plain HTML and CSS. |

Collin (SVBC staff) wrote both. The countdown was PHP; `countdown.js` is a port to browser
JavaScript, with the same layout, text and colours, so it updates live and needs no server.
`tabs.html` is Collin's file as he sent it.

`public/paddles.png` is the Fund A Need image: Collin's file, the six paddle tiers from $10,000 to
$250. To change it, replace it with a file of the same name.

Collin is still editing `tabs.html` and will send a finished version. When it arrives, keep the two
analytics `<script>` tags at the end of `<head>`; Collin's copy doesn't have them.

Both pages send Google Analytics 4 page views to SVBC's website property (`public/analytics.js`),
and `tabs.html` sends one `select_content` event (`content_type` `event_tab`) per tab opened.

## Deploy

Static assets only: no Worker script, no secrets, no Monday access.

- **Draft (sandbox):** `svbc-onecause-embeds-sandbox`, at
  `https://onecause.embeds.sandbox.bikesiliconvalley.org/countdown` and `/tabs`. CI deploys it on a merge
  to `main`, or from a pull request with the `deploy-sandbox` label. By hand:
  `pnpm run deploy:sandbox`. `sync-watchdog/config/svbc.json` lists both hostnames.
- **Production:** `svbc-onecause-embeds` at `onecause.embeds.bikesiliconvalley.org`, not deployed
  yet. `.github/workers.json` has no `production` entry for this Worker.

To change the event date or text, edit `public/countdown.js` (`EVENT_START`, `EVENT_END`) and
`public/countdown.html`, then run `pnpm test`.
