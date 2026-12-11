// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
import { useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { Folders } from "shared/folders";
import EmailPanelDialogs from "~/components/email-panel/EmailPanelDialogs";
import EmailPanelHeader from "~/components/email-panel/EmailPanelHeader";
import EmailPanelToolbar from "~/components/email-panel/EmailPanelToolbar";
import SingleMessageView from "~/components/email-panel/SingleMessageView";
import ThreadMessage from "~/components/email-panel/ThreadMessage";
import { correspondentAddresses } from "~/lib/utils";
import { parseRecipients, uniqueRecipients } from "shared/recipients";
import ContactEditor from "~/components/ContactEditor";
import { emailReferences } from "~/lib/compose-drafts";
import api, { ApiError } from "~/services/api";
import { useDeleteEmail, useEmail, useForwardEmail, useMoveEmail, useReplyToEmail, useSendEmail, useThreadReplies, useUpdateEmail } from "~/queries/emails";
import { useFolders } from "~/queries/folders";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore, type ComposeOptions } from "~/hooks/useUIStore";
import { useMailShortcuts } from "~/hooks/useMailShortcuts";
import type { Email, Folder, Mailbox } from "~/types";

function EmailPanelSkeleton() {
	return (
		<div className="animate-pulse p-5 space-y-4">
			<div className="h-5 w-2/3 rounded bg-kumo-fill" />
			<div className="flex items-center gap-3"><div className="w-10 h-10 rounded-full bg-kumo-fill" /><div className="space-y-2 flex-1"><div className="h-3 w-40 rounded bg-kumo-fill" /><div className="h-2.5 w-24 rounded bg-kumo-fill" /></div></div>
			<div className="space-y-2 pt-4"><div className="h-2.5 w-full rounded bg-kumo-fill" /><div className="h-2.5 w-5/6 rounded bg-kumo-fill" /><div className="h-2.5 w-4/6 rounded bg-kumo-fill" /><div className="h-2.5 w-3/4 rounded bg-kumo-fill" /></div>
		</div>
	);
}

