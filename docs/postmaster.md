# Postmaster · v106-indev.1

## Upgrade and access

Back up the R2 bucket and mailbox Durable Objects. Keep the existing bindings and namespaces. Opening each mailbox applies `14_postmaster` once. It adds nullable SMTP sender and original byte count to emails, a configuration row, execution history and external attempt reservations. Existing folders keep their IDs. Existing messages stay in place. The migration neither scans old mail nor sends anything. No change to Wrangler v1/v2 or the administrative database.

Use **Settings → Mailboxes**, select the address and scroll to Folders or Rules. Reader can see folders. Member can also move mail, including between Inbox and Spam. Owner can manage folders, rules, sender lists, automatic replies, previews, manual runs and history. An instance administrator needs an explicit mailbox grant. Deployment operators control the Worker policies below.

Settings belong to the mailbox. Revoking the original author's grant leaves automation in force. Review it at every handover. Removing the mailbox clears the configuration, reservations and log during the existing purge. Changes to identities and policies take effect at the next checks. A dispatched send cannot be recalled.

## Organization

Create folders from the sidebar or mailbox settings. Only empty custom folders without references, even from disabled rules, can be removed. Move messages and change those rules first. Names use a single namespace per mailbox, limited to 80 characters and 256 folders including built-ins. Nesting would require replacing the unique-name constraint and resolving legacy name searches. New IDs are UUIDs. Starred remains virtual. Moving changes the folder reference and leaves MIME, attachments and conversation IDs in place. Move to Spam for junk and Inbox to restore it.

## Rule processing

The Worker resolves the SMTP envelope and stages original MIME and attachments in R2. SQLite inserts the message, evaluates enabled rules and commits local changes and external reservations together. An exception rolls back this transaction. The handler then attempts storage without rules and records a failure where possible. Storage errors can still prevent acceptance. Only unread mail left in Inbox qualifies for ordinary arrival notifications. Imports skip automatic processing.

- Save rules together with sender lists and vacation settings. The backend validates typed JSON and checks the mailbox configuration revision. A competing save returns 409. Preserve pending edits separately before discarding and reopening a stale editor. Each rule has a UUID, timestamps and revision.
- The request limit is 128 KiB, with up to 32 rules, 12 conditions and 8 actions per rule. Each list accepts 256 exact addresses or domains. Rules support all or any. Stop applies after the matching rule. Rules see the original fields in list order. The last folder, read and star assignments win independently. No rule permanently deletes mail.
- Conditions cover SMTP sender and original recipient, From address and domain, To, Cc, either To or Cc, Reply-To, subject, body, custom header, raw byte count, attachment presence, filename and MIME type. Bcc routing uses the envelope. Missing historical SMTP data remains unknown. Comparisons trim, normalize Unicode to NFC and lowercase. Domains match literally. No plus-address rewriting. Text supports equality, containment, prefix, suffix, existence and absence. Negative equality and containment require no matching value. Size uses numeric comparisons. Attachments support presence tests. No user scripts or regular expressions.
- Body matching uses the first 65,536 characters of the stored body with tags removed, common entities decoded and whitespace collapsed. External bodies use only the stored snippet. No remote loading. Address header parsing uses up to 8,192 characters per field. HTML extraction is approximate. Authentication-Results and SPF, DKIM or DMARC claims remain untrusted. No independent trusted classification signal was established.
- Move, archive, trash, spam, restore to Inbox, read, unread, star and unstar are local. Lists use the declared From. A safe match exempts the sender from the blocked list, even if a domain is blocked. Rules can still classify safe senders as spam. An effective block forces Spam after all rules. Lists never change rendering or authentication protections. Later manual classification takes precedence. This is manual and rule-based junk management.
- Owners can block or allow a sender from the move menu. Use **Apply local rules** on selected rows or preview a folder with one saved enabled rule or all enabled rules. Manual runs process ten messages per request in SQLite row order, skipping Sent and Drafts. Selection uses explicit message IDs. Folder runs require confirmation per batch. Preview writes no history or mail. Neither mode executes external effects, vacation or sender lists. Batches use live data and a row cursor. After interruption preview again before applying further changes.

## External effects

Both are off initially. Configure these optional Worker variables only after reviewing every mailbox and verifying the destinations, binding restrictions and authorized sending domains.

| Variable | Value |
| --- | --- |
| `FORWARD_RECIPIENTS` | Comma-separated exact external addresses allowed for all mailbox Owners |
| `AUTO_REPLIES` | String `true` to permit rule replies and vacation messages |

Removing a variable blocks the corresponding effect under that configuration. A policy change does not delete stored rules. Check dormant rules before restoring permission. Disable or remove unavailable actions before saving. The active sending identity is checked again against the mailbox registry before dispatch. Alias allocation alone cannot authorize a sender.

**Forward copy** submits new plain text through [Email Service](https://developers.cloudflare.com/email-service/configuration/send-bindings/) from the selected identity, with the original From in the body and a prefixed subject. It uses plain MIME text or simplified HTML text. Up to 32 files totaling 8 MiB are included as ordinary attachments, including inline parts. Oversized content (256,000 characters) and missing files prevent submission. It does not redirect the original SMTP transaction or use [Email Routing forward](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/). Confirm plan and destination restrictions separately.

**Automatic replies** run on receipt even when the app is closed. Set the subject, plain text, active identity, optional start inclusive and end exclusive in browser local time, and a 1–90 day interval. A rule reply uses its own text and interval. The first reserved rule reply takes priority over vacation. Both share per-recipient reservation history. No replies to blind deliveries or when the envelope sender differs from From. Only the envelope sender is targeted.

Final Spam and Trash, automated and list markers, reported delivery failures, empty envelope senders, common bounce addresses and local From domains suppress external effects. A local destination is never used. Copies and replies set [Auto-Submitted](https://developers.cloudflare.com/email-service/reference/headers/) and a loop marker. Spoofing and intermediaries that change MIME or strip markers remain risks. Leave automation disabled where that risk is unacceptable.

## History and recovery

Owner history shows 50 rows per page, retaining 2,000 events per mailbox. It includes matching actions, skips, settings saves with the internal actor ID, errors and submission results. Details include a diagnostic identifier. It is separate from the instance audit. No body, file data or credentials are copied into history.

One copy and one reply at most are reserved per message, with 50 reservations per rolling day per mailbox. The key includes the original MIME digest, operation and destination. Reservations, including unsuccessful ones, count toward throttling and expire on subsequent reservation checks after 90 days. Identical MIME is already deduplicated while stored. Altered MIME or later delivery outside retention can count as new.

The Worker uses its execution context to finish submission after local storage. The attempt starts uncertain. Provider receipts record acceptance, known refusals record rejection and lost confirmations stay uncertain. Preparation errors and changed authorization are recorded separately. No automatic resend or general queue. An interrupted Worker can leave an unsubmitted reservation uncertain. Verify provider records before manual follow-up. There is no atomic commit across R2, SQLite and the external service, or guarantee of exactly-once delivery.

The editor draws on [Thunderbird filters](https://support.mozilla.org/en-US/kb/organize-your-messages-using-filters) and [Outlook rules](https://support.microsoft.com/en-us/outlook/mail/manage-email-messages-by-using-rules-in-outlook). [Sieve](https://www.rfc-editor.org/rfc/rfc5228), [Vacation](https://www.rfc-editor.org/rfc/rfc5230) and [RFC 3834](https://www.rfc-editor.org/rfc/rfc3834) informed the design. No Sieve interpreter or protocol conformance is claimed.
