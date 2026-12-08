# Runbook: staff Gmail signatures

Staff make their own two Gmail signatures at **<https://signature.bikesiliconvalley.org>** (the
`email-signature` Worker, staff-only behind Access):

- **Full**, for new emails: the logo on the left; name and pronouns, title, "Silicon Valley Bicycle
  Coalition", email, phone (a tap-to-call link) and the website and Instagram links on the right;
  and, during a campaign, its banner and one line of text underneath.
- **Reply**, for replies and forwards: two lines of text and no images, so a long thread doesn't
  repeat the banner in every message.

`scripts/build-email-signature.mjs` builds the same signatures from a JSON file of one person's
details. The page and the script share one renderer (`email-signature/public/signature.mjs`) and
one campaign file (`email-signature/public/campaign.json`), so they produce the same HTML.

It follows the signature spec in `docs/design-system/README.md` ("Email signature and social").
The shared Google Doc in Box (Multimedia › SVBC graphics › Email Signature, "SVBC Email Signature
Template – … (Copy this Doc)") is the older copy-and-paste version, whose images depend on the Doc
(below).

## Why the images are hosted

A signature pasted from a Google Doc points its images at Google-hosted copies tied to that Doc.
When someone deletes or locks down their copy, the images can break in every signature made from
it. These signatures load the logo and banner from `https://images.bikesiliconvalley.org/email/`
(the R2 bucket `svbc-email-images`, the one behind the stewardship photos and the BIMI logo).

Names end in the first 16 hex characters of the file's SHA-256 and are cached for a year
(`immutable`). A changed image therefore gets a new name, and mail already sent keeps showing the
version it was sent with. Don't delete an old banner after a campaign ends.

- **Logo:** `docs/design-system/assets/Logos/svbc-logo-signature.png`, the black-and-gold logo
  (`svbc-logo-black.svg`) rendered 300px wide on a white plate with 8px of padding, 316 × 138,
  shown at 158 × 69. The white plate keeps the black box visible in dark mode. A test checks the
  hosted name matches this file's hash.
- **Campaign banners:** the current one is the year-end "DONATE TODAY! #ENDOFYEAR" banner
  (Box: Email Signature › `EOY Lights SignatureLogo.png`, 812 × 533), hosted as
  `signature-donate-eoy-2026-4b569359358487ba.png` and shown at 200 × 131.

## Make someone's signature

Send them to <https://signature.bikesiliconvalley.org>. The page walks them through it:

1. Fill in name, title, email (their Gmail sending address) and phone; pronouns, extension and a
   meeting link are optional. Staff on Zoom phones use their 408-823 number; others use the main
   line, 408-287-7259, with their extension, or a number of their own.
2. In Gmail › Settings › See all settings › General › Signature: **Create new**, name it (e.g.
   "SVBC"), click **Copy** under **New emails** on the page, and paste. Do the same for **Replies
   and forwards** ("SVBC Reply").
3. Under **Signature defaults**, pick the sending address. Set **For new emails use** to the full
   one and **On reply/forward use** to the reply one, then **Save Changes** at the bottom. Defaults
   are per sending address: shared addresses such as info@ have their own.
4. Send a test email to yourself and check the images load and the links go where they should.

The page keeps their details in their own browser only, so coming back after a campaign change is
one click. If **Copy** is blocked (some browsers and settings refuse clipboard access), the page
copies the selected preview instead, or leaves it selected for ⌘C or Ctrl+C.

### From the command line

1. Copy `docs/email-branding/signature/example.json` **outside the repo** (it's public) and fill
   it in. `name`, `title`, `email` and `phone` are required; `pronouns`, `ext` and `meetingUrl`
   are optional. The campaign comes from `campaign.json`, not this file (a `campaign` here is
   refused).
2. `node scripts/build-email-signature.mjs <their.json>` writes `full.html`, `reply.html` and
   `preview.html` beside it (or `--out <dir>`). It refuses missing fields, non-https links and a
   signature over Gmail's 10,000 characters.
3. Open `preview.html` in a browser, drag-select each box, copy, and paste as above. The dark
   panel is only for checking the logo; mail apps recolour text in dark mode themselves.

## Change the campaign

When a campaign starts or ends, the banner and its line change for everyone:

1. Get the banner from Box (Multimedia › SVBC graphics › Email Signature). Wider than tall, 2× or
   more the size it will be shown at.
2. Upload it under a hashed name (needs `wrangler login` on the SVBC account; run from any Worker
   directory with dependencies installed):

   ```sh
   H=$(shasum -a 256 banner.png | cut -c1-16)
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 pnpm exec wrangler r2 object put \
     "svbc-email-images/email/signature-donate-<campaign>-$H.png" --remote --file banner.png \
     --content-type image/png --cache-control "public, max-age=31536000, immutable"
   ```

   Check it with `curl -sI` on the `images.bikesiliconvalley.org` address.
3. Update `email-signature/public/campaign.json` (url, bannerUrl, bannerWidth and bannerHeight in
   the banner's proportions, bannerAlt saying what the banner says, cta), or set
   `{ "campaign": null }` when no campaign is running. Rebuild the committed example with
   `node scripts/build-email-signature.mjs docs/email-branding/signature/example.json` so it and
   its test stay in step, and open a PR. Merging deploys the page.
4. Tell staff: open the page, **Copy** under **New emails**, and replace the content of their full
   signature in Gmail (click in its box, select all, paste), then **Save Changes**. Defaults and
   the reply signature don't change.
5. Update the Box Doc template to match: banner, Donate link and the dated header.