export default function EmailPanel({ emailId, origin, onClose, onCompose }: {
	emailId: string; origin?: string; onClose?: () => void; onCompose?: (options: ComposeOptions) => void;
}) {
	const { mailboxId: routeMailbox, folder } = useParams<{ mailboxId: string; folder: string }>();
	const mailboxId = origin || routeMailbox;
	const { data: email } = useEmail(mailboxId, emailId) as { data?: Email };
	const { data: threadRepliesRaw } = useThreadReplies(mailboxId, email?.thread_id) as {
		data?: Email[];
	};
	const updateEmail = useUpdateEmail();
	const deleteEmailMut = useDeleteEmail();
	const moveEmailMut = useMoveEmail();
	const sendEmailMut = useSendEmail();
	const replyMut = useReplyToEmail();
	const forwardMut = useForwardEmail();
	const { data: folders = [] } = useFolders(mailboxId) as { data?: Folder[] };
	const { data: currentMailbox } = useMailbox(mailboxId) as {
		data?: Mailbox;
	};
	const store = useUIStore();
	const closePanel = onClose || store.closePanel;
	const startCompose = onCompose || store.startCompose;
	const toastManager = useKumoToastManager();
	const [isSending, setIsSending] = useState(false);
	const sendingDraft = useRef(false);
	const [sourceViewEmail, setSourceViewEmail] = useState<Email | null>(null);
	const [contactAddresses, setContactAddresses] = useState<ReturnType<typeof correspondentAddresses>>([]);
	const [expansion, setExpansion] = useState<{ selected: string; overrides: Record<string, boolean> }>();
	const [previewImage, setPreviewImage] = useState<{ url: string; filename: string } | null>(null);
	const isDraftFolder = email?.folder_id === Folders.DRAFT || folder === Folders.DRAFT;

	const threadReplies = useMemo(() => {
		if (!threadRepliesRaw || !email) return [];
		return threadRepliesRaw.filter((e) => e.id !== email.id);
	}, [threadRepliesRaw, email]);

	const allMessages = useMemo(() => {
		if (!email) return [];
		return [email, ...threadReplies].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
	}, [email, threadReplies]);

	const selection = JSON.stringify([mailboxId, emailId]);
	const overrides = expansion?.selected === selection ? expansion.overrides : {};
	const isExpanded = (id: string) => overrides[id] ?? id === emailId;
	const toggleExpand = (id: string) => setExpansion({ selected: selection, overrides: { ...overrides, [id]: !isExpanded(id) } });

	const draftMessageIds = useMemo(() => {
		const ids = new Set<string>();
		for (const msg of allMessages) { if (msg.folder_id === Folders.DRAFT) ids.add(msg.id); else if (isDraftFolder && msg.id === emailId) ids.add(msg.id); }
		return ids;
	}, [allMessages, isDraftFolder, emailId]);

	const lastReceivedMessage = useMemo(() => {
		const ce = currentMailbox?.email;
		const received = allMessages.filter((msg) => !draftMessageIds.has(msg.id) && msg.sender !== ce);
		if (received.length > 0) return received[0];
		const nonDrafts = allMessages.filter((msg) => !draftMessageIds.has(msg.id));
		return nonDrafts.length > 0 ? nonDrafts[0] : email;
	}, [allMessages, draftMessageIds, currentMailbox?.email, email]);

	const moveToFolders = useMemo(() => { const cur = folder || email?.folder_id; return folders.filter((f) => f.id !== cur); }, [folders, folder, email?.folder_id]);

	const toggleStar = () => { if (mailboxId && email) updateEmail.mutate({ mailboxId, id: email.id, data: { starred: !email.starred } }); };
	const handleMove = (folderId: string) => { if (mailboxId && email) { moveEmailMut.mutate({ mailboxId, id: email.id, folderId }); closePanel(); } };
	const reply = () => startCompose({ mode: "reply", originalEmail: lastReceivedMessage });
	const replyAll = () => startCompose({ mode: "reply-all", originalEmail: lastReceivedMessage });
	const forward = () => startCompose({ mode: "forward", originalEmail: email });
	useMailShortcuts({
		r: email && !isDraftFolder ? reply : undefined,
		a: email && !isDraftFolder ? replyAll : undefined,
		f: email && !isDraftFolder ? forward : undefined,
		s: email ? toggleStar : undefined,
		e: email && !isDraftFolder && email.folder_id !== Folders.ARCHIVE ? () => handleMove(Folders.ARCHIVE) : undefined,
		delete: email && email.folder_id !== Folders.TRASH ? () => handleMove(Folders.TRASH) : undefined,
		escape: store.isSidebarOpen ? undefined : closePanel,
	});

	if (!email) return <EmailPanelSkeleton />;
	const handleDelete = () => { if (mailboxId) { if (!window.confirm("Are you sure you want to delete this email?")) return; deleteEmailMut.mutate({ mailboxId, id: email.id }); closePanel(); } };

	const handleEditDraft = (draftMsg?: Email) => {
		const target = draftMsg || email;
		if (target.in_reply_to) { startCompose({ mode: target.compose_mode || "reply", originalEmail: allMessages.find((msg) => msg.id === target.in_reply_to), draftEmail: target }); }
		else { startCompose({ mode: "new", originalEmail: undefined, draftEmail: target }); }
	};

	const handleDeleteDraft = async (draftMsg?: Email) => {
		const target = draftMsg || email;
		if (!mailboxId) return;
		if (!window.confirm("Discard this draft?")) return;
		deleteEmailMut.mutate({ mailboxId, id: target.id });
		toastManager.add({ title: "Draft discarded" });
		if (target.id === emailId) closePanel();
	};

	const handleSendDraft = async (draftMsg?: Email) => {
		let target = draftMsg || email;
		if (!mailboxId || !currentMailbox || sendingDraft.current) return;
		sendingDraft.current = true;
		setIsSending(true);
		try {
			target = await api.getEmail(mailboxId, target.id);
			if (!target.recipient) { toastManager.add({ title: "Cannot send: no recipient set on this draft.", variant: "error" }); return; }
			const parsed = [target.recipient, target.cc || "", target.bcc || ""].map(parseRecipients);
			const [toRecipients, ccRecipients, bccRecipients] = uniqueRecipients(parsed.map(({ addresses }) => addresses));
			if (toRecipients.length === 0 || parsed.some(({ invalid }) => invalid.length)) { toastManager.add({ title: "Check the recipient addresses.", variant: "error" }); return; }
			const fromName = currentMailbox.settings?.fromName || currentMailbox.name;
			const from = fromName && fromName !== currentMailbox.email ? { email: currentMailbox.email, name: fromName } : currentMailbox.email;
			const emailData = {
				to: toRecipients,
				cc: ccRecipients.length ? ccRecipients : undefined,
				bcc: bccRecipients.length ? bccRecipients : undefined,
				from,
				subject: target.subject || "(no subject)",
				html: target.body || "",
				text: target.body ? target.body.replace(/<[^>]*>/g, "").trim() : "",
				draft_id: target.id, draft_revision: target.draft_revision ?? 0, request_id: target.id,
				...(target.compose_mode === "new" && target.in_reply_to ? {
					in_reply_to: target.in_reply_to, references: emailReferences(target), thread_id: target.thread_id,
				} : {}),
			};
			if (target.in_reply_to && target.compose_mode === "forward") await forwardMut.mutateAsync({ mailboxId, emailId: target.in_reply_to, email: emailData });
			else if (target.in_reply_to && target.compose_mode !== "new") await replyMut.mutateAsync({ mailboxId, emailId: target.in_reply_to, email: emailData });
			else await sendEmailMut.mutateAsync({ mailboxId, email: emailData });
			toastManager.add({ title: "Email accepted for sending" });
			if (isDraftFolder) closePanel();
		} catch (err) {
			const message = err instanceof ApiError ? err.message : "Sending could not be confirmed. Check Sent or the provider before sending again.";
			toastManager.add({ title: message, variant: "error" });
		} finally { sendingDraft.current = false; setIsSending(false); }
	};

	const hasThread = allMessages.length > 1;
	const correspondents = correspondentAddresses(email).filter((item) => item.email !== mailboxId);

	return (
		<div className="flex min-h-0 h-full flex-col">
			<EmailPanelToolbar
				email={email}
				mailboxId={mailboxId}
				isDraftFolder={isDraftFolder}
				isSending={isSending}
				moveToFolders={moveToFolders}
				onBack={closePanel}
				onSendDraft={() => handleSendDraft()}
				onEditDraft={() => handleEditDraft()}
				onReply={reply}
				onReplyAll={replyAll}
				onForward={forward}
				onToggleStar={toggleStar}
				onToggleRead={() => {
					if (mailboxId) {
						updateEmail.mutate({
							mailboxId,
							id: email.id,
							data: { read: !email.read },
						});
					}
				}}
				onMove={handleMove}
				onViewSource={() => setSourceViewEmail(email)}
				onAddContact={correspondents.length ? () => setContactAddresses(correspondents) : undefined}
				onDelete={handleDelete}
			/>

			<EmailPanelHeader
				subject={email.subject}
				messageCount={allMessages.length}
				showThreadCount={hasThread}
			/>

			<div className="flex-1 overflow-y-auto">
				{hasThread ? (
					allMessages.map((msg, idx) => {
						const isDraft = draftMessageIds.has(msg.id);
						return (
							<ThreadMessage
								key={msg.id}
								email={msg}
								mailboxId={mailboxId}
								mailboxEmail={currentMailbox?.email}
								isLast={idx === allMessages.length - 1}
								isDraft={isDraft}
								isSending={isDraft ? isSending : false}
								isExpanded={isExpanded(msg.id)}
								onToggleExpand={() => toggleExpand(msg.id)}
								onSendDraft={isDraft ? () => handleSendDraft(msg) : undefined}
								onEditDraft={isDraft ? () => handleEditDraft(msg) : undefined}
								onDeleteDraft={isDraft ? () => handleDeleteDraft(msg) : undefined}
								onViewSource={() => setSourceViewEmail(msg)}
								onAddContact={() => setContactAddresses(correspondentAddresses(msg).filter((item) => item.email !== mailboxId))}
								onPreviewImage={(url, filename) =>
									setPreviewImage({ url, filename })
								}
							/>
						);
					})
				) : (
					<SingleMessageView
						email={email}
						mailboxId={mailboxId}
						onPreviewImage={(url, filename) =>
							setPreviewImage({ url, filename })
						}
					/>
				)}
			</div>

			<EmailPanelDialogs
				mailboxId={mailboxId}
				sourceViewEmail={sourceViewEmail}
				previewImage={previewImage}
				onCloseSource={() => setSourceViewEmail(null)}
				onClosePreview={() => setPreviewImage(null)}
			/>
			{mailboxId && contactAddresses.length > 0 && <ContactEditor mailboxId={mailboxId} presets={contactAddresses} onClose={() => setContactAddresses([])} />}
		</div>
	);
}
