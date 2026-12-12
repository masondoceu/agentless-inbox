// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Input, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { useEffect, useRef, useState } from "react";
import { redirect, useRouteLoaderData, type LoaderFunctionArgs } from "react-router";
import { useMailbox, useUpdateMailbox } from "~/queries/mailboxes";
import RichTextEditor from "~/components/RichTextEditor";
import { RequestProblem, requestProblem } from "~/components/Recovery";
import { escapeHtml, htmlToPlainText } from "~/lib/utils";
import metadata from "../../package.json";
import DOMPurify from "dompurify";

export function loader({ params }: LoaderFunctionArgs) {
	return redirect("/settings?" + new URLSearchParams({ section: "mailboxes", mailbox: params.mailboxId || "" }));
}

export default function SettingsRoute() { return null; }

export function AccountSettings({ mailboxId }: { mailboxId: string }) {
	const toastManager = useKumoToastManager();
	const { data: mailbox, error, refetch } = useMailbox(mailboxId);
	const updateMailboxMutation = useUpdateMailbox();

	const [displayName, setDisplayName] = useState("");
	const [isSaving, setIsSaving] = useState(false);
	const [signatureEnabled, setSignatureEnabled] = useState(false);
	const [signature, setSignature] = useState("");
	const draft = useRef<{ mailboxId: string; revision?: string; dirty: boolean } | undefined>(undefined);
	const markDirty = () => { if (draft.current) draft.current.dirty = true; };

	useEffect(() => {
		if (mailbox && (draft.current?.mailboxId !== mailbox.id || !draft.current.dirty)) {
			draft.current = { mailboxId: mailbox.id, revision: mailbox.settings_revision, dirty: false };
			setDisplayName(mailbox.settings?.fromName || mailbox.name || "");
			const saved = mailbox.settings?.signature;
			setSignatureEnabled(saved?.enabled || false);
			setSignature(saved?.html ? DOMPurify.sanitize(saved.html, { FORBID_TAGS: ["img", "style"] }) : escapeHtml(saved?.text || ""));
		}
	}, [mailbox]);

	const handleSave = async () => {
		const editing = draft.current;
		if (!mailbox || !mailboxId || isSaving || editing?.mailboxId !== mailboxId) return;
		setIsSaving(true);
		const settings = {
			...mailbox.settings,
			fromName: displayName,
			signature: { enabled: signatureEnabled, html: signature, text: htmlToPlainText(signature) },
		};
		try {
			const saved = await updateMailboxMutation.mutateAsync({ mailboxId, settings, revision: editing.revision });
			editing.revision = saved.settings_revision;
			editing.dirty = false;
			toastManager.add({ title: "Settings saved!" });
		} catch (error) {
			toastManager.add({
				title: requestProblem(error, "Failed to save settings"),
				variant: "error",
			});
		} finally {
			setIsSaving(false);
		}
	};

	if (!mailbox) {
		if (error) return <RequestProblem error={error} fallback="Could not load mailbox settings." onRetry={() => void refetch()} />;
		return (
			<div className="flex justify-center py-20">
				<Loader size="lg" />
			</div>
		);
	}

	if (mailbox.role !== "owner") return <section className="space-y-2 rounded-lg border border-kumo-line bg-kumo-base p-5">
		<h2 className="font-medium">Account</h2>
		<p className="break-all text-sm">{displayName}</p>
		{displayName !== mailbox.email && <p className="break-all text-sm text-kumo-subtle">{mailbox.email}</p>}
	</section>;

	return (
		<div className="space-y-6" data-unsaved={draft.current?.dirty}>
				{/* Account */}
				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5" inert={isSaving}>
					<div className="text-sm font-medium text-kumo-default mb-4">
						Account
					</div>
					<div className="space-y-3">
						<Input
							label="Display Name"
							value={displayName}
							onChange={(e) => { markDirty(); setDisplayName(e.target.value); }}
						/>
						<Input label="Email" type="email" value={mailbox.email} disabled />
					</div>
				</div>

				<section className="rounded-lg border border-kumo-line bg-kumo-base p-5 space-y-3" inert={isSaving}>
					<h2 className="text-sm font-medium">Signature</h2>
					<label className="flex items-center gap-2 text-sm">
						<input type="checkbox" checked={signatureEnabled} onChange={(event) => { markDirty(); setSignatureEnabled(event.target.checked); }} />
						Enable signature
					</label>
					<RichTextEditor value={signature} onChange={(value) => { markDirty(); setSignature(value); }} />
				</section>

				{mailbox.role === "owner" && <div className="flex justify-end">
					<Button variant="primary" onClick={handleSave} loading={isSaving}>
						Save Changes
					</Button>
				</div>}
		</div>
	);
}

export function AboutSettings() {
	const source = useRouteLoaderData<typeof import("../root").loader>("root")?.sourceUrl;
	return <section className="rounded-lg border border-kumo-line bg-kumo-base p-5 text-sm space-y-2">
		<h2 className="font-medium">About</h2>
		<p><a className="text-kumo-link" href={metadata.repository}>{metadata.cloudflare.label}</a> {metadata.version.replace(/^0\.0\./, "v")}</p>
		<p>{metadata.edition}</p>
		<p><a className="text-kumo-link" href={metadata.upstream.repository}>{metadata.upstream.name}</a>{" "}
			<a className="text-kumo-link" href={`${metadata.upstream.repository}/commit/${metadata.upstream.commit}`}>{metadata.upstream.revision}</a></p>
		<p><a className="text-kumo-link" href={import.meta.env.DEV ? "https://www.gnu.org/licenses/agpl-3.0.html" : "/legal.txt"}>{metadata.license}</a></p>
		{source && <p><a className="text-kumo-link underline" href={source} rel="noreferrer">Corresponding source</a></p>}
	</section>;
}
