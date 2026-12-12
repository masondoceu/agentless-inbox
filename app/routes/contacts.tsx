import { Button, Input, Loader, Pagination, useKumoToastManager } from "@cloudflare/kumo";
import { EnvelopeSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useParams } from "react-router";
import { MAX_CONTACT_FILE, type Contact, type ContactFormat } from "shared/contacts";
import { formatAddress } from "shared/recipients";
import ContactEditor from "~/components/ContactEditor";
import { RequestProblem } from "~/components/Recovery";
import { canWriteMail } from "shared/identity";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { queryKeys } from "~/queries/keys";
import api from "~/services/api";

export default function ContactsRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	return mailboxId && <ContactDirectory key={mailboxId} mailboxId={mailboxId} />;
}

function ContactDirectory({ mailboxId }: { mailboxId: string }) {
	const writable = canWriteMail(useMailbox(mailboxId).data?.role);
	const qc = useQueryClient();
	const toast = useKumoToastManager();
	const openCompose = useUIStore((state) => state.openComposeModal);
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState("name");
	const [page, setPage] = useState(1);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [editor, setEditor] = useState<Partial<Contact> | null>(null);
	const [busy, setBusy] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const { data, isPending, error, refetch } = useQuery({
		queryKey: queryKeys.contacts(mailboxId, query, sort, page),
		queryFn: ({ signal }) => api.contacts(mailboxId, query, sort, page, signal),
	});
	const rows = data?.contacts || [];
	const allSelected = rows.length > 0 && rows.every(({ id }) => selected.has(id));

	function select(id: string) {
		setSelected((old) => {
			const next = new Set(old);
			if (next.has(id)) next.delete(id); else next.add(id);
			return next;
		});
	}
	async function changed() {
		await Promise.all([
			qc.invalidateQueries({ queryKey: ["contacts", mailboxId] }),
			qc.invalidateQueries({ queryKey: ["recipients", mailboxId] }),
		]);
	}
	async function action(run: () => Promise<void>) {
		if (busy) return;
		setBusy(true);
		try { await run(); }
		catch (error) { toast.add({ title: error instanceof Error ? error.message : "Could not update contacts.", variant: "error" }); }
		finally { setBusy(false); }
	}
	async function remove(ids: string[]) {
		if (!ids.length || !window.confirm(ids.length === 1 ? "Delete this contact?" : `Delete ${ids.length} contacts?`)) return;
		await action(async () => {
			await api.deleteContacts(mailboxId, ids);
			setSelected(new Set());
			setPage(1);
			await changed();
		});
	}
	async function importFile(file?: File) {
		if (!file) return;
		const ext = file.name.split(".").at(-1)?.toLowerCase();
		if ((ext !== "csv" && ext !== "vcf" && ext !== "vcard") || !file.size || file.size > MAX_CONTACT_FILE) {
			toast.add({ title: "Choose a CSV or vCard file up to 4 MiB.", variant: "error" });
			return;
		}
		await action(async () => {
			const result = await api.importContacts(mailboxId, ext === "csv" ? "csv" : "vcf", file);
			setPage(1);
			await changed();
			const skipped = [result.duplicate && `${result.duplicate} duplicates`, result.invalid && `${result.invalid} invalid`, result.full && `${result.full} over the limit`].filter(Boolean);
			toast.add({ title: `Imported ${result.imported} ${result.imported === 1 ? "contact" : "contacts"}`, ...(skipped.length ? { description: `Skipped ${skipped.join(", ")}` } : {}) });
		});
	}
	async function download(format: ContactFormat) {
		await action(async () => {
			const blob = await api.exportContacts(mailboxId, format, selected.size ? [...selected] : undefined);
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = "contacts." + format;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		});
	}

	return (
		<div className="h-full overflow-auto p-4 md:p-6">
			<div className="mb-4 flex flex-wrap items-center justify-between gap-2">
				<h1 className="text-lg font-semibold">Contacts</h1>
				{writable && <Button variant="primary" size="sm" icon={<PlusIcon size={16} />} onClick={() => setEditor({})}>New contact</Button>}
			</div>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<Input aria-label="Search contacts" placeholder="Search contacts" value={query} maxLength={200} onChange={(event) => { setQuery(event.target.value); setPage(1); setSelected(new Set()); }} />
				<select aria-label="Sort contacts" className="rounded-md border border-kumo-line bg-kumo-base p-2 text-sm" value={sort} onChange={(event) => { setSort(event.target.value); setPage(1); }}>
					<option value="name">Name</option><option value="email">Email</option><option value="updated">Recently updated</option>
				</select>
				<input ref={input} hidden type="file" accept=".csv,.vcf,.vcard" onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ""; }} />
				{writable && <Button variant="secondary" size="sm" disabled={busy} onClick={() => input.current?.click()}>Import</Button>}
				<Button variant="secondary" size="sm" disabled={busy} onClick={() => download("csv")}>Export CSV</Button>
				<Button variant="secondary" size="sm" disabled={busy} onClick={() => download("vcf")}>Export vCard</Button>
				{writable && selected.size > 0 && <Button size="sm" variant="ghost" disabled={busy} icon={<TrashIcon size={16} />} onClick={() => remove([...selected])}>Delete selected</Button>}
			</div>
			{isPending ? <Loader /> : error ? <RequestProblem error={error} fallback="Could not load contacts." onRetry={() => void refetch()} /> :
				rows.length === 0 ? <p className="py-10 text-center text-sm text-kumo-subtle">{query ? "No contacts found" : "No contacts"}</p> :
				<div className="overflow-hidden rounded-md border border-kumo-line">
					<div className="border-b border-kumo-line px-3 py-2"><input type="checkbox" aria-label="Select all contacts on this page" checked={allSelected}
						onChange={() => setSelected((old) => {
							const next = new Set(old);
							for (const { id } of rows) { if (allSelected) next.delete(id); else next.add(id); }
							return next;
						})} /></div>
					{rows.map((contact) => <div key={contact.id} className="flex flex-wrap items-center gap-3 border-b border-kumo-line px-3 py-2 last:border-b-0">
						<input type="checkbox" aria-label={`Select ${contact.name}`} checked={selected.has(contact.id)} onChange={() => select(contact.id)} />
						<div className="min-w-0 flex-1">
							<button type="button" className="break-words text-left text-sm font-medium hover:underline" onClick={() => setEditor(contact)}>{contact.name}</button>
							<div className="break-all text-xs text-kumo-subtle">{contact.emails.join(", ")}</div>
							{contact.organization && <div className="text-xs text-kumo-subtle">{contact.organization}</div>}
						</div>
						{writable && <div className="flex flex-wrap gap-1">
							{contact.emails.length > 1 ? <label className="sr-only" htmlFor={"write-" + contact.id}>Write to {contact.name}</label> : null}
							{contact.emails.length > 1 ? <select id={"write-" + contact.id} className="max-w-44 rounded-md border border-kumo-line bg-kumo-base p-1 text-sm" value=""
								onChange={(event) => { if (event.target.value) openCompose({ mode: "new", recipients: formatAddress({ name: contact.name, email: event.target.value }) }); }}>
								<option value="">Write to…</option>{contact.emails.map((email) => <option key={email} value={email}>{email}</option>)}
							</select> : <Button size="sm" variant="ghost" aria-label={`Write to ${contact.name}`} icon={<EnvelopeSimpleIcon size={16} />}
								onClick={() => openCompose({ mode: "new", recipients: formatAddress({ name: contact.name, email: contact.emails[0] }) })} />}
							<Button size="sm" variant="ghost" aria-label={`Delete ${contact.name}`} icon={<TrashIcon size={16} />} onClick={() => remove([contact.id])} />
						</div>}
					</div>)}
				</div>}
			{(data?.total || 0) > 30 && <div className="mt-4 flex justify-center"><Pagination page={page} setPage={setPage} perPage={30} totalCount={data!.total} /></div>}
			{editor && <ContactEditor mailboxId={mailboxId} contact={editor} readOnly={!writable} onClose={() => setEditor(null)} />}
		</div>
	);
}
