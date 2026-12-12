// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Context } from "hono";
import { MAX_COMPOSE_BYTES, MAX_RECIPIENTS } from "../../shared/mail-limits";
import { parseRecipients, uniqueRecipients, formatAddress, recipientArray, recipientEmail, type Recipient } from "../../shared/recipients";
import { sendEmail } from "../email-sender";
import { attachmentKey, cleanStagedObjects, storeAttachments, type UploadAttachment } from "../lib/attachments";
import { buildReferencesChain, buildThreadingHeaders, generateMessageId, resolveOriginalEmail } from "../lib/email-helpers";
import { SendEmailRequestSchema } from "../lib/schemas";
import type { EmailFull } from "../lib/schemas";
import type { MailboxContext } from "../lib/mailbox";
import { logFailure } from "../lib/diagnostics";
import { configuredDomains, identityRegistry } from "../identity";
import { canWriteMail } from "../../shared/identity";

type AppContext = Context<MailboxContext>;
export const rejections = new Map([
	["E_DAILY_LIMIT_EXCEEDED", "The provider's daily sending quota was reached."],
	["E_RECIPIENT_PLAN_RESTRICTED", "The provider requires a verified destination address."],
	["E_RECIPIENT_SUPPRESSED", "The provider suppressed a recipient."],
	["E_SENDER_NOT_VERIFIED", "The sender is not verified with the provider."],
	["E_SENDER_DOMAIN_NOT_AVAILABLE", "The sender domain is unavailable for sending."],
	["E_SENDER_DOMAIN_NOT_CONFIGURED", "Email sending is not configured for this domain."],
	["E_EMAIL_SENDING_NOT_READY", "The provider has not finished setting up email sending."],
	["E_RECIPIENT_NOT_ALLOWED", "The provider does not allow this recipient."],
	["E_ACCOUNT_SUSPENDED", "Email sending is suspended for this account."],
	["E_RATE_LIMIT_EXCEEDED", "The provider's sending rate limit was reached."],
	["E_CONTENT_TOO_LARGE", "The provider rejected the message size."],
	["E_TOO_MANY_ATTACHMENTS", "The provider rejected the number of attachments."],
	["E_TOO_MANY_RECIPIENTS", "The provider rejected the number of recipients."],
	["E_VALIDATION_ERROR", "The provider rejected the message format."],
	["E_FIELD_MISSING", "The provider requires a missing message field."],
	["E_HEADER_NOT_ALLOWED", "The provider rejected a message header."],
	["E_HEADER_VALUE_INVALID", "The provider rejected a message header."],
	["E_HEADER_VALUE_TOO_LONG", "The provider rejected the length of a message header."],
]);

function addressCount(field?: Recipient | Recipient[]) {
	return Array.isArray(field) ? field.length : Number(Boolean(field));
}

function addresses(field?: Recipient | Recipient[], names = false) {
	return recipientArray(field).map((item) => !names || typeof item === "string" ? recipientEmail(item) : formatAddress(item)).join(", ");
}

export function asBase64(content: ArrayBuffer) {
	const bytes = new Uint8Array(content);
	let binary = "";
	for (let index = 0; index < bytes.length; index += 8192) binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
	return btoa(binary);
}

function uncertain() {
	return Response.json({
		status: "uncertain",
		error: "Sending could not be confirmed. Check Sent or the provider before sending again.",
	}, {status:502});
}

