# Runbook: BIMI (the SVBC logo beside our emails in the inbox)

BIMI lets a mail provider show the sender's logo next to a message. For bikesiliconvalley.org that
means the gold speech bubble with the bicycle, on every message that passes DMARC: Google Workspace
mail, Mailchimp campaigns and the Workers' stewardship emails alike.

## What's in place

- **DMARC** `p=reject; pct=100` with strict alignment, and aligned DKIM for every sender: Google
  Workspace (`google._domainkey`), Mailchimp (`k2`/`k3`, CNAMEs to mcsv.net) and Cloudflare Email
  Sending (`cf2024-1`). BIMI requires all of this; nothing more is needed here.
- **The logo**, `docs/design-system/assets/Logos/svbc-bimi.svg`: the bubble and bicycle paths cut
  verbatim from the official vector (`svbc-logo-black.svg`), on a white square, in SVG Tiny PS.
  `node scripts/check-bimi-svg.mjs` checks it (CI runs its tests).
- **Hosting:** the R2 bucket `svbc-email-images` (the one behind the stewardship photos) at
  `https://images.bikesiliconvalley.org/bimi/svbc-logo.svg`. Served directly, no redirect, as
  `image/svg+xml`. The old record pointed at a Squarespace URL that redirects to its CDN, at a file
  that wasn't Tiny PS, so no provider showed it.

## Who shows it

| Provider | Without a certificate | With a CMC |
|---|---|---|
| Yahoo, AOL | Yes, for senders with a good reputation | Yes |
| Gmail | No | Yes, no checkmark |
| Apple Mail | No | Yes |

A VMC would add Gmail's verified checkmark but needs a registered trademark, which SVBC doesn't have
(2026-11-30). A **CMC (Common Mark Certificate)** needs no trademark, only proof that the exact mark
has been on our website for 12 months. No CA offers it free or with a nonprofit discount;
resellers list it from about $650 a year. Not bought as of 2026-11-30.

## Change the logo

1. Edit `svbc-bimi.svg` and run `node scripts/check-bimi-svg.mjs`. Keep it the official artwork:
   with a certificate, the logo must match the one in the certificate exactly, and a change means
   reissuing it.
2. Upload (needs `wrangler login` on the SVBC account; Wrangler, because cf's object upload can't
   set `Cache-Control`):

   ```sh
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 \
   pnpm exec wrangler r2 object put svbc-email-images/bimi/svbc-logo.svg --remote \
     --file docs/design-system/assets/Logos/svbc-bimi.svg \
     --content-type image/svg+xml --cache-control "public, max-age=86400"
   ```

3. Check the hosted copy: `node scripts/check-bimi-svg.mjs https://images.bikesiliconvalley.org/bimi/svbc-logo.svg`.

The name is stable rather than hashed like the photos, because the DNS record and any certificate
point at it; the one-day cache lets a change land within a day.

## The DNS record

`default._bimi.bikesiliconvalley.org`, TXT, on the Cloudflare zone:

```text
v=BIMI1; l=https://images.bikesiliconvalley.org/bimi/svbc-logo.svg; a=
```

An empty `a=` says there is no certificate. Check it with `dig +short TXT default._bimi.bikesiliconvalley.org`.

## Getting a CMC

1. **Evidence.** The bubble has been the site's favicon since at least 2025-06-01 and sits in the
   header logo. Gather Internet Archive captures of the homepage at least 12 months old that show it,
   for example `https://web.archive.org/web/20250601000000*/bikesiliconvalley.org`.
2. **Order** a CMC from DigiCert, Sectigo or GlobalSign, or a reseller. Give them `svbc-bimi.svg`
   and the captures. They verify the organization (registration, address, a phone call or a
   notarized or video check of the person ordering). Allow 1–3 weeks.
3. **Host the certificate** (the PEM chain they send) beside the logo:

   ```sh
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 \
   pnpm exec wrangler r2 object put svbc-email-images/bimi/svbc-cmc.pem --remote \
     --file <the .pem> --content-type application/x-pem-file --cache-control "public, max-age=86400"
   ```

   The PEM embeds the logo. If they hand back their own copy of the SVG, upload that one instead.
4. **Point the record at it:** `v=BIMI1; l=https://images.bikesiliconvalley.org/bimi/svbc-logo.svg; a=https://images.bikesiliconvalley.org/bimi/svbc-cmc.pem`.
5. **Renew yearly.** An expired certificate stops Gmail and Apple showing the logo; renew before it
   lapses and upload the new PEM over the old one.

## Not BIMI, but nearby

SPF is `v=spf1 include:_spf.google.com -all`. The `include:_spf.salesforce.com` entry was removed on
2026-12-08, because Salesforce no longer sends for us. A new service that sends as
`bikesiliconvalley.org` must be added to this record first, or `-all` makes receivers reject its mail.
