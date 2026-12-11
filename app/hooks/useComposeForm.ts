// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	buildQuotedReplyBlock,
	changeSignature,
	escapeHtml,
	formatComposeDate,
	getSignatureBlock,
	htmlToPlainText,
	splitEmailList,
	stripHtml,
} from "~/lib/utils";
import { useForwardEmail, useReplyToEmail, useSaveDraft, useSendEmail } from "~/queries/emails";
import { useQueryClient } from "@tanstack/react-query";
import { MAX_ATTACHMENTS, MAX_COMPOSE_BYTES, MAX_RECIPIENTS, encodedAttachmentSize } from "shared/mail-limits";
import { parseRecipients, uniqueRecipients } from "shared/recipients";
import { draftFiles, emailReferences, encodeFile, forgetDraft, rememberDraft, type ComposeFields, type ComposeFile, type DraftSnapshot } from "~/lib/compose-drafts";
import api, { ApiError } from "~/services/api";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";

function appendUniqueAddress(
	addresses: string[],
	seen: Set<string>,
	address: string,
	exclude?: string,
) {
	const trimmed = address.trim();
	if (!trimmed) return;

	const normalized = trimmed.toLowerCase();
	if (normalized === exclude || seen.has(normalized)) return;

	seen.add(normalized);
	addresses.push(trimmed);
}

const EMPTY_FIELDS: ComposeFields = {
	to: "",
	cc: "",
	bcc: "",
	showCcBcc: false,
	subject: "",
	body: "",
};

function getPrefixedSubject(subject: string, prefix: "Re" | "Fwd") {
	const expectedPrefix = `${prefix}: `;
	return subject.startsWith(expectedPrefix)
		? subject
		: `${expectedPrefix}${subject}`;
}

function buildForwardBody(
	original: NonNullable<ReturnType<typeof useUIStore.getState>["composeOptions"]["originalEmail"]>,
	sigBlock: string,
) {
	const safeSender = escapeHtml(original.sender);
	const safeSubject = escapeHtml(original.subject);
	const safeBody = escapeHtml(stripHtml(original.body || "")).replace(/\n/g, "<br>");

	return `<p><br></p>${sigBlock ? `${sigBlock}<br>` : ""}<div style="border: 1px solid #ddd; padding: 1em; background-color: #f9f9f9; margin: 1em 0;"><strong>Forwarded message:</strong><br><strong>From:</strong> ${safeSender}<br><strong>Date:</strong> ${formatComposeDate(original.date)}<br><strong>Subject:</strong> ${safeSubject}<br><br>${safeBody}</div>`;
}

function buildReplyAllFields(
	original: NonNullable<ReturnType<typeof useUIStore.getState>["composeOptions"]["originalEmail"]>,
	selfAddress?: string,
) {
	const toRecipients: string[] = [];
	const toSeen = new Set<string>();
	appendUniqueAddress(toRecipients, toSeen, original.sender, selfAddress);

	for (const recipient of splitEmailList(original.recipient)) {
		appendUniqueAddress(toRecipients, toSeen, recipient, selfAddress);
	}

	const ccRecipients: string[] = [];
	const ccSeen = new Set<string>();
	for (const recipient of splitEmailList(original.cc)) {
		const normalized = recipient.toLowerCase();
		if (
			normalized === selfAddress ||
			toSeen.has(normalized) ||
			ccSeen.has(normalized)
		) {
			continue;
		}
		ccSeen.add(normalized);
		ccRecipients.push(recipient);
	}

	return {
		to: toRecipients.join(", "),
		cc: ccRecipients.join(", "),
		showCcBcc: ccRecipients.length > 0,
	};
}

function buildInitialComposeFields(
	composeOptions: ReturnType<typeof useUIStore.getState>["composeOptions"],
	mailboxEmail: string | undefined,
	sigBlock: string,
): ComposeFields {
	const { draftEmail: draft, originalEmail: original, mode } = composeOptions;

	if (draft) {
		return {
			to: draft.recipient || "",
			cc: draft.cc || "",
			bcc: draft.bcc || "",
			showCcBcc: Boolean(draft.cc || draft.bcc),
			subject: draft.subject || "",
			body: draft.body || "",
		};
	}

	if (!original) {
		return {
			...EMPTY_FIELDS,
			to: composeOptions.recipients || "",
			body: sigBlock ? `<p><br></p>${sigBlock}` : "",
		};
	}

	if (mode === "reply") {
		return {
			...EMPTY_FIELDS,
			to: original.sender,
			subject: getPrefixedSubject(original.subject, "Re"),
			body: `<p><br></p>${sigBlock ? `${sigBlock}<br>` : ""}${buildQuotedReplyBlock(original.date, original.sender, original.body || "")}`,
		};
	}

	if (mode === "reply-all") {
		const recipients = buildReplyAllFields(original, mailboxEmail?.toLowerCase());
		return {
			...EMPTY_FIELDS,
			...recipients,
			subject: getPrefixedSubject(original.subject, "Re"),
			body: `<p><br></p>${sigBlock ? `${sigBlock}<br>` : ""}${buildQuotedReplyBlock(original.date, original.sender, original.body || "")}`,
		};
	}

	if (mode === "forward") {
		return {
			...EMPTY_FIELDS,
			subject: getPrefixedSubject(original.subject, "Fwd"),
			body: buildForwardBody(original, sigBlock),
		};
	}

	return {
		...EMPTY_FIELDS,
		body: sigBlock ? `<p><br></p>${sigBlock}` : "",
	};
}

