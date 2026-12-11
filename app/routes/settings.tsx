// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Input, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useMailbox, useUpdateMailbox } from "~/queries/mailboxes";
import RichTextEditor from "~/components/RichTextEditor";
import { escapeHtml, htmlToPlainText } from "~/lib/utils";
import metadata from "../../package.json";
import DOMPurify from "dompurify";

export default function SettingsRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const toastManager = useKumoToastManager();
	const { data: mailbox } = useMailbox(mailboxId);
	const updateMailboxMutation = useUpdateMailbox();

	const [displayName, setDisplayName] = useState("");
	const [isSaving, setIsSaving] = useState(false);
	const [signatureEnabled, setSignatureEnabled] = useState(false);
	const [signature, setSignature] = useState("");

	useEffect(() => {
		if (mailbox) {
			setDisplayName(mailbox.settings?.fromName || mailbox.name || "");
			const saved = mailbox.settings?.signature;
			setSignatureEnabled(saved?.enabled || false);
			setSignature(saved?.html ? DOMPurify.sanitize(saved.html, { FORBID_TAGS: ["img", "style"] }) : escapeHtml(saved?.text || ""));
		}
	}, [mailbox]);

	const handleSave = async () => {
		if (!mailbox || !mailboxId) return;
		setIsSaving(true);
		const settings = {
			...mailbox.settings,
			fromName: displayName,
			signature: { enabled: signatureEnabled, html: signature, text: htmlToPlainText(signature) },
		};
		try {
			await updateMailboxMutation.mutateAsync({ mailboxId, settings });
			toastManager.add({ title: "Settings saved!" });
		} catch {
			toastManager.add({
				title: "Failed to save settings",
				variant: "error",
			});
		} finally {
			setIsSaving(false);
		}
	};

	if (!mailbox) {
		return (
			<div className="flex justify-center py-20">
				<Loader size="lg" />
			</div>
		);
	}

	return (
		<div className="max-w-2xl px-4 py-4 md:px-8 md:py-6 h-full overflow-y-auto">
			<div className="mb-6 flex items-center justify-between gap-2">
				<h1 className="text-lg font-semibold text-kumo-default">Settings</h1>
				<Link className="text-sm text-kumo-link hover:underline" to="/preferences">Preferences</Link>
			</div>

			<div className="space-y-6">
				{/* Account */}
				<div className="rounded-lg border border-kumo-line bg-kumo-base p-5">
					<div className="text-sm font-medium text-kumo-default mb-4">
						Account
					</div>
					<div className="space-y-3">
						<Input
							label="Display Name"
							value={displayName}
							onChange={(e) => setDisplayName(e.target.value)}
						/>
						<Input label="Email" type="email" value={mailbox.email} disabled />
					</div>
				</div>

				<section className="rounded-lg border border-kumo-line bg-kumo-base p-5 space-y-3">
					<h2 className="text-sm font-medium">Signature</h2>
					<label className="flex items-center gap-2 text-sm">
						<input type="checkbox" checked={signatureEnabled} onChange={(event) => setSignatureEnabled(event.target.checked)} />
						Enable signature
					</label>
					<RichTextEditor value={signature} onChange={setSignature} />
				</section>

				<div className="flex justify-end">
					<Button variant="primary" onClick={handleSave} loading={isSaving}>
						Save Changes
					</Button>
				</div>
				<section className="rounded-lg border border-kumo-line bg-kumo-base p-5 text-sm space-y-2">
					<h2 className="font-medium">About</h2>
					<p><a className="text-kumo-link" href={metadata.repository}>{metadata.cloudflare.label}</a> {metadata.version.replace(/^0\.0\./, "v")}</p>
					<p>{metadata.edition}</p>
					<p><a className="text-kumo-link" href={metadata.upstream.repository}>{metadata.upstream.name}</a>{" "}
						<a className="text-kumo-link" href={`${metadata.upstream.repository}/commit/${metadata.upstream.commit}`}>{metadata.upstream.revision}</a></p>
					<p>{metadata.license}</p>
				</section>
			</div>
		</div>
	);
}
