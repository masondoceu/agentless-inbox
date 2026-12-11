<div align="center">
  <h1>Agentless Inbox</h1>
  <p><em>A self-hosted email client running entirely on Cloudflare Workers.</em></p>
</div>

## Features

- Send and receive emails through your own Cloudflare account
- Rich text composition, manual drafts, replies, forwarding, and conversation threading
- Draft autosave and recovery, per-mailbox signatures, and composer attachments
- Folder organization, search, starred messages, and bulk conversation actions
- All Inboxes and cross-mailbox search, with actions routed to each source mailbox
- Per-mailbox contacts, CSV and vCard exchange, and recipient suggestions
- Automatic updates, desktop notices and sounds, plus optional unread counts in the tab
- Light, Dark and System appearance, list density, keyboard shortcuts, and a resizable reading pane
- Original MIME downloads, `.eml` import, and external images blocked by default
- Multiple mailboxes, each backed by its own Durable Object with SQLite storage
- Cloudflare R2 for attachment storage
- Cloudflare Access authentication

## Stack

- **Frontend:** React 19, React Router v7, Tailwind CSS, Zustand, TanStack Query, TipTap, `@cloudflare/kumo`
- **Backend:** Hono, Cloudflare Workers, Durable Objects (SQLite), R2, Email Routing, Email Service
- **Auth:** Cloudflare Access JWT validation

## Getting started

With Node.js 20 or newer:

```bash
npm ci
npm run dev
```

The development server uses local SQLite and R2 storage and skips Cloudflare Access validation. The `EMAIL` binding in `wrangler.jsonc` is configured for remote sending. To work without a Cloudflare account or simulate sending locally, set `send_email[0].remote` to `false` before starting the server. [Cloudflare local email sending docs](https://developers.cloudflare.com/email-service/observability/local-development/sending/)

Run `npm run typecheck`, `npm run build`, and then `npm test`. The tests run the production bundle in local Workerd with simulated inbound messages and provider responses, and a locally signed Access JWT. To include the browser tests, set `AGENTLESS_PLAYWRIGHT_MODULE` to the entry point of a local Playwright or Playwright Core installation and `AGENTLESS_BROWSER` to an Edge or Chromium executable. In browser tests, notification permission, delivery, and sound are simulated.

## Prerequisites

- A Cloudflare account with a domain
- [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) for receiving email
- [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) for sending email
- [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) for deployed environments

## Deployment setup

1. Deploy to Cloudflare and set `DOMAINS` to the domains you want to receive mail for, separated by commas. To restrict mailbox creation and inbound recipients to specific addresses, set `EMAIL_ADDRESSES` in `wrangler.jsonc`.

     [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/masondoceu/agentless-inbox)

2. Configure Cloudflare Access for the Worker URL. Set `POLICY_AUD` to the Access application audience and `TEAM_DOMAIN` to the Access team URL or the full `.../cdn-cgi/access/certs` URL. The deployed app requires both variables. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
3. In Email Routing, create a catch-all rule that sends incoming mail to this Worker. Set `EMAIL_ALIASES` in `wrangler.jsonc` to map envelope recipients to existing mailboxes, for example `{"sales@example.com": "inbox@example.com"}`. Create the target mailbox before using the alias. Each Email Routing event delivers to its own envelope recipient. [Email Worker handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
4. Enable Email Service sending for your domain so the Worker's `EMAIL` binding can send mail. [Cloudflare Email Service setup](https://developers.cloudflare.com/email-service/get-started/send-emails/)
5. Open the app and create a mailbox for an address on your domain, such as `hello@example.com`.

## Security

Anyone admitted by the shared Cloudflare Access policy can access every mailbox. Grant access only to users you trust with all mailbox data.

The unified view reads the same mailbox directory as the rest of the authenticated app. Contacts and recipient history belong to a single mailbox. Suggestions use confirmed To and Cc recipients and omit Bcc.

The message viewer uses a sandboxed iframe. External images load only when selected for that message. When enabled, image hosts can observe the request. Draft recovery in the current browser tab uses IndexedDB in addition to autosaving to the selected mailbox.

## Preferences and notifications

Preferences are local to the browser profile. Open Preferences from the mailbox list, All Inboxes settings, or mailbox settings. Choose a theme and list density, hide snippets or unread indicators, adjust updates, or turn off single-key shortcuts. The keyboard reference and reading pane reset are on the same page. On desktop, drag the reading pane divider or focus it and use the arrow keys. Double-clicking the divider restores its default position.

Automatic updates run every 30 seconds by default, with 15, 30, 60 and 120 second options. Hidden tabs poll at one quarter of the active rate, subject to browser throttling. Refocusing or reconnecting refreshes the mailbox summaries. The title and favicon count unread messages in Inbox across the available mailboxes.

Desktop notices and sound are off by default. Desktop notices require browser permission, a compatible secure context, and an open webmail tab. Subject and text previews require a separate opt-in, and mailboxes can be muted individually. The first visit establishes a baseline. Subsequent updates can surface SMTP arrivals that are still unread and in Inbox, with at most three desktop notices per mailbox per update. Imported files, moves, and changes to read status do not create arrivals. Tabs in the same profile coordinate notices through Web Locks and local storage. [Browser notification support](https://developer.mozilla.org/en-US/docs/Web/API/Notification/Notification) · [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)

## Mail storage and sending

The app keeps original MIME for newly received and imported messages. Older messages retain their stored body and headers and have no original `.eml` download. Copies delivered to separate mailboxes have independent R2 objects.

All Inboxes groups conversations within each mailbox. Unified search uses the same operators as mailbox search. Both views use chronological cursor pagination with a stable tie-breaker. A page reports an error if a source is unavailable. Bulk changes report failures per mailbox and keep the failed selections available for retry.

Choose a sender when composing from All Inboxes. Replies and forwards begin with the source mailbox. Changing sender keeps the original draft in its first mailbox and opens a separate copy with its text and attachments in the destination. The destination's signature and recipient suggestions apply to the copy. A reply with an original Message-ID keeps its reply headers and belongs to a separate local conversation in the destination.

Contacts import accepts UTF-8 CSV and vCard 3.0 or 4.0 files up to 4 MiB and 1,000 records. Entries that share an address with an existing contact are skipped. Each mailbox can store up to 5,000 contacts. Export supports CSV and vCard 4.0, either for the whole agenda or the selected contacts. [CSV format](https://www.rfc-editor.org/rfc/rfc4180) · [vCard 4.0](https://www.rfc-editor.org/rfc/rfc6350)

Sent records provider acceptance. Recipient delivery happens separately. If the outcome is uncertain, the app keeps the draft and blocks resubmitting the same attempt. Check the provider's delivery logs before sending a separate copy. The pinned local simulator can log a send without providing a receipt. The UI test supplies a fixture receipt after that simulation. The composer enforces a conservative size limit to leave room for MIME encoding within the provider's 25 MiB limit. [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)

## Releases

The app follows the fork's sequential revisions. Set the version explicitly for a release and remove the `-indev.N` suffix when consolidating a development revision. [`package.json`](package.json) holds the current npm version and upstream metadata. [CHANGELOG.md](CHANGELOG.md) records the development and consolidated revisions. SQLite migrations are applied per mailbox and have their own sequence.

## Credits

Based on [Agentic Inbox](https://github.com/cloudflare/agentic-inbox), originally developed by Cloudflare.

## License

Apache 2.0 — see [LICENSE](LICENSE).
