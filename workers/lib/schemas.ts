// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { z } from "zod";
import { MAX_ATTACHMENTS, MAX_BODY_BYTES, MAX_COMPOSE_BYTES } from "../../shared/mail-limits";

export const boundedText = z.string().max(MAX_BODY_BYTES).refine((value) => new TextEncoder().encode(value).length <= MAX_BODY_BYTES);
export const DraftIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const AttachmentSchema = z.object({
	content: z.string().max(MAX_COMPOSE_BYTES).regex(/^[A-Za-z0-9+/]*={0,2}$/).refine((value) => value.length % 4 === 0),
	filename: z.string().min(1).max(255),
	type: z.string().max(127).regex(/^[\w.+-]+\/[\w.+-]+$/),
	disposition: z.enum(["attachment", "inline"]),
	contentId: z.string().max(998).regex(/^[^\r\n]*$/).optional(),
});

// ── TypeScript Interfaces ──────────────────────────────────────────

export interface EmailMetadata {
	id: string;
	subject: string;
	sender: string;
	recipient: string;
	cc?: string | null;
	bcc?: string | null;
	date: string;
	read: boolean;
	starred: boolean;
	in_reply_to?: string | null;
	email_references?: string | null;
	thread_id?: string | null;
	folder_id?: string | null;
	snippet?: string | null;
}

export interface EmailFull extends EmailMetadata {
	body?: string | null;
	message_id?: string | null;
	raw_headers?: string | null;
	attachments?: AttachmentInfo[];
}

export interface AttachmentInfo {
	id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string | null;
	disposition?: string | null;
}

// ── Zod Schemas ────────────────────────────────────────────────────

const AddressSchema = z.union([
	z.string().max(254).email(),
	z.object({ email: z.string().max(254).email(), name: z.string().max(200).regex(/^[^\r\n\0]*$/) }),
]);
const RecipientFieldSchema = z.union([AddressSchema, z.array(AddressSchema).min(1).max(50)]);

export const ErrorResponseSchema = z.object({
	error: z.string(),
});

export const SendingIdentityId = z.union([z.literal("primary"), z.string().uuid()]);

export const SendEmailRequestSchema = z
	.object({
		to: RecipientFieldSchema,
		cc: RecipientFieldSchema.optional(),
		bcc: RecipientFieldSchema.optional(),
		from: z.union([
			z.string().email(),
			z.object({ email: z.string().email(), name: z.string().max(998).regex(/^[^\r\n]*$/) }),
		]),
		subject: z.string().max(998).regex(/^[^\r\n]*$/),
		html: boundedText.optional(),
		text: boundedText.optional(),
		attachments: z.array(AttachmentSchema).max(MAX_ATTACHMENTS).optional(),
		in_reply_to: z.string().max(998).regex(/^[^\r\n<>]*$/).optional(),
		references: z.array(z.string().max(998).regex(/^[^\r\n<>]*$/)).max(50).optional(),
		thread_id: z.string().max(998).optional(),
		send_at: z.number().int().positive().optional(),
		undo_seconds: z.union([z.literal(5),z.literal(10),z.literal(20),z.literal(30)]).optional(),
		request_id: z.string().min(1).max(128).optional(),
		draft_id: DraftIdSchema.optional(),
		draft_revision: z.number().int().nonnegative().optional(),
		identity_id: SendingIdentityId.optional(),
	})
	.refine((data) => data.html || data.text || data.attachments?.length || data.draft_id, {
		message: "Either 'html' or 'text' must be provided",
	});

export const SendEmailResponseSchema = z.object({
	id: z.string(),
	status: z.string(),
});
