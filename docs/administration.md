# Identity and administration

## Initial setup

Set `SOURCE_URL` to the public HTTPS location of the corresponding source for this build. Check the [distribution requirements](licensing.md) before inviting users.

1. Configure the Cloudflare Access application protecting the Worker. Set `TEAM_DOMAIN` to the HTTPS Access team URL and `POLICY_AUD` to the application's audience. The Worker validates the signed application JWT, including issuer, audience and expiry. [Cloudflare JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
2. Obtain the `sub` claim of the intended administrator's Access application identity using the operator's own authenticated session. Inspect it locally. Use the subject rather than copying the whole JWT into the Worker configuration. Set `BOOTSTRAP_ADMIN_SUB` to that exact subject and sign in as that user. [Cloudflare application token claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
3. After the initial administrator signs in, clear the bootstrap setting. The registry records a one-time bootstrap marker in the same transaction as the first grant. Restarts and changes to the configuration leave the recorded role intact. An administrator can add a second administrator under **Settings → Administration → Users**.
4. Have each intended user sign in through Access once. They appear as Pending. An administrator activates them and assigns permissions under **Administration → Mailboxes**. Creating a mailbox can include an explicit owner. A mailbox without an owner remains available to assign later and can still receive mail.

The registry associates an internal ID with the pair of verified claims `iss` and `sub`. Email and display name are profile data. If Access issues a different subject after removing and re-adding a user, approve the new record and explicitly reassign its grants. Tokens lacking a human subject and email, including service tokens without a subject, are refused. The registry protects the last active administrator from internal deactivation or demotion. Maintain a second reachable administrator when making changes to external Access policies.

## Permissions

| Operation | Reader | Member | Owner | Instance administrator without a mailbox grant |
| --- | --- | --- | --- | --- |
| Read folders, messages, drafts, conversations and headers | Yes | Yes | Yes | — |
| Search, All Inboxes, counters and incoming activity | Yes | Yes | Yes | — |
| Download attachments, CID images and original MIME | Yes | Yes | Yes | — |
| Read and export contacts and read recipient suggestions | Yes | Yes | Yes | — |
| Compose, save drafts, send, reply and forward | — | Yes | Yes | — |
| Import mail, change read/star state, move, mark as spam or delete mail | — | Yes | Yes | — |
| Create, change, import or remove contacts | — | Yes | Yes | — |
| Read mailbox settings, aliases and available identities | Yes | Yes | Yes | Aliases and directory only |
| Change the account, primary signature and sending identities | — | — | Yes | — |
| Grant or revoke access to the mailbox | — | — | Yes | Yes, explicitly |
| Remove the mailbox | — | — | Yes | Yes, explicitly |
| Allocate, change or remove incoming aliases | — | — | — | Yes |
| Manage folders, rules, lists, automatic replies and execution history | — | — | Yes | — |
| Approve users, change administrative roles and read the audit log | — | — | — | Yes |

Roles combine when an administrator receives an explicit mailbox grant. The admin catalog shows addresses and access counts. Read state, stars, folders, contacts, sent messages and server-side drafts are shared by everyone with a mailbox grant. Browser draft journals and temporary files are separate by authenticated user and mailbox. Reader use leaves persisted message state unchanged.

Role changes use a mailbox permission revision to detect competing edits. Revocation applies on subsequent authorization checks. The browser rechecks the session on focus, reconnect and a periodic poll, and discards the old in-memory view when the user or their access revision changes. A different user starts from the mailbox directory. Sensitive API reads check the access revision again before returning a successful response. Unified cursors are scoped to the same principal and revision. A batch checks write access for each mailbox at dispatch. The final check cannot cancel a response already streaming or an operation already dispatched. A completed operation or mail accepted by the provider remains completed. This mechanism cannot retract copies previously exported or shown.

## Upgrade from v106-indev.2

Keep both DO namespaces and the existing bucket. Read [Outbox](outbox.md) before upgrading or rolling back. Mailbox migration 16 adds durable jobs and shared wake times. Owners may cancel pending sends by others. Recheck pending work before removing accounts or mailboxes.

## Upgrade from v106-indev.1

Keep all namespaces and update the client and Worker together. The mailbox opens with migration `15_rule_receipts`. Old attempts keep their status without a fabricated receipt. Review automations before enabling them and after ownership changes. Manual and automatic attempts now share the mailbox's sending budget. [Rules and recovery](postmaster.md)

## Upgrade from v105-indev.2

Review the [Postmaster migration and deployment policies](postmaster.md). Automatic sending is disabled by default. Keep the previous namespaces and bucket.

## Upgrade from v105-indev.1

Keep the existing IDENTITY and MAILBOX namespaces and R2 bucket. There is no new migration. Update the client and Worker together. Clients must include the current settings ETag when saving the account and the draft revision when editing, sending or directly discarding an existing draft. List-level bulk operations still apply to the selected messages in their current state. Reopen stale editors on a conflict.

Review existing alias and sender assignments before enabling delivery. From indev.2 onward, disabling, renaming or removing an alias disables its sending identity. Restoring the alias requires an Owner to enable that sender explicitly. To use a different sender address, create a separate identity. Review identities already reallocated under indev.1 manually, since the old state cannot establish what the operator intended.

## Upgrade from v100 through v104

1. Record the existing mailbox and alias configuration and retain backups of your existing R2 bucket and mailbox Durable Object data. Deploy the updated Worker with the same R2 bucket and mailbox namespace. The Wrangler `v2` migration adds the separate `IDENTITY` namespace alongside the existing `v1`.
2. Bootstrap the configured administrator. In **Settings → Administration → Mailboxes**, select an unassigned mailbox and grant Owner to a specific active user. Add Reader and Member grants as needed. An administrator can explicitly grant themselves a role when they are also the intended reader or owner. Previously authenticated users start without mailbox grants.
3. Check that the expected primary addresses and aliases are receiving mail. The registry imports `EMAIL_ALIASES` on the first alias-dependent operation. The importer uses configured domains, excludes duplicate normalized sources, chained aliases and sources already used by primary addresses. Review imported aliases in Administration. Later edits use the registry. Changes to the old setting do not override it.
4. Confirm an authorized session can read the expected correspondence and an unassigned session cannot. The per-mailbox `13_mail_identity` SQLite migration runs at open. Existing messages, original MIME, attachments, contacts, drafts, signatures and send attempts stay in place. Old envelopes that were never recorded remain unknown.

The mailbox directory and settings remain in R2. The administration Durable Object stores users, grants, aliases, sending identities and audit events without a second copy of the mailbox directory. A restart before ownership assignment can leave a newly created mailbox unassigned. The administrator can grant its owner using the directory. If an administrative removal is interrupted, the R2 record determines whether the mailbox is still available. Confirmed removal clears grants, identities and sending history before the address can be reused. A delayed completion must still match its original reservation. The mailbox Durable Object retains the v104 recovery and object cleanup process.

IndexedDB drafts from older browser versions lack a user identifier. The new browser client leaves those records out of authenticated recovery. Drafts already saved to the mailbox remain available to people with a grant.

Earlier versions treat successful Access authentication as permission to read every mailbox. Restrict access to trusted operators first if restoring an earlier Worker during recovery.

## Aliases and identities

Administrators allocate aliases under **Administration → Mailboxes**. The destination is a primary mailbox in a configured domain. Configure DNS and the delivery rules separately in Cloudflare; creating an internal alias only changes what the Worker does with a matching envelope recipient it receives. Imports preserve MIME headers. SMTP delivery records the original envelope address for new messages. Repeated copies of the identical MIME in the same mailbox are deduplicated, retaining the envelope of the first recorded delivery. [Email Routing handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)

Owners can create a sending identity for an active alias allocated to their mailbox. Allocating an alias alone does not enable outbound use. Primary identity name and signature come from Account settings. Every sending identity can select a Reply-To and can be enabled or disabled, with an active default selected from the available identities. Other identities have their own signature in the editor. The composer prefers the stored envelope's identity on replies, then the default. Sending checks the selected identity and the authenticated mailbox permission before handing the message to the provider. Cloudflare Email Service still controls outbound domain verification and provider acceptance. [Cloudflare send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/)

## Audit and storage

Administrators can page through the latest 10,000 administrative events. The registry records the actor's internal ID, operation, affected resource, time, result and Worker diagnostic ID where applicable. The built-in alias importer records the actor as `migration`. Primary account writes record a start and outcome with a common request ID because registry SQLite and R2 commit separately. Confirm interrupted changes against current settings. Entries never include JWTs, cookies, correspondence or file contents. The registry records interrupted lifecycle attempts by their started or unconfirmed event. Older events roll off as new events arrive.

Visual preferences are shared by the local browser profile. Recovery journals, notification choices and arrival cursors use user-specific keys. Separate browser profiles are still useful on machines shared by multiple people because anyone with access to the same operating-system account can inspect its browser files.

The account and identity arrangement follows the functional model documented by Thunderbird, and the shared Settings entry point follows the category navigation familiar to Outlook users. [Thunderbird identities](https://support.mozilla.org/en-US/kb/using-identities) - [Outlook account and signature settings](https://support.microsoft.com/en-gb/outlook/mail/how-to-add-and-change-an-email-signature-in-outlook)
