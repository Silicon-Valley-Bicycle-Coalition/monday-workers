# Environments

There are two environments, **production** and **sandbox**, plus your laptop. The sandbox
exists so you can test a change against real services without touching donors, real email or
production boards. Design:
[`docs/superpowers/specs/2026-09-18-sandbox-environment-design.md`](../superpowers/specs/2026-09-18-sandbox-environment-design.md).

## How the split works

Every deployed Worker has a `sandbox` mode: a `case "sandbox"` in its `cloudflare.config.ts`,
selected with `--mode sandbox`. `svbc-calendars`' sandbox is different: it only isolates its cache and
analytics, and it doesn't follow the rest of this chapter. `member-portal`'s writer has one too:
the `writer-sandbox` mode beside `writer` in the same file. An unknown mode throws, so a typo
can't fall through to production.

| | Production | Sandbox |
|---|---|---|
| Deploy command | `pnpm run deploy` (`cf deploy`) | `pnpm run deploy:sandbox` (`cf deploy --mode sandbox`) |
| Worker name | `svbc-<worker>` | `svbc-<worker>-sandbox` |
| Config file | `config/svbc.json` | `config/sandbox.json` |
| `ENVIRONMENT` text binding | unset or `production` | `sandbox` |
| D1, queues, KV, R2 | Their own | Their own, with names suffixed `-sandbox` |
| Write switch namespace | `FLAGS` | `sandbox-FLAGS` |
| Monday broker | `svbc-monday-auth` (SVBC Integration) | `svbc-monday-auth-sandbox` (SVBC Sandbox Integration) |
| Monday boards | Production workspaces (e.g. Donors & Contacts) | The CRM Sandbox workspace |
| Email | Real recipients | Only `sandbox@bikesiliconvalley.org` |
| Alerts | Slack, Workers Issues automations | None |
| Crons | On | Off (no scheduled triggers in any sandbox mode) to save cost; run handlers by hand |

Each mode of `cloudflare.config.ts` is a whole config and lists its own **bindings** (text, D1,
queues, KV, services, email) and secrets are set per Worker name, so a sandbox deployment can't
pick up a production binding by accident. Nothing else is inherited either: domains, triggers,
limits and observability are restated in every mode. (Under Wrangler an `env` block did inherit
routes, which once moved production's custom domains to the sandbox Worker; a mode can't.) A
new mode must still never list a production hostname in `worker.domains`. Appendix A shows each
mode's resolved values.

### Choosing the config at runtime

Each Worker's `src/environment.ts` reads `env.ENVIRONMENT` and picks `config/svbc.json` or
`config/sandbox.json`, validating it once per isolate. An unknown value throws.
`monday-backup` names its files `config/backup.json` and `config/backup.sandbox.json`.
`monday-auth` has no config directory.

### What stops the sandbox reaching production

The Monday token **doesn't**. Sandbox Integration can see most of the account's Main boards,
because Monday shows every Main board in open workspaces to every member. The guards are:

1. **Separate configs, checked by a test.** `config/split.test.ts` in each Worker fails if
   `svbc.json` and `sandbox.json` share any board id, column id, audience, address or other
   sink.
2. **No shared bindings.** Separate D1, queues, KV namespaces and secrets.
3. **Platform email allowlist.** The sandbox `bindings.sendEmail` binding can only deliver to the sandbox
   sink. Code also rewrites the subject to `[sandbox → original recipient]`.
4. **Separate vendor sandboxes** where the vendor has one: a separate Mailchimp audience and
   Intuit's sandbox company.

When you change a config, keep the two files from sharing anything. If a split test fails, don't
"fix" it by weakening the test.

## The sandbox Monday workspace

The sandbox boards live in the **CRM Sandbox v4** workspace (`18210301`) in the same Monday
account. Some sandbox configs still name boards in an older "(sandbox v3)" workspace. The root
README's status table notes which. Sandbox data is synthetic or scrubbed, so treat it as test
data.

The sandbox Funraise and Eventbrite webhooks point at the sandbox Workers' `workers.dev` URLs until
they move to the `*.workers.sandbox.bikesiliconvalley.org` Custom Domains (#379).
Sandbox Mailchimp traffic goes to the "SVBC Sandbox" audience.

## Testing a change in the sandbox

1. If the change adds a D1 migration, apply it to the sandbox **before merging**. CI deploys the
   code but never applies migrations:

   ```sh
   cd <worker>
   pnpm install --frozen-lockfile
   pnpm exec cf d1 migrations apply <sandbox database id> --mode sandbox
   ```

   cf's D1 commands take the database's id (the `id` of the `bindings.d1` entry in the sandbox
   mode of `cloudflare.config.ts`), not its name.

2. Merge the change to `main` through a pull request. CI deploys the sandbox Workers it touches
   ([chapter 6](06-ci-and-deploy.md#what-deploys-when) lists the exceptions). Check that the
   `deploy-sandbox` job passed. To test an unmerged branch, run `pnpm run deploy:sandbox` from it,
   but then the sandbox runs unmerged code until the next deploy.

3. Make sure the Worker's sandbox write switch is `on`:
   `node scripts/flags.mjs status --env sandbox`.
4. Exercise it. Some ways to do that:
   - trigger the vendor's test webhook;
   - change an item on a sandbox board;
   - call a cron handler on demand, through the Worker's operator route or with
     `pnpm exec cf dev --mode sandbox -- --remote --test-scheduled` (the flags after `--` go to the
     dev server), which runs against the real sandbox bindings, and then `curl "http://localhost:8787/__scheduled?cron=<url-encoded cron>"`.
5. Watch it with `pnpm exec cf observability tail --worker svbc-<worker>-sandbox` in another terminal.
6. Walk through the Worker's staff test script in [`docs/uat/`](../uat/README.md) if the change is
   visible to staff.

## Local development

`pnpm run dev` runs a Worker on your laptop with simulated D1, queues and KV (Miniflare), keeping
their state in `<worker>/.cloudflare/state`. It reads secrets from `<worker>/.dev.vars.<mode>`
if that exists (`.dev.vars.sandbox` for `--mode sandbox`), else from `<worker>/.dev.vars`. Both are
gitignored.

> **Careful:** `pnpm run dev` uses the **production** config. If `.dev.vars` holds real secrets,
> local runs write to production sinks. Use `pnpm run dev:sandbox` (`cf dev --mode sandbox`)
> unless you specifically need production behavior.

Tests (`pnpm test`) never touch real services. They run in workerd with simulated bindings and
fake Monday responses.
