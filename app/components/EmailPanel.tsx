// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import TimePicker,{undoSeconds,useSubmissionNotice} from "./TimePicker";
import { useQueryClient } from "@tanstack/react-query";
import { useKumoToastManager } from "@cloudflare/kumo";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { Folders } from "shared/folders";
import EmailPanelDialogs from "~/components/email-panel/EmailPanelDialogs";
import EmailPanelHeader from "~/components/email-panel/EmailPanelHeader";
import EmailPanelToolbar from "~/components/email-panel/EmailPanelToolbar";
import SingleMessageView from "~/components/email-panel/SingleMessageView";
import { RequestProblem, requestProblem } from "./Recovery";
import ThreadMessage from "~/components/email-panel/ThreadMessage";
import { correspondentAddresses } from "~/lib/utils";
import { parseRecipients, uniqueRecipients } from "shared/recipients";
import ContactEditor from "~/components/ContactEditor";
import { emailReferences } from "~/lib/compose-drafts";
import api, { ApiError } from "~/services/api";
import { useDeleteEmail, useEmail, useForwardEmail, useMoveEmail, useReplyToEmail, useSendEmail, useThreadReplies, useUpdateEmail } from "~/queries/emails";
import { useFolders } from "~/queries/folders";
import { useMailbox } from "~/queries/mailboxes";
import { canWriteMail } from "shared/identity";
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
	const client = useQueryClient();
	const notifySend=useSubmissionNotice();
	const { data: email, error: emailError, refetch: refetchEmail } = useEmail(mailboxId, emailId);
	const { data: threadRepliesRaw, error: threadError, refetch: refetchThread } = useThreadReplies(mailboxId, email?.thread_id);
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
	const writable = canWriteMail(currentMailbox?.role);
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

	const openedDrafts = useRef(new Map<string, number>());
	useLayoutEffect(() => {
		openedDrafts.current.clear();
	}, [selection]);
	useLayoutEffect(() => {
		for (const msg of allMessages) {
			if (draftMessageIds.has(msg.id) && !openedDrafts.current.has(msg.id)) {
				openedDrafts.current.set(msg.id, msg.draft_revision ?? 0);
			}
		}
	}, [selection, allMessages, draftMessageIds]);

	const draftChanged = (target: Email) => {
		if (openedDrafts.current.get(target.id) === (target.draft_revision ?? 0)) return false;
		toastManager.add({ title: "This draft changed. Reopen it to continue.", variant: "error" });
		return true;
	};

	const lastReceivedMessage = useMemo(() => {
		const received = allMessages.filter((msg) => !draftMessageIds.has(msg.id) && msg.folder_id !== Folders.SENT);
		if (received.length > 0) return received[0];
		const nonDrafts = allMessages.filter((msg) => !draftMessageIds.has(msg.id));
		return nonDrafts.length > 0 ? nonDrafts[0] : email;
	}, [allMessages, draftMessageIds, email]);

	const moveToFolders = useMemo(() => { const cur = folder || email?.folder_id; return folders.filter((f) => f.id !== cur && f.id !== Folders.SNOOZED && f.id !== Folders.DRAFT); }, [folders, folder, email?.folder_id]);

	const actionError = (error: unknown) => toastManager.add({ title: requestProblem(error, "Could not update this message."), variant: "error" });
	const toggleStar = () => { if (mailboxId && email) updateEmail.mutate({ mailboxId, id: email.id, data: { starred: !email.starred } }, { onError: actionError }); };
	const handleMove = (folderId: string) => { if (mailboxId && email) moveEmailMut.mutate({ mailboxId, id: email.id, folderId }, { onSuccess: closePanel, onError: actionError }); };
	const reply = () => startCompose({ mode: "reply", originalEmail: lastReceivedMessage });
	const replyAll = () => startCompose({ mode: "reply-all", originalEmail: lastReceivedMessage });
	const forward = () => startCompose({ mode: "forward", originalEmail: email });
	useMailShortcuts({
		r: writable && email && !isDraftFolder ? reply : undefined,
		a: writable && email && !isDraftFolder ? replyAll : undefined,
		f: writable && email && !isDraftFolder ? forward : undefined,
		s: writable && email ? toggleStar : undefined,
		e: writable && email && !isDraftFolder && email.folder_id !== Folders.ARCHIVE ? () => handleMove(Folders.ARCHIVE) : undefined,
		delete: writable && email && email.folder_id !== Folders.TRASH ? () => handleMove(Folders.TRASH) : undefined,
		escape: store.isSidebarOpen ? undefined : closePanel,
	});

	if (!email) return emailError
		? <RequestProblem error={emailError} fallback="Could not load this message." onRetry={() => void refetchEmail()} onClose={closePanel} />
		: <EmailPanelSkeleton />;
	const handleDelete = () => {
		if (isDraftFolder && draftChanged(email)) return;
		if (mailboxId && window.confirm("Are you sure you want to delete this email?")) {
			deleteEmailMut.mutate({ mailboxId, id: email.id, revision: email.folder_id === Folders.DRAFT ? email.draft_revision : undefined }, { onSuccess: closePanel, onError: actionError });
		}
	};

	const handleEditDraft = (draftMsg?: Email) => {
		if((draftMsg||email).queued) return;
		const target = draftMsg || email;
		if (target.in_reply_to) { startCompose({ mode: target.compose_mode || "reply", originalEmail: allMessages.find((msg) => msg.id === target.in_reply_to), draftEmail: target }); }
		else { startCompose({ mode: "new", originalEmail: undefined, draftEmail: target }); }
	};

	const handleDeleteDraft = async (draftMsg?: Email) => {
		const target = draftMsg || email;
		if (!mailboxId) return;
		if (draftChanged(target) || !window.confirm("Discard this draft?")) return;
		deleteEmailMut.mutate({ mailboxId, id: target.id, revision: target.draft_revision }, {
			onSuccess: () => { toastManager.add({ title: "Draft discarded" }); if (target.id === emailId) closePanel(); },
			onError: actionError,
		});
	};

	const handleSendDraft = async (draftMsg?: Email) => {
		const target = draftMsg || email;
		if (!writable || !mailboxId || !currentMailbox || sendingDraft.current || draftChanged(target)) return;
		sendingDraft.current = true;
		setIsSending(true);
		try {
			if (!target.recipient) { toastManager.add({ title: "Cannot send: no recipient set on this draft.", variant: "error" }); return; }
			const parsed = [target.recipient, target.cc || "", target.bcc || ""].map(parseRecipients);
			const [toRecipients, ccRecipients, bccRecipients] = uniqueRecipients(parsed.map(({ addresses }) => addresses));
			if (toRecipients.length === 0 || parsed.some(({ invalid }) => invalid.length)) { toastManager.add({ title: "Check the recipient addresses.", variant: "error" }); return; }
			const identities = await api.identities(mailboxId);
			const identity = identities.find(({ id, active }) => active && id === (target.identity_id || "primary"));
			if (!identity) { toastManager.add({ title: "Open the draft and choose an active sending identity.", variant: "error" }); return; }
			const emailData = {
				to: toRecipients,
				cc: ccRecipients.length ? ccRecipients : undefined,
				bcc: bccRecipients.length ? bccRecipients : undefined,
				from: identity.email, identity_id: identity.id,
				subject: target.subject || "(no subject)",
				html: target.body || "",
				text: target.body ? target.body.replace(/<[^>]*>/g, "").trim() : "",
				draft_id: target.id, draft_revision: target.draft_revision ?? 0, request_id: crypto.randomUUID(),undo_seconds:undoSeconds(),
				...(target.compose_mode === "new" && target.in_reply_to ? {
					in_reply_to: target.in_reply_to, references: emailReferences(target), thread_id: target.thread_id,
				} : {}),
			};
			if (target.in_reply_to && target.compose_mode === "forward") await forwardMut.mutateAsync({ mailboxId, emailId: target.in_reply_to, email: emailData });
			else if (target.in_reply_to && target.compose_mode !== "new") await replyMut.mutateAsync({ mailboxId, emailId: target.in_reply_to, email: emailData });
			else await sendEmailMut.mutateAsync({ mailboxId, email: emailData });
			notifySend(mailboxId,emailData.request_id,emailData.undo_seconds);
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
			{mailboxId && writable && (email.folder_id==="inbox" || email.folder_id===Folders.SNOOZED) &&
				<div className="flex flex-wrap items-center gap-2 px-4 pt-2 text-sm">
					<TimePicker label={email.folder_id==="inbox"?"Snooze":"Change time"} onPick={async wakeAt=>{
						try{
							await api.bulk(mailboxId,{ids:[email.id],threaded:false,action:"snooze",wakeAt});
							closePanel();
							await client.invalidateQueries();
						}catch(e){actionError(e as Error)}
					}}/>
					{email.wake_at && <><span>{new Date(email.wake_at).toLocaleString()}</span>
					<button onClick={()=>handleMove("inbox")}>Unsnooze</button></>}
				</div>}
			<EmailPanelToolbar
				email={email}
				mailboxId={mailboxId}
				isDraftFolder={isDraftFolder}
				isSending={isSending}
				readOnly={!writable || email.queued}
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
						}, { onError: actionError });
					}
				}}
				onMove={handleMove}
				onSender={mailboxId && currentMailbox?.role==="owner" && email.sender && email.folder_id!=="sent" ? async list=>{
					const address = email.sender.trim().toLowerCase();
					if (!confirm((list==="safe"?"Allow ":"Block ")+address+"?")) return;
					try {
						const {config} = await api.postmaster(mailboxId);
						const other = list==="safe"?"blocked":"safe";
						config[other]=config[other].filter(value=>value!==address);
						if (!config[list].includes(address)) config[list].push(address);
						await api.saveRules(mailboxId,config);
						await client.invalidateQueries({queryKey:["postmaster",mailboxId]});
					} catch (error) { actionError(error); }
				}:undefined}
				onViewSource={() => setSourceViewEmail(email)}
				onAddContact={writable && correspondents.length ? () => setContactAddresses(correspondents) : undefined}
				onDelete={handleDelete}
			/>

			<EmailPanelHeader
				subject={email.subject}
				messageCount={allMessages.length}
				showThreadCount={hasThread}
			/>

			<div className="flex-1 overflow-y-auto">
				{threadError && <RequestProblem error={threadError} fallback="Could not load the rest of this conversation." onRetry={() => void refetchThread()} />}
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
								onSendDraft={writable && isDraft && !msg.queued ? () => handleSendDraft(msg) : undefined}
								onEditDraft={writable && isDraft && !msg.queued ? () => handleEditDraft(msg) : undefined}
								onDeleteDraft={writable && isDraft && !msg.queued ? () => handleDeleteDraft(msg) : undefined}
								onViewSource={() => setSourceViewEmail(msg)}
								onAddContact={writable ? () => setContactAddresses(correspondentAddresses(msg).filter((item) => item.email !== mailboxId)) : undefined}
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
