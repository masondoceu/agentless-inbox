<!-- modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb) -->
<div align="center">
  <h1>Agentless Inbox</h1>
  <p><em>A self-hosted email client running entirely on Cloudflare Workers.</em></p>
</div>

## Features

- Send and receive emails through your own Cloudflare account
- [Outbox, scheduled sending, Undo Send and Snooze](docs/outbox.md)
- Rich text composition, manual drafts, replies, forwarding, and conversation threading
- Draft autosave and recovery, per-identity signatures, and composer attachments
- Custom folders, search, starred messages, Spam and bulk conversation actions
- [Mailbox rules, sender lists, optional forwarding and automatic replies](docs/postmaster.md)
- All Inboxes and cross-mailbox search, with actions routed to each source mailbox
- Per-mailbox contacts, CSV and vCard exchange, and recipient suggestions
- Automatic updates, desktop notices and sounds, plus optional unread counts in the tab
- Light, Dark and System appearance, list density, keyboard shortcuts, and a resizable reading pane
- Original MIME downloads, `.eml` import, and external images blocked by default
- Personal and shared mailboxes, each backed by its own Durable Object with SQLite storage
- Incoming aliases, selectable sending identities, and a shared Settings entry point
- Cloudflare R2 for attachment storage
- Cloudflare Access authentication with per-mailbox roles and instance administration

## Stack

- **Frontend:** React 19, React Router v7, Tailwind CSS, Zustand, TanStack Query, TipTap, `@cloudflare/kumo`
- **Backend:** Hono, Cloudflare Workers, Durable Objects (SQLite), R2, Email Routing, Email Service
- **Auth:** Cloudflare Access JWT validation

## Getting started

For an isolated local session use Node.js 22.19 or newer. Run `npm ci` and create `.dev.vars` in the project root from [.dev.vars.example](.dev.vars.example) if it does not exist. Keep any existing file and review its settings. For loopback development only, use:

```ini
LOCAL_AUTH=1
BOOTSTRAP_ADMIN_SUB=local
```

Start or restart with `npm run dev -- --mode test`. Use the printed loopback URL. Test mode disables remote bindings and persistent Worker storage. It simulates mail and starts fresh on server restart. Browser preferences and IndexedDB can outlive the server. Use a separate browser profile for disposable tests.

Ordinary `npm run dev` uses persistent local state under `.wrangler` and the configured `EMAIL` binding can send real mail. Use test mode for simulated sending. Never expose a local-auth server through a proxy, tunnel or network interface. The bootstrap value identifies the first administrator of a fresh registry. It does not reset existing grants. [Administration guide](docs/administration.md)

Without explicit local auth, configure both Access variables. Missing or invalid configuration returns HTTP 500 before mailbox access. Check the Vite terminal for `access-configuration` and the response's `X-Request-Id`. Restart after editing variables. Keep existing databases. A configured issuer with a missing or invalid user token returns 403.

Run `npm run typecheck`, `npm run build`, and then `npm test`. The tests run the production bundle in local Workerd with simulated inbound messages and provider responses, and a locally signed Access JWT. To include the browser tests, set `AGENTLESS_PLAYWRIGHT_MODULE` to the entry point of a local Playwright or Playwright Core installation and `AGENTLESS_BROWSER` to an Edge or Chromium executable. In browser tests, notification permission, delivery, and sound are simulated.

For the separate Vite startup checks run `node tests/dev-startup.mjs` with both browser variables set. Optionally set `FIREFOX` to a Firefox executable for a headless screenshot with a disposable profile. The script creates isolated copies of project sources and uses the installed dependencies.

See the [Postmaster audit](docs/audits/v106-indev.2.md) for migration and validation details.

## Prerequisites

- A Cloudflare account with a domain
- [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) for receiving email
- [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) for sending email
- [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) for deployed environments

## Deployment setup

Before providing access, publish the complete corresponding source for the build and set `SOURCE_URL` to its stable HTTPS location. Verify **Settings → About → Corresponding source** as a regular user. [Distribution checklist](docs/licensing.md)

1. Deploy to Cloudflare and set `DOMAINS` to the domains you want to receive mail for, separated by commas. To restrict mailbox creation and inbound recipients to specific addresses, set `EMAIL_ADDRESSES` in `wrangler.jsonc`.

     [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/masondoceu/agentless-inbox)

