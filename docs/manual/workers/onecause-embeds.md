# onecause-embeds

[Appendix A](../reference/onecause-embeds.md) lists this Worker's routes, crons, queues, storage and bindings.

A static site with no Worker script and no Monday access, not part of the CRM migration. The draft
is deployed as `svbc-onecause-embeds-sandbox` on the Custom Domain
`onecause.embeds.sandbox.bikesiliconvalley.org`. Production (`svbc-onecause-embeds` on
`onecause.embeds.bikesiliconvalley.org`) is not deployed yet.

## What it does

Serves two pages that the Connect Silicon Valley event site on OneCause shows in iframes: a live
countdown (`countdown.html`) and an information page with tabs (`tabs.html`). If it stops, the
iframes on the event site are empty; nothing else depends on it.

## Trigger and data flow

None at run time. Cloudflare serves the files in `public/`. The countdown is computed in the
visitor's browser by `public/countdown.js`.

Both pages load Google Analytics 4 (`G-2LL402KZR6`, the same property as bikesiliconvalley.org)
through `public/analytics.js`. Their page views carry the content group `OneCause 2027 embeds`, and
opening a tab in `tabs.html` sends a `select_content` event with `content_type` `event_tab` and the
tab's label. In the OneCause iframe the GA cookie is a third-party cookie, so browsers that block
those (Safari, Firefox) count each view as a new visitor.

## Monday boards and columns

None. The pages don't read or write Monday.

## Secrets

None. CI deploys the sandbox with the `sandbox` or `sandbox-pr` environment's
`CLOUDFLARE_API_TOKEN`, like the other sandbox Workers.

## Write switch

None. The site writes nothing.

## Failure modes

- **Wrong date or time on the countdown:** `EVENT_START` and `EVENT_END` in `public/countdown.js`
  are fixed instants with a -07:00 (PDT) offset. Change both if the event moves.
- **Broken image on the Fund A Need tab:** `public/paddles.png` must sit beside `tabs.html`.

## Operator scripts

None. Deploy the sandbox by hand from `onecause-embeds/` with `pnpm run deploy:sandbox`.

## Changing it

Edit the files in `onecause-embeds/public/`, run `pnpm test`, and open a PR. Merging deploys the
sandbox; a `deploy-sandbox` label deploys it from the PR.

## Further reading

- [`onecause-embeds/README.md`](../../../onecause-embeds/README.md): the pages and how to deploy them.