async function submit(c: AppContext, mode: "new" | "reply" | "forward") {
	const data = SendEmailRequestSchema.parse(await c.req.json());
	const { to, cc, bcc, from: requestedFrom, subject, html, text, draft_id, draft_revision } = data;
	const mailboxId = c.var.mailboxId;
	const stub = c.var.mailboxStub;
	const registry = identityRegistry(c.env);
	const user = c.var.session.id;
	const selected = data.identity_id || "primary";
	const identity = (await registry.identities(user, mailboxId))?.find((entry) => entry.id === selected && entry.active);
	const requestedEmail = (typeof requestedFrom === "string" ? requestedFrom : requestedFrom.email).toLowerCase();
	const domain = identity?.email.split("@").at(-1);
	if (!identity || requestedEmail !== identity.email || !domain || !configuredDomains(c.env).includes(domain)) {
		return c.json({ error: "Sending identity unavailable." }, 400);
	}
	const from =
		identity.name && identity.name !== identity.email ? { email: identity.email, name: identity.name } : identity.email;
	if (addressCount(to) + addressCount(cc) + addressCount(bcc) > MAX_RECIPIENTS) {
		return c.json({ error: "A message can have up to 50 recipients." }, 400);
	}
	const seen = new Set<string>();
	const unique = (field?: Recipient | Recipient[]) =>
		recipientArray(field).filter((item) => {
			const email = recipientEmail(item).toLowerCase();
			if (seen.has(email)) return false;
			seen.add(email);
			return true;
		});
	const recipients = unique(to);
	const copies = unique(cc);
	const blindCopies = unique(bcc);

	const { messageId } = generateMessageId(domain);
	const requestId = data.request_id || draft_id || crypto.randomUUID();
	let originalMsgId = mode === "new" ? data.in_reply_to : undefined;
	let references = mode === "new" ? data.references || [] : [];
	let threadId = mode === "new" ? data.thread_id || originalMsgId || messageId : messageId;
	if (mode !== "new") {
		const original = await stub.getEmail(c.req.param("id")!);
		if (!original) return c.json({ error: "Original email not found." }, 404);
		if (mode === "reply") {
			({ originalMsgId, references, threadId } = buildReferencesChain(
				await resolveOriginalEmail(stub, original as EmailFull),
			));
		}
	}
	references = references.filter((id) => /^[^<>\s]+$/.test(id));
	while (new TextEncoder().encode(references.join(" ")).length + 2 * references.length > 2048) references.shift();

	const plan: SendPlan = {
		mailboxId,
		user,
		selected,
		identity: { email: identity.email, name: identity.name, replyTo: identity.replyTo },
		from,
		data: { ...data, attachments: undefined },
		recipients,
		copies,
		blindCopies,
		messageId,
		requestId,
		originalMsgId,
		references,
		threadId,
		mode,
	};
	const later = data.send_at !== undefined || !!data.undo_seconds;
	if (later && (!draft_id || data.attachments || (data.send_at && data.undo_seconds)))
		return c.json({ error: "Save the draft before scheduling." }, 400);
	if (later && draft_id) {
		const draft = await stub.getEmail(draft_id);
		if (
			!draft ||
			draft.folder_id !== "draft" ||
			draft.draft_revision !== draft_revision ||
			(draft.body || "") !== (html ?? text ?? "") ||
			(subject !== (draft.subject || "") && !(!draft.subject && subject === "(no subject)"))
		)
			return c.json({ error: "Draft changed. Reopen before scheduling." }, 409);
		const fields = [draft.recipient, draft.cc, draft.bcc].map((value) => parseRecipients(value || ""));
		const groups = uniqueRecipients(fields.map((f) => f.addresses));
		if (
			fields.some((f) => f.invalid.length) ||
			[recipients, copies, blindCopies].some(
				(field, i) => addresses(field).toLowerCase() !== addresses(groups[i]).toLowerCase(),
			)
		)
			return c.json({ error: "Draft recipients changed." }, 409);
	}
	const reservation = await stub.reserveSend(plan);
	if (reservation.status === "queued") return c.json({ id: requestId, status: "queued" }, 202);
	if (reservation.status === "sent") return c.json({ id: reservation.id, status: "sent" }, 202);
	if (reservation.status === "uncertain") return uncertain();
	if (reservation.status === "limited") return c.json({ error: reservation.error }, 429);
	if (reservation.status === "conflict")
		return c.json({ error: "Draft or schedule changed. Reopen before sending." }, 409);
	return executeSend(c.env, stub, plan, reservation.token, data.attachments);
}

export type SendPlan = {
	mailboxId: string;
	user: string;
	selected: string;
	identity: { email: string; name: string; replyTo?: string | null };
	from: string | { email: string; name: string };
	data: ReturnType<typeof SendEmailRequestSchema.parse>;
	recipients: Recipient[];
	copies: Recipient[];
	blindCopies: Recipient[];
	messageId: string;
	requestId: string;
	originalMsgId?: string;
	references: string[];
	threadId: string;
	mode: string;
};