2. Configure Cloudflare Access for the Worker URL. Set `POLICY_AUD` to the Access application audience and `TEAM_DOMAIN` to the Access team URL or the full `.../cdn-cgi/access/certs` URL. The deployed app requires both variables. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
3. In Email Routing, configure rules that deliver the required primary and alias addresses to this Worker. Agentless Inbox maps each SMTP envelope recipient after Email Routing delivers it. [Email Worker handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
4. Enable Email Service sending for your domain so the Worker's `EMAIL` binding can send mail. [Cloudflare Email Service setup](https://developers.cloudflare.com/email-service/get-started/send-emails/)
5. Set `BOOTSTRAP_ADMIN_SUB` to the intended administrator's validated Access subject. After that user signs in, create mailboxes, approve users and assign owners under **Settings → Administration**. [Initial setup and upgrade](docs/administration.md)

## Security

Access authenticates the user. Agentless Inbox grants Owner, Member or Reader independently for every mailbox. Instance administrators need an explicit mailbox grant to read correspondence. Unified views, search, notifications and counters use the same mailbox grants. [Permission matrix](docs/administration.md#permissions)

The message viewer uses a sandboxed iframe. External images load only when selected for that message. When enabled, image hosts can observe the request. Draft recovery in the current browser tab uses per-user IndexedDB storage in addition to autosaving to the shared mailbox.

## Recovery

An uncertain send keeps the draft and disables sending that attempt, including after a reload in the same tab. Check Sent or the provider before sending a separate copy. Draft edits saved locally can be recovered in their original tab if the connection drops.

Production errors display a diagnostic ID where available. This ID can be matched to Worker logs without recording message contents, attachment names, credentials or tokens. Use `npm run dev -- --mode test` for local development with transient storage and simulated Cloudflare bindings. [v104 audit](docs/audits/v104.md) - [Identity review](docs/audits/v105-indev.2.md)

## Preferences and notifications

Open Settings from the mailbox list or the gear. General contains Undo Send, appearance, updates, notifications, and shortcuts. Mailboxes contains the selected mailbox's settings, and Administration is available to instance administrators. Appearance is local to the browser profile. Notification settings and unread indicators are stored per user within that profile.

Automatic updates run every 30 seconds by default, with 15, 30, 60 and 120 second options. Hidden tabs poll at one quarter of the active rate, subject to browser throttling. Refocusing or reconnecting refreshes the mailbox summaries. The title and favicon count unread messages in Inbox across the available mailboxes.

Desktop notices and sound are off by default. Desktop notices require browser permission, a compatible secure context, and an open webmail tab. Subject and text previews require a separate opt-in, and mailboxes can be muted individually. The first visit establishes a baseline. Subsequent updates can surface SMTP arrivals that are still unread and in Inbox, with at most three desktop notices per mailbox per update. Imported files, moves, and changes to read status do not create arrivals. Tabs in the same profile coordinate notices through Web Locks and IndexedDB. [Browser notification support](https://developer.mozilla.org/en-US/docs/Web/API/Notification/Notification) - [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)

## Mail storage and sending

The app keeps original MIME for newly received and imported messages. Older messages retain their stored body and headers and have no original `.eml` download. Copies delivered to separate mailboxes have independent R2 objects.

All Inboxes groups conversations within each mailbox. Unified search uses the same operators as mailbox search. Both views use chronological cursor pagination with a stable tie-breaker. A page reports an error if a source is unavailable. Bulk changes report failures per mailbox and keep the failed selections available for retry.

Choose a mailbox when composing from All Inboxes and a sending identity within that mailbox. Replies prefer an active identity matching the recorded envelope recipient and fall back to the default identity. Changing mailboxes keeps the original draft and opens a copy with its text and attachments in the destination. Changing identity within a mailbox keeps the same draft and updates the signature. A reply with an original Message-ID keeps its reply headers when copied and belongs to a separate local conversation in the destination.

Contacts import accepts UTF-8 CSV and vCard 3.0 or 4.0 files up to 4 MiB and 1,000 records. Entries that share an address with an existing contact are skipped. Each mailbox can store up to 5,000 contacts. Export supports CSV and vCard 4.0, either for the whole agenda or the selected contacts. [CSV format](https://www.rfc-editor.org/rfc/rfc4180) - [vCard 4.0](https://www.rfc-editor.org/rfc/rfc6350)

Sent records provider acceptance. Recipient delivery happens separately. If the outcome is uncertain, the app keeps the draft and blocks resubmitting the same attempt. Check the provider's delivery logs before sending a separate copy. The local tests simulate provider acceptance, rejection and missing receipts. The composer enforces a conservative size limit to leave room for MIME encoding within the provider's 25 MiB limit. [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)

## Releases

The app follows the fork's sequential revisions. Set the version explicitly for a release and remove the `-indev.N` suffix when consolidating a development revision. [`package.json`](package.json) holds the current npm version and upstream metadata. [CHANGELOG.md](CHANGELOG.md) records the development and consolidated revisions. SQLite migrations are applied per mailbox and have their own sequence.

## Credits

Based on [Agentic Inbox](https://github.com/cloudflare/agentic-inbox), originally developed by Cloudflare.

## License

Starting with v105-indev.2, the combined Agentless Inbox project uses [GNU AGPL version 3 only](LICENSE) (`AGPL-3.0-only`). Original Agentic Inbox material remains available under [Apache 2.0](LICENSES/Apache-2.0.txt). Earlier grants remain in effect. See [NOTICE](NOTICE) and the [operator checklist](docs/licensing.md).
