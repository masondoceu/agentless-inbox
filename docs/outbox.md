# Outbox Edition - v107-indev.1

## Sending

Use **Send later** next to Send for a suggestion or a custom date. The picker uses the browser time zone shown in the dialog. Custom times must round-trip to the same local minute. The picker rejects daylight saving gaps and repeated local minutes. The request carries a UTC instant in milliseconds. Changing zones later changes the displayed time only. The maximum horizon is 366 days.

**Settings > General > Compose and reply > Undo Send** stores a delay of 5, 10, 20 or 30 seconds per signed-in user in that browser profile. The default is Off. An explicit schedule replaces the delay. Undo cancels a pending submission. Once the sender claims it, recall is unavailable. After a reload, open Outbox to check whether cancellation is still available. A lost response to a cancellation requires checking the current state.

Scheduled shows future scheduled work. Outbox shows waiting, processing, failed and uncertain work. Both are SQLite views in the application, without message copies. Select the subject to read the linked draft. Edit draft cancels the previous schedule first, advances the draft revision and opens the saved draft. If the editor fails to load, reopen it in Drafts. Closing the editor does not reinstate the cancelled schedule. The scheduling commands check the version displayed in the list. Send now makes the job due for the next alarm.

## Storage and transitions

Mailbox migration `16_outbox` adds `outbox`, `submission_history`, the Snoozed system folder, an indexed wake time and a trigger clearing it on moves. Keep the existing namespaces, R2 bucket, administrative schema 1 and Wrangler migrations v1 and v2. No backfill or replay of send_attempts, rule_effects or old drafts. Upgrade the Worker and UI together. Before rollback, cancel pending schedules and check remaining uncertain submissions. Earlier Workers do not honor these locks or deadlines.

The mailbox DO serializes changes. The queue stores the actor, identity, draft ID and revision, request key, version, time, state and attempt count. Deferred mail requires a saved draft. Its validated submission plan freezes addresses including Bcc, body, sender, Reply-To and threading. The draft stays in Drafts, locked against changes, removal and moves. Attachments remain under the draft's existing keys until submission. The sender stages the Sent attachments using the existing cleanup protocol. Confirmed mailbox removal purges local jobs along with messages and queues cleanup. Check pending work before removing a mailbox.

| State | Meaning and recovery |
|---|---|
| Waiting / Scheduled | Persistent. Cancel, reschedule or send now before the transactional claim. |
| Preparing | The claim reserves capacity in send_attempts, assigns a unique token and records the attempt. An expired preparation cannot pass the submission gate with the stale token. |
| Submitting | Durable marker written before calling the provider. No cancellation. A lost result or expired lease becomes uncertain. |
| Accepted | A real provider receipt is recorded before committing Sent. Acceptance does not confirm delivery. |
| Failed | Known refusal, invalidated access or preparation failure. A deferred job can be reviewed, cancelled or explicitly retried. Immediate rejection returns to normal draft editing. |
| Uncertain | No automatic or direct retry. Check the provider records before considering a separate copy. |
| Cancelled | The old job cannot be dispatched. The draft and its attachments remain available. |

Immediate submissions use the same claim and receipt path synchronously. They have no automatic retries. The UI saves first. Legacy API requests without a saved draft do not provide a recoverable draft link or a replayable payload. A provider call and local storage cannot commit atomically. If recording acceptance fails, the durable submission marker protects against automatic resubmission. If only Sent fails after a receipt was saved, reconcile the receipt and retained draft manually. There is no automatic Sent repair.

## Alarm and limits

The existing [Durable Object alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) handles staged-object cleanup, mailbox removal recovery, wakes and outgoing work. A nearer deadline takes priority. Each pass handles up to 100 wakes, 3 due jobs and 500 cleanup keys. Repeated invocations check the persisted state. The browser can be closed. Alarms can be late. Work over 24 hours past its current due time requires review. Preparation and submission leases last ten minutes. For deferred work, preparation exceptions before the provider call and explicit provider rate refusals allow up to three attempts total with delays of one and four minutes. Unknown network outcomes never qualify. A mailbox quota failure requires manual review.

Limits per mailbox are 100 active jobs including failed deferred jobs, 256 MiB of accounted plans and draft attachments, and 1,800,000 bytes per serialized deferred plan. The list returns up to 200 entries, prioritizing active deadlines. The shared rolling counters reserve at claim time, once per attempt, with 20 per hour, 100 per day and an automatic ceiling of 50 per day. Confirmed manual refusals release the reservation. Other mailboxes and applications can consume the same provider quota. There is no installation-wide counter or transaction across DOs.

[Postmaster](postmaster.md) retains its independent MIME digest reservations and policy checks. Both paths use the existing rate check, rejection classification and provider receipt contract. Automations remain mailbox-owned, without the user's delay, scheduling or manual retry controls. FORWARD_RECIPIENTS and AUTO_REPLIES stay off by default.

## Authority

Reader can see shared drafts, attachments and job summaries. Member can create jobs and manage their own pending work. Owner additionally can cancel another member's job. To take over, cancel and review the restored draft before submitting under a new responsible user. Instance administration alone grants no mailbox access. The Worker checks mailbox access and the sender rechecks actor, domain, mailbox existence and active sending identity before dispatch. An unavailable identity or revoked author blocks sending. Revocation after the last check cannot retract an external call already underway.

## Snooze

Snooze is shared across the mailbox. Use the reading panel for one message or the Inbox selection toolbar for visible conversations. The same picker changes the deadline in Snoozed. Unsnooze moves back to Inbox. The existing row changes folder without replacing the message, MIME, thread, flags or files. Snoozing removes the original arrival signal. Returning updates counts without a new notification or another run of arrival rules. A new reply is processed independently. Explicit moves, including Archive, Spam, Trash and manual rule moves, clear the wake time. Permanent deletion removes the deadline with the message.
