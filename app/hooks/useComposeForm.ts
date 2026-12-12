// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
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
import { undoSeconds,useSubmissionNotice } from "~/components/TimePicker";
import { useQueryClient } from "@tanstack/react-query";
import { MAX_ATTACHMENTS, MAX_COMPOSE_BYTES, MAX_RECIPIENTS, encodedAttachmentSize } from "shared/mail-limits";
import { parseRecipients, uniqueRecipients } from "shared/recipients";
import { draftFiles, emailReferences, encodeFile, forgetDraft, rememberDraft, type ComposeFields, type ComposeFile, type DraftSnapshot } from "~/lib/compose-drafts";
import api, { ApiError } from "~/services/api";
import { useIdentities, useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { canWriteMail } from "shared/identity";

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
	if (original.envelope_to) toSeen.add(original.envelope_to.toLowerCase());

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
	const { composeOptions: selectedOptions, closePanel, closeCompose } = useUIStore();
	const composeOptions = useRef(selectedOptions).current;
	const { data: mailbox, error: mailboxError, refetch: retryMailbox } = useMailbox(mailboxId);
	const identityQuery = useIdentities(mailboxId);
	const identities = identityQuery.data;
	const sendMutation = useSendEmail();
	const draftMutation = useSaveDraft();
	const replyMutation = useReplyToEmail();
	const forwardMutation = useForwardEmail();
	const initialDraft = composeOptions.recovered;
	const journal = useRef(crypto.randomUUID()).current;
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
	const [identityId, setIdentityId] = useState("");
	const signature = useRef("");
	const activeIdentity = identities?.find(({ id, active }) => id === identityId && active);
	const [error, setError] = useState<string | null>(initialDraft?.sendUncertain ? "Sending could not be confirmed. Check Sent or the provider before sending again." : null);
	const [isSavingDraft, setIsSavingDraft] = useState(false);
	const [isSending, setIsSending] = useState(false);
	const [isSwitching, setIsSwitching] = useState(false);
	const [initialized, setInitialized] = useState(false);
	const [uncertain, setUncertain] = useState(Boolean(initialDraft?.sendUncertain));
	const modified = useRef(Boolean(initialDraft));
	const sending = useRef(false);
	const disposed = useRef(false);
	const finishing = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const savedFiles = useRef(initialDraft?.filesChanged ? undefined : files);
	const fileCache = useRef(new Map<string, Blob>());
	const savedFields = useRef<ComposeFields | undefined>(initialDraft?.published ? initialDraft.fields : undefined);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const lastSnapshot = useRef<DraftSnapshot | null>(initialDraft ? { ...initialDraft, journal } : null);
	const flush = useRef<() => Promise<void>>(async () => {});
	const update = <K extends keyof ComposeFields>(key: K, value: ComposeFields[K]) => {
		if (sending.current || !initialized) return;
		modified.current = true;
		setFields((previous) => ({ ...previous, [key]: value }));
	};

	useEffect(() => {
		if (initialized || !mailbox || !identities) return;
		const envelope = (mode === "reply" || mode === "reply-all") ? composeOptions.originalEmail?.envelope_to : null;
		const preferred = identities.find(({ active, email }) => active && email === envelope)
			|| identities.find(({ default: preferred, active }) => active && preferred);
		const savedIdentity = initialDraft?.identityId || (draft ? draft.identity_id || "primary" : undefined);
		const selected = savedIdentity || preferred?.id || "";
		const selectedIdentity = identities.find(({ id }) => id === selected);
		signature.current = initialDraft?.signatureBody ?? draft?.signature_body ?? getSignatureBlock(selectedIdentity);
		setIdentityId(selected);
		setFields(initialDraft?.fields || buildInitialComposeFields(composeOptions, mailbox.email, signature.current));
		setInitialized(true);
	}, [composeOptions, initialized, initialDraft, mailbox, identities, mode, draft]);

	function chooseIdentity(id: string) {
		if (sending.current || !initialized || uncertain) return;
		const identity = identities?.find((entry) => entry.id === id && entry.active);
		if (!identity || id === identityId) return;
		const previous = signature.current;
		const next = getSignatureBlock(identity);
		signature.current = next;
		setIdentityId(id);
		modified.current = true;
		setFields((value) => ({ ...value, body: changeSignature(value.body, previous, next) }));
	}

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
				identity_id: snapshot.identityId || "primary", signature_body: snapshot.signatureBody,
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
		const snapshot = lastSnapshot.current || { id: draftId, journal, revision: revision.current, writeId: crypto.randomUUID(), fields, files, mode, originalId, threadId, externalReply, identityId, signatureBody: signature.current };
		lastSnapshot.current = snapshot;
		await persist(snapshot);
	};
	flush.current = () => saveLatest();

	useLayoutEffect(() => {
		if (!mailboxId || !initialized || !modified.current || finishing.current) return;
		const current = lastSnapshot.current;
		const snapshot = current?.fields === fields && current.files === files && current.identityId === identityId ? current
			: { id: draftId, journal, sendUncertain: current?.sendUncertain, revision: revision.current, writeId: crypto.randomUUID(), fields, files, filesChanged: savedFiles.current !== files, mode, originalId, threadId, externalReply, identityId, signatureBody: signature.current };
		lastSnapshot.current = snapshot;
		void rememberDraft(mailboxId, snapshot).catch(() => {});
		if (sending.current || snapshot.sendUncertain) return;
		timer.current = setTimeout(() => {
			void flush.current().catch((error) => { if (!disposed.current) setError(error.message); });
		}, 700);
		return () => clearTimeout(timer.current);
	}, [draftId, journal, fields, files, initialized, mailboxId, mode, originalId, threadId, externalReply, identityId]);

	useEffect(() => {
		disposed.current = false;
		const reconnect = () => {
			if (modified.current && !finishing.current && !sending.current && !lastSnapshot.current?.sendUncertain) {
				void flush.current().catch((error) => { if (!disposed.current) setError(error.message); });
			}
		};
		window.addEventListener("online", reconnect);
		return () => {
			window.removeEventListener("online", reconnect);
			disposed.current = true;
			clearTimeout(timer.current);
			if (modified.current && !finishing.current && !sending.current && !lastSnapshot.current?.sendUncertain) void flush.current().catch(() => {});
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
				if (revision.current || draft) await api.deleteEmail(mailboxId, draftId, revision.current);
				await queryClient.invalidateQueries({ queryKey: ["emails", mailboxId] });
				await queryClient.invalidateQueries({ queryKey: ["folders", mailboxId] });
			} else {
				await saveLatest();
			}
			await forgetDraft(mailboxId, draftId, journal).catch(() => {});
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
			if (!canWriteMail(destination.role)) throw new Error("The destination mailbox is read-only.");
			const identity = (await api.identities(target)).find(({ active, default: preferred }) => active && preferred);
			if (!identity) throw new Error("No sending identity is available in that mailbox.");
			let threading = externalReply;
			if (!threading && originalId && (mode === "reply" || mode === "reply-all")) {
				const original = composeOptions.originalEmail || await api.getEmail(mailboxId, originalId);
				const id = original.message_id;
				if (id && /^[^<>\s]{1,998}$/.test(id)) threading = { id, references: [...emailReferences(original), id] };
			}
			const transferredFiles = await Promise.all(files.map(async (file) => ({
				...file, file: file.file || fileCache.current.get(file.id) || await api.getAttachment(mailboxId, draftId, file.id),
			})));
			const nextSignature = getSignatureBlock(identity);
			const snapshot: DraftSnapshot = {
				id: crypto.randomUUID(), journal: crypto.randomUUID(), revision: 0, writeId: crypto.randomUUID(), mode: "new",
				identityId: identity.id, signatureBody: nextSignature,
				fields: { ...fields, body: changeSignature(fields.body, signature.current, nextSignature) },
				files: transferredFiles, filesChanged: transferredFiles.length > 0, externalReply: threading,
			};
			if (disposed.current) return;
			await rememberDraft(target, snapshot);
			if (disposed.current) return;
			finishing.current = true;
			await forgetDraft(mailboxId, draftId, journal).catch(() => {});
			if (!disposed.current) onTransfer(target, snapshot);
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not change the sender.");
		} finally {
			sending.current = false;
			setIsSwitching(false);
		}
	};

	const notifySend=useSubmissionNotice();
	const handleSend = async (event: FormEvent|undefined, onClose: () => void,sendAt?:number) => {
		event?.preventDefault();
		if (sending.current || finishing.current || uncertain || !mailboxId || !mailbox || !initialized) return;
		if (!canWriteMail(mailbox.role) || !activeIdentity) { setError("Choose an active sending identity."); return; }
		if (!navigator.onLine) { setError("You’re offline. The message was not sent."); return; }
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
			const email = {
				to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined,
				from: activeIdentity.email, identity_id: activeIdentity.id,
				subject: fields.subject, html: fields.body, text: htmlToPlainText(fields.body),
				draft_id: draftId, draft_revision: revision.current, request_id: crypto.randomUUID(), send_at:sendAt, undo_seconds:sendAt?undefined:undoSeconds(),
				...(externalReply ? { in_reply_to: externalReply.id, references: externalReply.references, thread_id: draftId } : {}),
			};
			if (lastSnapshot.current) {
				lastSnapshot.current.sendUncertain = true;
				await rememberDraft(mailboxId, lastSnapshot.current).catch(() => {});
			}
			submitted = true;
			if (originalId && (mode === "reply" || mode === "reply-all")) await replyMutation.mutateAsync({ mailboxId, emailId: originalId, email });
			else if (originalId && mode === "forward") await forwardMutation.mutateAsync({ mailboxId, emailId: originalId, email });
			else await sendMutation.mutateAsync({ mailboxId, email });
			finishing.current = true;
			await forgetDraft(mailboxId, draftId, journal).catch(() => {});
			notifySend(mailboxId,email.request_id,email.undo_seconds,sendAt);
			if (!disposed.current) onClose();
		} catch (error) {
			const unknown = submitted && (!(error instanceof ApiError) || error.status >= 500 && error.body.status !== "not_sent");
			if (unknown) setUncertain(true);
			if (submitted && lastSnapshot.current && !unknown) {
				lastSnapshot.current.sendUncertain = false;
				void rememberDraft(mailboxId, lastSnapshot.current).catch(() => {});
			}
			const message = unknown && (!(error instanceof ApiError) || !["uncertain", "accepted"].includes(String(error.body.status)))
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
		...fields, files, addFiles, removeFile, error,
		mailboxError: mailboxError || identityQuery.error, retryMailbox: () => { void retryMailbox(); void identityQuery.refetch(); },
		identities: identities || [], identityId, chooseIdentity, canSend: !!activeIdentity && canWriteMail(mailbox?.role),
		isSavingDraft, isSending, isSwitching, transferTo, uncertain, initialized,
		formTitle: composeOptions.draftEmail || initialDraft ? "Edit Draft" : { new: "New Message", reply: "Reply", "reply-all": "Reply All", forward: "Forward" }[mode],
		setTo: (value: string) => update("to", value), setCc: (value: string) => update("cc", value),
		setBcc: (value: string) => update("bcc", value), setSubject: (value: string) => update("subject", value),
		setBody: (value: string) => update("body", value), setShowCcBcc: (value: boolean) => setFields((old) => ({ ...old, showCcBcc: value })),
		handleSaveDraft, handleSend, closePanel, closeCompose: () => dismiss(closeCompose),
		dismiss, discard: () => dismiss(closeCompose, true),
	};
}
