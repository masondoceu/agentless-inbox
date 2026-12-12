# Changelog

## v107-indev.1 - Outbox Edition - 2026-12-12

- Add mailbox queue, scheduling, cancellation, bounded retries and shared Snooze with migration `16_outbox`. See [Outbox](docs/outbox.md).
- Stabilize Settings width and omit preview variables from build output. Add a reviewed source archive command.

## v106-indev.2 - Postmaster Edition - 2026-12-12

- Diagnose missing or invalid Access settings in development. Document deliberate loopback authentication and isolated mail simulation.
- Distinguish unknown fields and incomplete bodies from negative matches. Evaluate bounded R2 bodies and recheck access and revisions before manual changes.
- Share hourly and daily mailbox budgets, preserve provider acceptance IDs and identify superseded actions. Apply incremental mailbox migration `15_rule_receipts`.
- Apply the batch actually previewed, guard folder name changes and flag invalid or duplicate sender entries. Use hyphens in project-owned visual separators.
- [Local audit and limitations](docs/audits/v106-indev.2.md).

## v106-indev.1 - Postmaster Edition - 2026-12-12

- Protect system folders and refuse deletion of nonempty or referenced folders. Add Spam to navigation and unified bulk actions.
- Add ordered mailbox rules, sender lists, manual previews, local batches and paginated history.
- Add opt-in forwarding and automatic replies with identity checks, loop suppression and persistent submission reservations.
- Apply mailbox migration `14_postmaster`. No Wrangler or administrative schema changes. See [operation and recovery](docs/postmaster.md).

## v105-indev.2 - Identity Edition

- Recheck the access revision before returning sensitive reads, scope unified cursors to a session and check write grants at bulk dispatch.
- Guard shared draft edits, direct discard and sending with the draft revision. Check the actor and identity on repeated send receipts.
- Disable sending identities when their alias is withdrawn. Record primary settings changes and legacy alias imports in the audit log.
- Protect unsaved settings, avoid substituting a different mailbox on stale links, and keep user edits to formatted signatures.
- Align the development Workers types with Wrangler’s existing 5.20261208.1 dependency to satisfy the Vite plugin’s peer requirement.
- Adopt AGPL-3.0-only for the combined project. Preserve Cloudflare's Apache terms and include distribution notices and an operator-configured source link.

No new storage or Wrangler migrations. [Review](docs/audits/v105-indev.2.md) - [Source distribution](docs/licensing.md)

## v105-indev.1 - Identity Edition

- Bind application users to verified Cloudflare Access principals. Add explicit administrator bootstrap, user approval, and per-mailbox Owner, Member and Reader grants.
- Limit correspondence, aggregate search, notifications and counters to authorized mailboxes. Scope browser draft recovery and notification preferences by user.
- Coordinate notification cursors across tabs in IndexedDB and isolate delayed sends from recreated mailboxes.
- Route incoming aliases by the SMTP envelope, record the original recipient, and select authorized sending identities with their own signatures and Reply-To.
- Unify Settings and add administration for users, mailboxes, permissions, aliases, domains and audit history.

Wrangler migration `v2` adds the administrative Durable Object and retains `v1`. Mailbox SQLite migration `13_mail_identity` adds envelope and identity metadata while retaining stored mail and send attempts. [Administration and upgrade guide](docs/administration.md)

## v104-indev.1 - Quality of DEATH Edition

- Isolate reading, composer and navigation failures and add independent recovery for application startup.
- Keep HTML messages visible during viewport changes and reject stale iframe measurements.
- Preserve local draft edits across tabs and guard discard and submission after conflicts or lost responses.
- Keep mailbox data until removal from the R2 directory is confirmed. Bound conversation and MIME processing and distinguish API failures from empty data.
- Update security-sensitive dependencies and add fault-injection coverage.

Mailbox SQLite migration `12_mailbox_removal` tracks pending directory removal. The Worker Durable Object migration remains `v1`. [Audit report](docs/audits/v104.md)

## v103-indev.1 - Quality of Life Edition

- Keep the selected message expanded when a conversation loads, including saved replies in Drafts.
- Refresh mailbox lists, unread counts and open conversations from shared polling. Add opt-in desktop notices and sounds for new arrivals, and optional unread counts in the title and favicon.
- Add Light, Dark and System themes, density and snippet preferences, keyboard shortcuts, and a resizable desktop reading pane. Message HTML keeps safe inline formatting within the sandbox.

Mailbox SQLite migration `11_mail_activity` tracks changes and recent SMTP arrivals per mailbox. The Worker Durable Object migration remains `v1`. Presentation and notification preferences are stored in the browser.

## v102-indev.1 - Correspondence Edition

- Add Contacts per mailbox with search, sorting, selection, CSV and vCard exchange, and actions from a message or contact.
- Suggest mailbox contacts and confirmed recent recipients in To, Cc and Bcc. Accept named addresses and deduplicate across fields.
- Add All Inboxes and unified search with global cursor pagination, source mailbox labels, unread counts, and per-mailbox bulk results.
- Choose a sending mailbox in All Inboxes. Switching sender retains the first draft and copies the in-progress message and attachments to the new mailbox.
- Correct conversation counts when replies change the subject, and fit the compose dialog to narrow screens.

Mailbox SQLite migration `10_contacts` adds contact and address tables and indexes.

## v101-indev.1

- Record sent messages after provider acceptance. Preserve drafts on sending errors and prevent automatic resubmission of uncertain attempts.
- Update drafts in place with revision checks. Autosave drafts, recover open drafts on reload, attach files from the picker or by dropping them, and configure a signature for each mailbox.
- Route received mail by SMTP envelope, including configured aliases and blind copies. Use message references for threading.
- Select conversations and mark, star, move, archive or delete messages in bulk. Browse starred messages in a virtual folder.
- Preserve and download original MIME, import `.eml` files, and view original headers. Queue R2 object cleanup on deletion or interrupted writes.
- Block external resources in rendered messages. Load external images on request and serve attachments with restricted response headers.
- Add About to mailbox settings and record the fork's version and upstream metadata in the package manifest.

Mailbox SQLite migration `9_mail_storage_and_delivery` adds original MIME and draft metadata, message lookup indexes, send attempts, and an R2 cleanup queue. Existing rows are retained. The Worker Durable Object migration remains `v1`.

## v100

- Fork baseline with the inbox agent, automated drafts, MCP server, and their dependencies removed.
