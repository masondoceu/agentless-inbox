# Changelog

## v103-indev.1 · Quality of Life Edition

- Keep the selected message expanded when a conversation loads, including saved replies in Drafts.
- Refresh mailbox lists, unread counts and open conversations from shared polling. Add opt-in desktop notices and sounds for new arrivals, and optional unread counts in the title and favicon.
- Add Light, Dark and System themes, density and snippet preferences, keyboard shortcuts, and a resizable desktop reading pane. Message HTML keeps safe inline formatting within the sandbox.

Mailbox SQLite migration `11_mail_activity` tracks changes and recent SMTP arrivals per mailbox. The Worker Durable Object migration remains `v1`. Presentation and notification preferences are stored in the browser.

## v102-indev.1 · Correspondence Edition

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
