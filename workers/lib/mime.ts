import { dispatch } from "./automatic";
import { MAX_RULE_BODY, plain } from "../durableObject/postmaster";
import PostalMime from "postal-mime";
import { MAX_BODY_BYTES, MAX_MIME_BYTES } from "../../shared/mail-limits";
import { Folders } from "../../shared/folders";
import type { Env } from "../types";
import { identityRegistry } from "../identity";
import { validMailboxId } from "./mailbox";
import { bodyKey, cleanStagedObjects, mimeKey, putAttachment, type StoredAttachment } from "./attachments";

export async function readMime(stream: ReadableStream<Uint8Array> | null, size?: number) {
	if (!stream || (size !== undefined && (!Number.isInteger(size) || size <= 0 || size > MAX_MIME_BYTES))) return null;
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	let length = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > (size ?? MAX_MIME_BYTES)) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (!length || (size !== undefined && length !== size)) return null;
	const data = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return data;
}

function originalHeaders(bytes: Uint8Array) {
	const prefix = new TextDecoder().decode(bytes.subarray(0, 128 * 1024));
	const boundary = /\r?\n\r?\n/.exec(prefix);
	return boundary ? prefix.slice(0, boundary.index) : null;
}

export class InvalidMime extends Error {}

function messageIds(value?: string) {
	return (value?.match(/<[^>]+>|[^<>\s]+/g) || []).map((id) => id.replace(/^<|>$/g, "")).filter((id) => id.length <= 998).slice(-50);
}

function addresses(items: { address?: string }[] | undefined) {
	return items?.flatMap((item) => item.address ? [item.address.toLowerCase()] : []).join(", ").slice(0, 16_384) || "";
}

export async function ingestMime(bytes: Uint8Array<ArrayBuffer>, mailboxId: string, env: Env, envelope: string | null, smtpSender = "", ctx?: ExecutionContext) {
	const headers = originalHeaders(bytes);
	if (!/^[\w-]+:/m.test(headers || "")) throw new InvalidMime();
	const parsed = await new PostalMime({ maxNestingDepth: 20, maxHeadersSize: 128 * 1024 }).parse(bytes.buffer).catch(() => {
		throw new InvalidMime();
	});
	if (parsed.attachments.length > 100) throw new InvalidMime();
	const stub = env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));
	const hash = envelope ? await crypto.subtle.digest("SHA-256", bytes) : null;
	const ingestKey = hash ? Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("") : null;
	if (ingestKey && await stub.hasIngested(ingestKey)) return null;

	const id = crypto.randomUUID();
	const ids = messageIds(parsed.references);
	const inReplyTo = messageIds(parsed.inReplyTo)[0] || null;
	const references = [...(inReplyTo ? [inReplyTo] : []), ...[...ids].reverse()];
	const subject = (parsed.subject || "").slice(0, 998);
	const sender = (parsed.from?.address || "").toLowerCase().slice(0, 998);
	const threadId = await stub.findReferencedThread(references)
		|| (references.length ? ids[0] || inReplyTo : await stub.findThreadBySubject(subject, sender || undefined))
		|| id;
	const body = parsed.html || (parsed.text ? `<div>${parsed.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>")}</div>` : "");
	const externalBody = body.length > MAX_BODY_BYTES / 4 && new TextEncoder().encode(body).length > MAX_BODY_BYTES;
	const keys = [mimeKey(id)];
	const attachments: StoredAttachment[] = [];
	try {
		if (externalBody) keys.push(bodyKey(id));
		await stub.stageObjects(keys);
		await env.BUCKET.put(keys[0], bytes);
		if (externalBody) {
			await env.BUCKET.put(bodyKey(id), body);
		}
		for (const att of parsed.attachments) {
			const content = typeof att.content === "string" ? new TextEncoder().encode(att.content) :
				att.content instanceof Uint8Array ? Uint8Array.from(att.content) : att.content;
			attachments.push(await putAttachment(env.BUCKET, stub, keys, id, {
				filename: att.filename || "untitled", mimetype: att.mimeType,
				content_id: att.contentId || null, disposition: att.disposition || "attachment",
			}, content));
		}
		const inserted = await stub.createEmail(Folders.INBOX, {
			id, subject, sender, smtp_sender: envelope ? smtpSender : null, raw_size: bytes.byteLength, recipient: addresses(parsed.to) || envelope || mailboxId,
			cc: addresses(parsed.cc) || null, bcc: addresses(parsed.bcc) || null,
			date: new Date().toISOString(), body: externalBody ? body.slice(0, 300) : body,
			in_reply_to: inReplyTo, email_references: ids.length ? JSON.stringify(ids) : null,
			thread_id: threadId, message_id: messageIds(parsed.messageId)[0] || null,
			raw_headers: headers, external_body: Number(externalBody), has_original: 1, ingest_key: ingestKey, envelope_to: envelope,
		}, attachments, externalBody && body.length<=MAX_RULE_BODY && new TextEncoder().encode(body).length<=MAX_RULE_BODY ? body : undefined);
		if (inserted) {
			const deliver = async () => {
				for (const job of inserted) {
					try {
						await dispatch(env,mailboxId,id,smtpSender,job,subject,sender,parsed.text || (body.length > 256000 ? body : plain(body,256000)),attachments);
					} catch { console.error("Automation result unavailable",job.token); }
				}
			};
			if (inserted.length && ctx) ctx.waitUntil(deliver());
			else await deliver();
			return id;
		}
		await cleanStagedObjects(stub, keys);
		return null;
	} catch (error) {
		await cleanStagedObjects(stub, keys);
		throw error;
	}
}

type InboundEvent = Pick<ForwardableEmailMessage, "from" | "to" | "raw" | "rawSize" | "setReject">;

export async function receiveEmail(event: InboundEvent, env: Env, ctx?: ExecutionContext) {
	const envelope = event.to.trim().toLowerCase();
	const addresses = (env.EMAIL_ADDRESSES as string[]).map((address) => address.toLowerCase());
	const target = validMailboxId(envelope) ? await identityRegistry(env).routeInbound(envelope) : null;
	if (!target || (addresses.length && !addresses.includes(target)) || !(await env.BUCKET.head(`mailboxes/${target}.json`))) {
		event.setReject("Mailbox unavailable");
		return;
	}
	const bytes = await readMime(event.raw, event.rawSize);
	if (!bytes) {
		event.setReject("Invalid or oversized email");
		return;
	}
	try { await ingestMime(bytes, target, env, envelope, (event.from || "").trim().toLowerCase(), ctx); }
	catch (error) {
		if (error instanceof InvalidMime) event.setReject("Invalid or oversized email.");
		else throw error;
	}
}
