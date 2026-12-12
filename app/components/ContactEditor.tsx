import { Banner, Button, Dialog, Input } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { contactInput, type Contact } from "shared/contacts";
import { parseRecipients } from "shared/recipients";
import api from "~/services/api";

interface Props {
	mailboxId: string;
	contact?: Partial<Contact>;
	presets?: { name?: string; email: string }[];
	readOnly?: boolean;
	onClose: () => void;
}

export default function ContactEditor({ mailboxId, contact, presets = [], readOnly = false, onClose }: Props) {
	const first = presets[0];
	const [name, setName] = useState(contact?.name || first?.name || first?.email || "");
	const [emails, setEmails] = useState(contact?.emails?.join("\n") || first?.email || "");
	const [organization, setOrganization] = useState(contact?.organization || "");
	const [phone, setPhone] = useState(contact?.phone || "");
	const [notes, setNotes] = useState(contact?.notes || "");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const qc = useQueryClient();

	return (
		<Dialog.Root open onOpenChange={(open) => !open && !saving && onClose()}>
			<Dialog size="sm" className="max-h-[85vh] overflow-y-auto p-5">
				<Dialog.Title className="mb-4 font-semibold">{readOnly ? "Contact" : contact?.id ? "Edit contact" : "New contact"}</Dialog.Title>
				<form className="space-y-3" onSubmit={async (event) => {
					event.preventDefault();
					if (readOnly) return;
					const parsed = parseRecipients(emails);
					const input = contactInput.safeParse({ name, emails: parsed.addresses.map(({ email }) => email), organization, phone, notes });
					if (!input.success || parsed.invalid.length) {
						setError("Check the name and email addresses.");
						return;
					}
					setSaving(true);
					setError("");
					try {
						await api.saveContact(mailboxId, input.data, contact?.id);
						await Promise.all([
							qc.invalidateQueries({ queryKey: ["contacts", mailboxId] }),
							qc.invalidateQueries({ queryKey: ["recipients", mailboxId] }),
						]);
						onClose();
					} catch (error) {
						setError(error instanceof Error ? error.message : "Could not save contact.");
					} finally { setSaving(false); }
				}}>
					{error && <Banner variant="error" text={error} />}
					{presets.length > 1 && <label className="block text-sm">
						Address from message
						<select className="mt-1 block w-full rounded border border-kumo-line bg-kumo-base p-2" aria-label="Address from message"
							onChange={(event) => { const item = presets.find(({ email }) => email === event.target.value); if (item) { setName(item.name || item.email); setEmails(item.email); } }}>
							{presets.map((item) => <option key={item.email} value={item.email}>{item.name ? `${item.name} <${item.email}>` : item.email}</option>)}
						</select>
					</label>}
					<Input label="Name" autoComplete="name" readOnly={readOnly} required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
					<label className="block text-sm">Email addresses
						<textarea className="mt-1 block w-full rounded border border-kumo-line bg-kumo-base p-2" value={emails} readOnly={readOnly} required rows={3} maxLength={6000}
							onChange={(event) => setEmails(event.target.value)} />
					</label>
					<Input label="Organization" autoComplete="organization" readOnly={readOnly} maxLength={200} value={organization} onChange={(event) => setOrganization(event.target.value)} />
					<Input label="Phone" type="tel" readOnly={readOnly} maxLength={100} value={phone} onChange={(event) => setPhone(event.target.value)} />
					<label className="block text-sm">Notes
						<textarea className="mt-1 block w-full rounded border border-kumo-line bg-kumo-base p-2" rows={3} maxLength={4000} value={notes} readOnly={readOnly} onChange={(event) => setNotes(event.target.value)} />
					</label>
					<div className="flex justify-end gap-2">
						<Button type="button" variant="secondary" disabled={saving} onClick={onClose}>{readOnly ? "Close" : "Cancel"}</Button>
						{!readOnly && <Button type="submit" variant="primary" loading={saving}>Save contact</Button>}
					</div>
				</form>
			</Dialog>
		</Dialog.Root>
	);
}
