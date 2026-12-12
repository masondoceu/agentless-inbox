// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Banner, Button, Dialog, Input, Loader, Text } from "@cloudflare/kumo";
import { FloppyDiskIcon, PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { useParams } from "react-router";
import TimePicker from "./TimePicker";
import { useComposeForm } from "~/hooks/useComposeForm";
import { sendWithKeyboard } from "~/hooks/useMailShortcuts";
import RecipientFields from "./RecipientFields";
import SendingIdentitySelect from "./SendingIdentitySelect";
import { RequestProblem } from "./Recovery";
import ComposeAttachments from "./ComposeAttachments";
import RichTextEditor from "./RichTextEditor";
import { useUIStore } from "~/hooks/useUIStore";
import type { DraftSnapshot } from "~/lib/compose-drafts";
import type { Mailbox } from "~/types";

export default function ComposeEmail({ sender, choices, onTransfer, onClosed }: {
	sender?: string;
	choices?: Mailbox[];
	onTransfer?: (mailboxId: string, snapshot: DraftSnapshot) => void;
	onClosed?: () => void;
} = {}) {
	const { mailboxId: routeMailboxId } = useParams<{
		mailboxId: string;
	}>();
	const mailboxId = sender || routeMailboxId;
	
	const { isComposeModalOpen, closeComposeModal } = useUIStore();

	const {
		to,
		setTo,
		cc,
		setCc,
		bcc,
		setBcc,
		showCcBcc,
		setShowCcBcc,
		subject,
		setSubject,
		body,
		setBody,
		error,
		isSavingDraft,
		files, addFiles, removeFile, initialized, uncertain, mailboxError, retryMailbox,
		identities, identityId, chooseIdentity, canSend,
		isSending,
		isSwitching,
		transferTo,
		formTitle,
		handleSaveDraft,
		handleSend,
		dismiss,
	} = useComposeForm(mailboxId);
	const close = () => { closeComposeModal(); onClosed?.(); };
	if (!initialized) return (
		<Dialog.Root open={isComposeModalOpen} onOpenChange={(open) => !open && close()}>
			<Dialog size="lg" className="min-w-0 p-4 sm:min-w-[32rem] sm:p-6">
				<Dialog.Title>{formTitle}</Dialog.Title>
				{mailboxError ? <RequestProblem error={mailboxError} fallback="Could not load the sending mailbox." onRetry={() => void retryMailbox()} onClose={close} />
					: <div className="flex justify-center py-10"><Loader /></div>}
			</Dialog>
		</Dialog.Root>
	);

	return (
		<Dialog.Root
			open={isComposeModalOpen}
			onOpenChange={(open) => !open && !isSending && !isSwitching && void dismiss(close)}
		>
			<Dialog size="lg" className="min-w-0 max-h-[85vh] overflow-y-auto p-4 sm:min-w-[32rem] sm:p-6">
				<Dialog.Title className="text-lg font-semibold mb-5">
					{formTitle}
				</Dialog.Title>
				<form onKeyDownCapture={sendWithKeyboard} onDragOver={(event) => {
				if (event.dataTransfer.types.includes("Files")) event.preventDefault();
			}}
			onDrop={(event) => {
				if (!event.dataTransfer.files.length) return;
				event.preventDefault();
				addFiles(event.dataTransfer.files);
			}}
			onSubmit={(e) => handleSend(e, close)} className="space-y-4" inert={isSending || isSwitching}>
					{error && <Banner variant="error" text={error} />}
					{choices && onTransfer && <label className="block text-sm">From
						<select className="mt-1 block w-full rounded border border-kumo-line bg-kumo-base p-2" value={mailboxId}
							disabled={isSending || isSwitching || uncertain} onChange={(event) => void transferTo(event.target.value, onTransfer)}>
							{choices.map((item) => <option key={item.id} value={item.id}>{item.email}</option>)}
						</select>
					</label>}
					<SendingIdentitySelect identities={identities} value={identityId} onChange={chooseIdentity} disabled={isSending || isSwitching || uncertain} />
					<RecipientFields mailboxId={mailboxId} to={to} cc={cc} bcc={bcc} setTo={setTo} setCc={setCc} setBcc={setBcc}
						showCcBcc={showCcBcc} setShowCcBcc={setShowCcBcc} disabled={isSending} />
					<Input
						label="Subject"
						type="text"
						placeholder="Email subject"
						size="sm"
						value={subject}
						onChange={(e) => setSubject(e.target.value)}
						required
					/>
					<div>
						<Text size="sm" DANGEROUS_className="font-medium mb-1.5 block">
							Message
						</Text>
						<RichTextEditor value={body} onChange={setBody} />
					</div>
					<ComposeAttachments files={files} disabled={isSending || !initialized} onAdd={addFiles} onRemove={removeFile} />
					<div className="flex flex-wrap items-center justify-between gap-2 pt-2">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => void dismiss(close, true)}
							disabled={isSending}
						>
							Discard
						</Button>
						<div className="flex flex-wrap items-center gap-2"><Button type="button" variant="secondary"
								size="sm"
								loading={isSavingDraft}
								disabled={isSending}
								icon={<FloppyDiskIcon size={14} />}
								onClick={handleSaveDraft}
							>
								{isSavingDraft ? "Saving..." : "Save as Draft"}
							</Button>
							<TimePicker label="Send later" disabled={!initialized || uncertain || isSavingDraft || isSending || !canSend} onPick={at=>handleSend(undefined,close,at)}/>
							<Button type="submit"
								variant="primary"
								size="sm"
								loading={isSending}
							disabled={!initialized || uncertain || isSavingDraft || isSending || !canSend}
								icon={<PaperPlaneTiltIcon size={14} />}
							>
								{isSending ? "Sending..." : "Send"}
							</Button>
						</div>
					</div>
				</form>
			</Dialog>
		</Dialog.Root>
	);
}
