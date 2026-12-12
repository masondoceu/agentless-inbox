// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Banner, Button, Input, Loader } from "@cloudflare/kumo";
import { FloppyDiskIcon, PaperPlaneTiltIcon, XIcon } from "@phosphor-icons/react";
import { useParams } from "react-router";
import TimePicker from "./TimePicker";
import { useComposeForm } from "~/hooks/useComposeForm";
import { sendWithKeyboard, useMailShortcuts } from "~/hooks/useMailShortcuts";
import { RequestProblem } from "./Recovery";
import RecipientFields from "./RecipientFields";
import SendingIdentitySelect from "./SendingIdentitySelect";
import ComposeAttachments from "./ComposeAttachments";
import RichTextEditor from "./RichTextEditor";

export default function ComposePanel() {
	const { mailboxId } = useParams<{
		mailboxId: string;
	}>();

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
		formTitle,
		handleSaveDraft,
		handleSend,
		discard,
		closeCompose,
		closePanel,
	} = useComposeForm(mailboxId);
	useMailShortcuts({ escape: initialized && !isSending ? closeCompose : undefined }, true);
	if (!initialized) return mailboxError
		? <RequestProblem error={mailboxError} fallback="Could not load the sending mailbox." onRetry={() => void retryMailbox()} onClose={closeCompose} />
		: <div className="flex justify-center py-12"><Loader /></div>;

	return (
		<div className="flex flex-col h-full bg-kumo-base">
			<div className="flex items-center justify-between px-4 py-3 border-b border-kumo-line shrink-0 md:px-6">
				<h2 className="text-base font-semibold text-kumo-default">
					{formTitle}
				</h2>
				<div className="flex items-center gap-1">
					<Button
						variant="ghost"
						shape="square"
						size="sm"
						icon={<XIcon size={18} />}
						onClick={closeCompose}
						disabled={isSending}
						aria-label="Close compose"
					/>
				</div>
			</div>

			<form
				onKeyDownCapture={sendWithKeyboard}
				inert={isSending}
				onDragOver={(event) => {
				if (event.dataTransfer.types.includes("Files")) event.preventDefault();
			}}
			onDrop={(event) => {
				if (!event.dataTransfer.files.length) return;
				event.preventDefault();
				addFiles(event.dataTransfer.files);
			}}
			onSubmit={(e) => handleSend(e, closePanel)}
				className="flex flex-col flex-1 min-h-0 overflow-y-auto"
			>
				<div className="p-4 md:p-6 space-y-4">
					{error && <Banner variant="error" text={error} />}

					<div className="space-y-3">
						<SendingIdentitySelect identities={identities} value={identityId} onChange={chooseIdentity} disabled={isSending || uncertain} />
						<RecipientFields mailboxId={mailboxId} to={to} cc={cc} bcc={bcc} setTo={setTo} setCc={setCc} setBcc={setBcc}
							showCcBcc={showCcBcc} setShowCcBcc={setShowCcBcc} disabled={isSending} />
						<div className="flex items-center gap-2">
							<label className="text-sm font-medium text-kumo-subtle w-14 shrink-0">
								Subject
							</label>
							<div className="flex-1">
								<Input
									type="text"
									placeholder="Email subject"
									size="sm"
									value={subject}
									onChange={(e) => setSubject(e.target.value)}
									required
								/>
							</div>
						</div>
					</div>

					<div className="border border-kumo-line rounded-md overflow-hidden bg-kumo-base">
						<RichTextEditor
							value={body}
							onChange={setBody}
						/>
					</div>
					<ComposeAttachments files={files} disabled={isSending || !initialized} onAdd={addFiles} onRemove={removeFile} />
				</div>

				{/* Footer actions */}
				<div className="mt-auto px-4 py-3 border-t border-kumo-line bg-kumo-fill/30 shrink-0 md:px-6">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Button type="button" variant="ghost" size="sm" onClick={discard} disabled={isSending}>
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
							<TimePicker label="Send later" disabled={!initialized || uncertain || isSavingDraft || isSending || !canSend} onPick={at=>handleSend(undefined,closePanel,at)}/>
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
				</div>
			</form>
		</div>
	);
}