export function useComposeForm(routeMailboxId?: string) {
	const mailboxId = useRef(routeMailboxId).current;
	const toast = useKumoToastManager();
	const queryClient = useQueryClient();
	const { composeOptions, closePanel, closeCompose } = useUIStore();
	const { data: mailbox } = useMailbox(mailboxId);
	const sendMutation = useSendEmail();
	const draftMutation = useSaveDraft();
	const replyMutation = useReplyToEmail();
	const forwardMutation = useForwardEmail();
	const initialDraft = composeOptions.recovered;
	const draftId = useRef(initialDraft?.id || composeOptions.draftEmail?.id || crypto.randomUUID()).current;
	const revision = useRef(initialDraft?.revision ?? composeOptions.draftEmail?.draft_revision ?? 0);
	const mode = initialDraft?.mode || composeOptions.mode;
	const draft = composeOptions.draftEmail;
	const externalReply = useRef(initialDraft?.externalReply || (draft?.compose_mode === "new" && draft.in_reply_to
		? { id: draft.in_reply_to, references: emailReferences(draft) } : undefined)).current;
	const originalId = externalReply ? undefined : initialDraft?.originalId || composeOptions.originalEmail?.id || draft?.in_reply_to || undefined;
	const threadId = initialDraft?.threadId || (mode === "forward" ? undefined : composeOptions.originalEmail?.thread_id || composeOptions.draftEmail?.thread_id || undefined);
	const [fields, setFields] = useState<ComposeFields>(initialDraft?.fields || EMPTY_FIELDS);
	const [files, setFiles] = useState<ComposeFile[]>(initialDraft?.files || draftFiles(composeOptions.draftEmail));
	const [error, setError] = useState<string | null>(null);
	const [isSavingDraft, setIsSavingDraft] = useState(false);
	const [isSending, setIsSending] = useState(false);
	const [isSwitching, setIsSwitching] = useState(false);
	const [initialized, setInitialized] = useState(false);
	const [uncertain, setUncertain] = useState(false);
	const modified = useRef(Boolean(initialDraft));
	const sending = useRef(false);
	const disposed = useRef(false);
	const finishing = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const savedFiles = useRef(initialDraft?.filesChanged ? undefined : files);
	const fileCache = useRef(new Map<string, Blob>());
	const savedFields = useRef<ComposeFields | undefined>(initialDraft?.published ? initialDraft.fields : undefined);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const lastSnapshot = useRef<DraftSnapshot | null>(initialDraft || null);
	const flush = useRef<() => Promise<void>>(async () => {});
	const update = <K extends keyof ComposeFields>(key: K, value: ComposeFields[K]) => {
		if (sending.current || !initialized) return;
		modified.current = true;
		setFields((previous) => ({ ...previous, [key]: value }));
	};

	useEffect(() => {
		if (initialized || !mailbox) return;
		setFields(initialDraft?.fields || buildInitialComposeFields(composeOptions, mailbox.email, getSignatureBlock(mailbox.settings)));
		setInitialized(true);
	}, [composeOptions, initialized, initialDraft, mailbox]);

	function addFiles(upload: FileList) {
		if (!initialized || sending.current) return;
		const added = Array.from(upload, (file) => ({
			id: crypto.randomUUID(), filename: file.name, size: file.size,
			type: /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : "application/octet-stream", file,
		}));
		const combined = [...files, ...added];
		if (combined.length > MAX_ATTACHMENTS || combined.reduce((total, file) => total + encodedAttachmentSize(file.size), 0) > MAX_COMPOSE_BYTES - 1024 * 1024) {
			setError("Attachments are too large or there are too many files.");
			return;
		}
		setError(null);
		modified.current = true;
		setFiles(combined);
	}

	function removeFile(id: string) {
		if (sending.current) return;
		modified.current = true;
		setFiles((previous) => previous.filter((file) => file.id !== id));
	}

	const persist = (snapshot: DraftSnapshot) => {
		if (!mailboxId) return Promise.resolve();
		const task = queue.current.catch(() => {}).then(async () => {
			if (savedFields.current === snapshot.fields && savedFiles.current === snapshot.files && revision.current) return;
			const attachments = savedFiles.current !== snapshot.files ? await Promise.all(snapshot.files.map(async (file) => {
				const blob = file.file || fileCache.current.get(file.id) || await api.getAttachment(mailboxId, draftId, file.id);
				fileCache.current.set(file.id, blob);
				return {
				filename: file.filename, type: file.type, contentId: file.contentId,
				disposition: file.disposition || "attachment" as const,
				content: await encodeFile(blob),
				};
			})) : undefined;
			const { fields, files } = snapshot;
			const result = await draftMutation.mutateAsync({ mailboxId, draft: {
				to: fields.to, cc: fields.cc, bcc: fields.bcc, subject: fields.subject, body: fields.body,
				compose_mode: mode, draft_id: draftId, revision: revision.current, write_id: snapshot.writeId,
				in_reply_to: snapshot.externalReply?.id || originalId, references: snapshot.externalReply?.references,
				thread_id: snapshot.externalReply ? draftId : threadId, attachments,
			} });
			revision.current = result.revision;
			savedFields.current = fields;
			savedFiles.current = files;
			if (lastSnapshot.current && !finishing.current) {
				lastSnapshot.current.revision = result.revision;
				lastSnapshot.current.published = lastSnapshot.current.writeId === snapshot.writeId;
				lastSnapshot.current.filesChanged = savedFiles.current !== lastSnapshot.current.files;
				void rememberDraft(mailboxId, { ...lastSnapshot.current, files: lastSnapshot.current.files.map(file => ({ ...file, file: file.file || fileCache.current.get(file.id) })) }, false).catch(() => {});
			}
		});
		queue.current = task;
		return task;
	};

	const saveLatest = async (force = false) => {
		clearTimeout(timer.current);
		if (!initialized || (!force && !modified.current)) return;
		const snapshot = lastSnapshot.current || { id: draftId, revision: revision.current, writeId: crypto.randomUUID(), fields, files, mode, originalId, threadId, externalReply };
		await persist(snapshot);
	};
	flush.current = () => saveLatest();

	useLayoutEffect(() => {
		if (!mailboxId || !initialized || !modified.current || finishing.current) return;
		const current = lastSnapshot.current;
		const snapshot = current?.fields === fields && current.files === files ? current
			: { id: draftId, revision: revision.current, writeId: crypto.randomUUID(), fields, files, filesChanged: savedFiles.current !== files, mode, originalId, threadId, externalReply };
		lastSnapshot.current = snapshot;
		void rememberDraft(mailboxId, snapshot).catch(() => {});
		if (sending.current) return;
		timer.current = setTimeout(() => {
			void flush.current().catch((error) => { if (!disposed.current) setError(error.message); });
		}, 700);
		return () => clearTimeout(timer.current);
	}, [draftId, fields, files, initialized, mailboxId, mode, originalId, threadId, externalReply]);

	useEffect(() => {
		disposed.current = false;
		return () => {
			disposed.current = true;
			clearTimeout(timer.current);
			if (modified.current && !finishing.current && !sending.current) void flush.current().catch(() => {});
		};
	}, []);

	const handleSaveDraft = async () => {
		if (sending.current) return;
		setIsSavingDraft(true);
		setError(null);
		try {
			await saveLatest(true);
			toast.add({ title: "Draft saved" });
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not save draft.");
		} finally {
			setIsSavingDraft(false);
		}
	};

	const dismiss = async (onClose: () => void, discard = false) => {
		if (sending.current || finishing.current || !mailboxId) return;
		clearTimeout(timer.current);
		finishing.current = true;
		try {
			if (discard) {
				await queue.current.catch(() => {});
				if (revision.current) await api.deleteEmail(mailboxId, draftId);
				await queryClient.invalidateQueries({ queryKey: ["emails", mailboxId] });
				await queryClient.invalidateQueries({ queryKey: ["folders", mailboxId] });
			} else {
				await saveLatest();
			}
			await forgetDraft(mailboxId, draftId).catch(() => {});
			if (!disposed.current) onClose();
		} catch (error) {
			finishing.current = false;
			setError(error instanceof Error ? error.message : "Could not close draft.");
		}
	};

	const transferTo = async (target: string, onTransfer: (mailboxId: string, snapshot: DraftSnapshot) => void) => {
		if (!initialized || !mailboxId || mailboxId === target || !mailbox || sending.current || finishing.current || uncertain) return;
		sending.current = true;
		setIsSwitching(true);
		setError(null);
		try {
			await saveLatest();
			await queue.current;
			const destination = await api.getMailbox(target);
			let threading = externalReply;
			if (!threading && originalId && (mode === "reply" || mode === "reply-all")) {
				const original = composeOptions.originalEmail || await api.getEmail(mailboxId, originalId);
				const id = original.message_id;
				if (id && /^[^<>\s]{1,998}$/.test(id)) threading = { id, references: [...emailReferences(original), id] };
			}
			const transferredFiles = await Promise.all(files.map(async (file) => ({
				...file, file: file.file || fileCache.current.get(file.id) || await api.getAttachment(mailboxId, draftId, file.id),
			})));
			const snapshot: DraftSnapshot = {
				id: crypto.randomUUID(), revision: 0, writeId: crypto.randomUUID(), mode: "new",
				fields: { ...fields, body: changeSignature(fields.body, getSignatureBlock(mailbox.settings), getSignatureBlock(destination.settings)) },
				files: transferredFiles, filesChanged: transferredFiles.length > 0, externalReply: threading,
			};
			if (disposed.current) return;
			await rememberDraft(target, snapshot);
			finishing.current = true;
			await forgetDraft(mailboxId, draftId).catch(() => {});
			if (!disposed.current) onTransfer(target, snapshot);
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not change the sender.");
		} finally {
			sending.current = false;
			setIsSwitching(false);
		}
	};

	const handleSend = async (event: FormEvent, onClose: () => void) => {
		event.preventDefault();
		if (sending.current || finishing.current || uncertain || !mailboxId || !mailbox || !initialized) return;
		const input = [fields.to, fields.cc, fields.bcc].map(parseRecipients);
		if (input.some(({ invalid }) => invalid.length)) {
			setError("Check the recipient addresses.");
			return;
		}
		const [to, cc, bcc] = uniqueRecipients(input.map(({ addresses }) => addresses));
		if (!to.length || to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
			setError("Enter between 1 and 50 recipients.");
			return;
		}
		sending.current = true;
		setIsSending(true);
		setError(null);
		let submitted = false;
		try {
			await saveLatest(true);
			const fromName = mailbox.settings?.fromName || mailbox.name;
			const email = {
				to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined,
				from: fromName && fromName !== mailbox.email ? { email: mailbox.email, name: fromName } : mailbox.email,
				subject: fields.subject, html: fields.body, text: htmlToPlainText(fields.body),
				draft_id: draftId, draft_revision: revision.current, request_id: draftId,
				...(externalReply ? { in_reply_to: externalReply.id, references: externalReply.references, thread_id: draftId } : {}),
			};
			submitted = true;
			if (originalId && (mode === "reply" || mode === "reply-all")) await replyMutation.mutateAsync({ mailboxId, emailId: originalId, email });
			else if (originalId && mode === "forward") await forwardMutation.mutateAsync({ mailboxId, emailId: originalId, email });
			else await sendMutation.mutateAsync({ mailboxId, email });
			finishing.current = true;
			await forgetDraft(mailboxId, draftId).catch(() => {});
			toast.add({ title: "Email accepted for sending" });
			if (!disposed.current) onClose();
		} catch (error) {
			const unknown = submitted && (!(error instanceof ApiError) || error.status === 502 || error.status === 504);
			if (unknown) setUncertain(true);
			const message = unknown && !(error instanceof ApiError)
				? "Sending could not be confirmed. Check Sent or the provider before sending again."
				: error instanceof Error ? error.message : "Could not send email.";
			setError(message);
			toast.add({ title: message, variant: "error" });
		} finally {
			sending.current = false;
			setIsSending(false);
		}
	};

	return {
		...fields, files, addFiles, removeFile, error, isSavingDraft, isSending, isSwitching, transferTo, uncertain, initialized,
		formTitle: composeOptions.draftEmail || initialDraft ? "Edit Draft" : { new: "New Message", reply: "Reply", "reply-all": "Reply All", forward: "Forward" }[mode],
		setTo: (value: string) => update("to", value), setCc: (value: string) => update("cc", value),
		setBcc: (value: string) => update("bcc", value), setSubject: (value: string) => update("subject", value),
		setBody: (value: string) => update("body", value), setShowCcBcc: (value: boolean) => setFields((old) => ({ ...old, showCcBcc: value })),
		handleSaveDraft, handleSend, closePanel, closeCompose: () => dismiss(closeCompose),
		dismiss, discard: () => dismiss(closeCompose, true),
	};
}