export async function executeSend(
	env: AppContext["env"],
	stub: Pick<
		import("../durableObject").MailboxDO,
		| "beginSubmission"
		| "acceptReceipt"
		| "completeSend"
		| "stageObjects"
		| "queueObjectCleanup"
		| "getEmail"
		| "rejectSend"
		| "stopSend"
	>,
	plan: SendPlan,
	token: string,
	uploads?: UploadAttachment[],
) {
	const {
		mailboxId,
		user,
		selected,
		identity,
		from,
		data,
		recipients,
		copies,
		blindCopies,
		messageId,
		requestId,
		originalMsgId,
		references,
		threadId,
	} = plan;
	const { subject, html, text, draft_id, draft_revision } = data;
	const reservation = { token };
	const registry = identityRegistry(env);
	const json = (value: unknown, status: number) => Response.json(value, { status });
	const keys: string[] = [];
	let attachments = uploads;
	let stored;
	try {
		if (!attachments && draft_id) {
			const draft = await stub.getEmail(draft_id);
			if (!draft || draft.draft_revision !== draft_revision || draft.folder_id !== "draft") {
				await stub.rejectSend(requestId, reservation.token, keys);
				return json({ error: "Draft not found." }, 409);
			}
			attachments = [];
			if (draft.attachments.reduce((size, file) => size + Math.ceil(file.size / 3) * 4, 0) > MAX_COMPOSE_BYTES) {
				await stub.rejectSend(requestId, reservation.token, keys);
				return json({ error: "Attachments are too large." }, 413);
			}
			for (const file of draft.attachments) {
				const object = await env.BUCKET.get(attachmentKey(file));
				if (!object || object.size !== file.size) throw new Error("Draft attachment unavailable");
				const attachment: UploadAttachment = {
					filename: file.filename,
					type: file.mimetype,
					content: asBase64(await object.arrayBuffer()),
					disposition: file.disposition === "inline" ? "inline" : "attachment",
					contentId: file.content_id || undefined,
				};
				attachments.push(attachment);
			}
		}
		// deixa margem para headers, transfer encoding e delimitadores do provedor
		const total =
			new TextEncoder().encode((html || "") + (text || "")).length * 3 +
			(attachments || []).reduce((size, file) => size + Math.ceil((file.content.length * 78) / 76) + 1000, 0);
		if (total > MAX_COMPOSE_BYTES) {
			await stub.rejectSend(requestId, reservation.token, keys);
			return json({ error: "Message and attachments are too large." }, 413);
		}
		stored = await storeAttachments(env.BUCKET, stub, keys, messageId, attachments);
		const current = (await registry.identities(user, mailboxId))?.find(
			(entry) => entry.id === selected && entry.active,
		);
		if (
			!configuredDomains(env).includes(identity.email.split("@")[1]) ||
			!(await env.BUCKET.head("mailboxes/" + mailboxId + ".json")) ||
			!canWriteMail((await registry.role(user, mailboxId)) ?? undefined) ||
			!current ||
			current.email !== identity.email ||
			current.name !== identity.name ||
			current.replyTo !== identity.replyTo
		) {
			await stub.rejectSend(requestId, reservation.token, keys);
			return json({ error: "Sending access or identity changed. The message was not sent.", status: "not_sent" }, 409);
		}
	} catch (error) {
		logFailure("prepare-outgoing-email", error, token);
		await stub.rejectSend(requestId, reservation.token, keys, "preparation");
		return json({ error: "Could not prepare the message. It was not sent.", status: "not_sent" }, 500);
	}

	let providerId;
	try {
		if (!(await stub.beginSubmission(requestId, reservation.token))) return uncertain();
		const result = await sendEmail(env.EMAIL, {
			to: recipients,
			cc: copies.length ? copies : undefined,
			bcc: blindCopies.length ? blindCopies : undefined,
			from,
			subject,
			html,
			text,
			attachments,
			replyTo: identity.replyTo || undefined,
			headers: originalMsgId ? buildThreadingHeaders(originalMsgId, references) : undefined,
		});
		providerId = result.messageId.replace(/^<|>$/g, "");
		if (!providerId) throw new Error("Invalid receipt");
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
		const rejection = rejections.get(code);
		if (rejection) {
			await stub.rejectSend(requestId, reservation.token, keys, rejection, code === "E_RATE_LIMIT_EXCEEDED");
			return json({ status: "rejected", error: rejection }, 422);
		}
		await cleanStagedObjects(stub, keys);
		await stub.stopSend(requestId, reservation.token).catch(() => {});
		return uncertain();
	}

	const date = new Date().toISOString();
	const rawHeaders = [
		{ key: "From", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
		...(identity.replyTo ? [{ key: "Reply-To", value: identity.replyTo }] : []),
		{ key: "To", value: addresses(recipients, true) },
		...(copies.length ? [{ key: "Cc", value: addresses(copies, true) }] : []),
		...(blindCopies.length ? [{ key: "Bcc", value: addresses(blindCopies, true) }] : []),
		{ key: "Subject", value: subject },
		{ key: "Date", value: date },
		{ key: "Message-ID", value: `<${providerId}>` },
		...Object.entries(originalMsgId ? buildThreadingHeaders(originalMsgId, references) : {}).map(([key, value]) => ({
			key,
			value,
		})),
	];
	try {
		await stub.acceptReceipt(requestId, reservation.token, providerId);
		await stub.completeSend(
			requestId,
			reservation.token,
			draft_id ?? null,
			draft_revision,
			{
				id: messageId,
				subject,
				sender: identity.email,
				recipient: addresses(recipients).toLowerCase(),
				identity_id: selected,
				cc: addresses(copies).toLowerCase() || null,
				bcc: addresses(blindCopies).toLowerCase() || null,
				date,
				body: html || text || "",
				in_reply_to: originalMsgId,
				thread_id: threadId,
				email_references: references.length ? JSON.stringify(references) : null,
				message_id: providerId,
				raw_headers: JSON.stringify(rawHeaders),
			},
			stored,
		);
	} catch (error) {
		logFailure("record-accepted-email", error, token);
		await stub.stopSend(requestId, reservation.token).catch(() => {});
		return json(
			{ status: "accepted", error: "The provider accepted the email, but Sent could not be updated. Do not resend." },
			502,
		);
	}
	return json({ id: messageId, status: "sent" }, 202);
}

export const handleSendEmail = (c: AppContext) => submit(c, "new");
export const handleReplyEmail = (c: AppContext) => submit(c, "reply");
export const handleForwardEmail = (c: AppContext) => submit(c, "forward");
