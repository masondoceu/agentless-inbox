// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import type { MailboxDO } from "../durableObject";
import { logFailure } from "./diagnostics";

export interface StoredAttachment {
	id: string;
	email_id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id: string | null;
	disposition: string;
}

export interface UploadAttachment {
	content: string;
	filename: string;
	type: string;
	disposition: "attachment" | "inline";
	contentId?: string;
}

export function attachmentKey(att: { email_id: string; id: string; filename: string }) {
	return `attachments/${att.email_id}/${att.id}/${att.filename}`;
}

export function mimeKey(id: string) { return `messages/${id}/original.eml`; }
export function bodyKey(id: string) { return `messages/${id}/body`; }

export function safeFilename(filename: string) {
	const clean = filename.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]|[\uD800-\uDFFF]/gu, "_").trim();
	return Array.from(clean).slice(0, 180).join("") || "untitled";
}

export function safeImageType(type: string) {
	return /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(type);
}

export async function putAttachment(
	bucket: R2Bucket,
	stub: Pick<MailboxDO, "stageObjects" | "queueObjectCleanup">,
	keys: string[],
	emailId: string,
	file: Omit<StoredAttachment, "id" | "email_id" | "size">,
	bytes: ArrayBuffer | Uint8Array<ArrayBuffer>,
) {
	const attachment = { ...file, id: crypto.randomUUID(), email_id: emailId,
		filename: safeFilename(file.filename), size: bytes.byteLength };
	const key = attachmentKey(attachment);
	keys.push(key);
	await stub.stageObjects([key]);
	await bucket.put(key, bytes);
	return attachment;
}

export async function storeAttachments(
	bucket: R2Bucket,
	stub: Pick<MailboxDO, "stageObjects" | "queueObjectCleanup">,
	keys: string[],
	emailId: string,
	attachments: UploadAttachment[] = [],
) {
	const results: StoredAttachment[] = [];
	for (const att of attachments) {
		const binary = atob(att.content);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
		results.push(await putAttachment(bucket, stub, keys, emailId, {
			filename: att.filename, mimetype: att.type,
			content_id: att.contentId || null, disposition: att.disposition,
		}, bytes));
	}
	return results;
}

export async function cleanStagedObjects(stub: Pick<MailboxDO, "stageObjects" | "queueObjectCleanup">, keys: string[]) {
	if (!keys.length) return;
	try {
		await stub.queueObjectCleanup(keys);
	} catch (error) {
		logFailure("queue-staged-object-cleanup", error);
	}
}
