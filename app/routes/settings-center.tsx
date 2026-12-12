import { Button, Input, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { Link, useBeforeUnload, useBlocker, useSearchParams } from "react-router";
import DOMPurify from "dompurify";
import type { InstanceUser, MailboxAlias, MailboxRole, SendingIdentity } from "shared/identity";
import { RequestProblem, requestProblem } from "~/components/Recovery";
import RichTextEditor from "~/components/RichTextEditor";
import { sessionInvalid, useSession } from "~/lib/session";
import { escapeHtml, htmlToPlainText } from "~/lib/utils";
import { useIdentities, useMailboxes } from "~/queries/mailboxes";
import api, { ApiError } from "~/services/api";
import { MailboxLayout } from "./mailbox";
import Postmaster from "./postmaster";
import { PreferencesSettings } from "./preferences";
import { AboutSettings, AccountSettings } from "./settings";

const panel = "space-y-3 rounded-lg border border-kumo-line bg-kumo-base p-4 sm:p-5";
const select = "min-w-0 max-w-full rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 text-sm";
const row = "flex flex-wrap items-center justify-between gap-2 border-t border-kumo-line py-2 text-sm";
const roles = ["owner", "member", "reader"] as const;
const label = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);

function actions(keys: (string | boolean)[]) {
	const toast = useKumoToastManager();
	const client = useQueryClient();
	return useMutation({
		mutationFn: (action: () => Promise<unknown>) => action(),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: keys });
			void client.invalidateQueries({ queryKey: ["administration", "audit"] });
			if (keys[0] === "permissions" || keys[1] === "users") {
				void client.invalidateQueries({ queryKey: ["administration", "mailboxes"] });
				if (keys[0] === "permissions") void client.invalidateQueries({ queryKey: ["administration", "users"] });
				else void client.invalidateQueries({ queryKey: ["permissions"] });
			}
			if (keys[0] === "aliases") void client.invalidateQueries({ queryKey: ["identities", keys[1]] });
		},
		onError: (error) => {
			if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: keys });
			toast.add({ title: requestProblem(error, "Could not save changes."), variant: "error" });
		},
	});
}

function Loading({ error, retry }: { error: unknown; retry: () => void }) {
	return error ? <RequestProblem error={error} fallback="Could not load settings." onRetry={retry} /> : <Loader />;
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
	return <section className={panel}><h2 className="font-medium">{title}</h2>{children}</section>;
}

function RoleOptions() {
	return roles.map((role) => <option key={role} value={role}>{label(role)}</option>);
}

function Permissions({ mailbox, administrative }: { mailbox: string; administrative: boolean }) {
	const key = ["permissions", mailbox, administrative];
	const query = useQuery({ queryKey: key, queryFn: () => api.permissions(mailbox, administrative) });
	const action = actions(["permissions", mailbox]);
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<MailboxRole>("reader");
	const data = query.data;
	if (!data) return <Loading error={query.error} retry={() => void query.refetch()} />;
	return <Panel title="Permissions">
		{data.grants.map((item) => <div key={item.userId} className={row}>
			<span className="break-all">{item.email}</span>
			<div className="flex gap-2">
				<select className={select} aria-label={`Role for ${item.email}`} value={item.role} disabled={action.isPending}
					onChange={(event) => {
						const role = event.target.value as MailboxRole;
						action.mutate(() => api.changePermission(mailbox, administrative, { userId: item.userId, role, revision: data.revision }));
					}}><RoleOptions /></select>
				<Button variant="secondary" size="sm" disabled={action.isPending} onClick={() => {
					if (window.confirm(`Revoke mailbox access for ${item.email}?`)) action.mutate(() =>
						api.changePermission(mailbox, administrative, { userId: item.userId, role: null, revision: data.revision }));
				}}>Revoke</Button>
			</div>
		</div>)}
		<form data-unsaved={!!email} inert={action.isPending} className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
			event.preventDefault();
			action.mutate(() => api.changePermission(mailbox, administrative, { email, role, revision: data.revision }), {
				onSuccess: () => setEmail(""),
			});
		}}>
			<Input className="min-w-0 flex-1" label="User email" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
			<select className={select} aria-label="New role" value={role} onChange={(event) => setRole(event.target.value as MailboxRole)}><RoleOptions /></select>
			<Button type="submit" variant="primary" loading={action.isPending}>Grant access</Button>
		</form>
	</Panel>;
}

function Aliases({ mailbox, administrative }: { mailbox: string; administrative: boolean }) {
	const key = ["aliases", mailbox, administrative];
	const query = useQuery({ queryKey: key, queryFn: () => api.aliases(mailbox, administrative) });
	const action = actions(["aliases", mailbox]);
	const [draft, setDraft] = useState<(MailboxAlias & { previous?: string }) | undefined>();
	if (!query.data) return <Loading error={query.error} retry={() => void query.refetch()} />;
	return <Panel title="Aliases">
		{query.data.map((alias) => <div key={alias.address} className={row}>
			<span className="break-all">{alias.address}</span>
			<span className="text-kumo-subtle">{alias.active ? "Active" : "Disabled"}</span>
			{administrative && <div className="flex gap-2">
				<Button variant="secondary" size="sm" disabled={action.isPending || !!draft} onClick={() => setDraft({ ...alias, previous: alias.address })}>Edit</Button>
				<Button variant="secondary" size="sm" disabled={action.isPending || !!draft} onClick={() => {
					if (window.confirm(`Remove alias ${alias.address}?`)) action.mutate(() => api.removeAlias(mailbox, alias.address));
				}}>Remove</Button>
			</div>}
		</div>)}
		{administrative && (draft ? <form data-unsaved inert={action.isPending} className="space-y-3" onSubmit={(event) => {
			event.preventDefault();
			action.mutate(() => api.saveAlias(mailbox, { address: draft.address, active: draft.active }, draft.previous), {
				onSuccess: () => setDraft(undefined),
			});
		}}>
			<Input label="Alias address" type="email" required value={draft.address} onChange={(event) => setDraft({ ...draft, address: event.target.value })} />
			<label className="flex gap-2 text-sm"><input type="checkbox" checked={draft.active} onChange={(event) => setDraft({ ...draft, active: event.target.checked })} /> Active</label>
			<div className="flex gap-2"><Button type="submit" variant="primary" loading={action.isPending}>Save alias</Button>
				<Button type="button" variant="secondary" onClick={() => setDraft(undefined)}>Cancel</Button></div>
		</form> : <Button variant="secondary" onClick={() => setDraft({ address: "", active: true })}>Add alias</Button>)}
		{!administrative && !query.data.length && <p className="text-sm text-kumo-subtle">No aliases</p>}
	</Panel>;
}

function Identities({ mailbox }: { mailbox: string }) {
	const query = useIdentities(mailbox);
	const aliases = useQuery({ queryKey: ["aliases", mailbox, false], queryFn: () => api.aliases(mailbox, false) });
	const action = actions(["identities", mailbox]);
	const [draft, setDraft] = useState<SendingIdentity>();
	if (!query.data || !aliases.data) return <Loading error={query.error || aliases.error} retry={() => { void query.refetch(); void aliases.refetch(); }} />;
	const addresses = aliases.data.filter(({ active, address }) => active && !query.data.some(({ email, id }) => email === address && id !== draft?.id));
	return <Panel title="Identities">
		{query.data.map((identity) => <div key={identity.id} className={row}>
			<span className="break-all">{identity.email}</span>
			<span className="text-kumo-subtle">{identity.default ? "Default" : identity.active ? "Active" : "Disabled"}</span>
			<div className="flex gap-2">
				<Button size="sm" variant="secondary" disabled={action.isPending || !!draft || (identity.id !== "primary" && !aliases.data.some((item) => item.address === identity.email && item.active))} onClick={() => setDraft({
					...identity, signature: { ...identity.signature, html: identity.signature.html
						? DOMPurify.sanitize(identity.signature.html, { FORBID_TAGS: ["img", "style"] }) : escapeHtml(identity.signature.text || "") },
				})}>Edit</Button>
				{identity.id !== "primary" && <Button size="sm" variant="secondary" disabled={action.isPending || !!draft} onClick={() => {
					if (window.confirm(`Remove sending identity ${identity.email}?`)) action.mutate(() => api.removeIdentity(mailbox, identity.id));
				}}>Remove</Button>}
			</div>
		</div>)}
		{draft ? <form data-unsaved inert={action.isPending} className="space-y-3" onSubmit={(event) => {
			event.preventDefault();
			action.mutate(() => api.saveIdentity(mailbox, draft), { onSuccess: () => setDraft(undefined) });
		}}>
			{draft.id !== "primary" && <><label className="flex items-center gap-2 text-sm">Sender address
				<select className={select} disabled={query.data.some((identity) => identity.id === draft.id)} value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} required>
					{!addresses.some(({ address }) => address === draft.email) && <option value={draft.email}>{draft.email}</option>}
					{addresses.map(({ address }) => <option key={address}>{address}</option>)}
				</select>
			</label><Input label="Sender name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></>}
			<Input label="Reply-To" type="email" value={draft.replyTo} onChange={(event) => setDraft({ ...draft, replyTo: event.target.value })} />
			<label className="flex gap-2 text-sm"><input type="checkbox" checked={draft.active} onChange={(event) => setDraft({ ...draft, active: event.target.checked, default: event.target.checked && draft.default })} /> Active</label>
			<label className="flex gap-2 text-sm"><input type="checkbox" checked={draft.default} disabled={!draft.active} onChange={(event) => setDraft({ ...draft, default: event.target.checked })} /> Default identity</label>
			{draft.id !== "primary" && <><label className="flex gap-2 text-sm"><input type="checkbox" checked={draft.signature.enabled}
				onChange={(event) => setDraft({ ...draft, signature: { ...draft.signature, enabled: event.target.checked } })} /> Enable signature</label>
				<RichTextEditor value={draft.signature.html || ""} onChange={(html) =>
					setDraft((value) => value && ({ ...value, signature: { ...value.signature, html, text: htmlToPlainText(html) } }))} /></>}
			<div className="flex gap-2"><Button type="submit" variant="primary" loading={action.isPending}>Save identity</Button>
				<Button type="button" variant="secondary" onClick={() => setDraft(undefined)}>Cancel</Button></div>
		</form> : addresses.length > 0 && <Button variant="secondary" onClick={() => setDraft({
			id: crypto.randomUUID(), email: addresses[0].address, name: "", replyTo: "", active: true, default: false, signature: { enabled: false },
		})}>Add sending identity</Button>}
	</Panel>;
}

function Users() {
	const [after, setAfter] = useState("");
	const [editing, setEditing] = useState<InstanceUser>();
	const key = ["administration", "users", after];
	const query = useQuery({ queryKey: key, queryFn: () => api.adminUsers(after) });
	const action = actions(["administration", "users"]);
	if (!query.data) return <Loading error={query.error} retry={() => void query.refetch()} />;
	return <Panel title="Users">
		{query.data.users.map((user) => <div key={user.id} className={row}>
			<div className="min-w-0 break-all"><span className="font-medium">{user.name}</span> <span className="text-kumo-subtle">{user.email}</span></div>
			<div className="flex items-center gap-2"><span>{label(user.status)}{user.admin ? " - Administrator" : ""}</span>
				<Button size="sm" variant="secondary" disabled={!!editing || action.isPending} onClick={() => setEditing(user)}>Edit</Button></div>
		</div>)}
		{editing && <form data-unsaved inert={action.isPending} className="space-y-3 border-t border-kumo-line pt-3" onSubmit={(event) => {
			event.preventDefault();
			const current = query.data?.users.find(({ id }) => id === editing.id);
			if (current && (current.status === "active" && editing.status !== "active" || current.admin !== editing.admin)
				&& !window.confirm(`Change access for ${editing.email}?`)) return;
			action.mutate(() => api.changeUser(editing), { onSuccess: () => setEditing(undefined) });
		}}>
			<p className="break-all text-sm font-medium">{editing.email}</p>
			<select className={select} aria-label="User status" value={editing.status} onChange={(event) =>
				setEditing({ ...editing, status: event.target.value as InstanceUser["status"] })}>
				<option value="pending">Pending</option><option value="active">Active</option><option value="disabled">Disabled</option>
			</select>
			<label className="flex gap-2 text-sm"><input type="checkbox" checked={editing.admin} onChange={(event) => setEditing({ ...editing, admin: event.target.checked })} /> Administrator</label>
			<div className="flex gap-2"><Button type="submit" variant="primary" loading={action.isPending}>Save user</Button>
				<Button type="button" variant="secondary" onClick={() => setEditing(undefined)}>Cancel</Button></div>
		</form>}
		{!editing && (after || query.data.next) && <div className="flex gap-2">
			{after && <Button variant="secondary" onClick={() => { setAfter(""); setEditing(undefined); }}>First page</Button>}
			{query.data.next && <Button variant="secondary" onClick={() => { setAfter(query.data.next!); setEditing(undefined); }}>Next page</Button>}
		</div>}
	</Panel>;
}

function MailboxAdmin() {
	const query = useQuery({ queryKey: ["administration", "mailboxes"], queryFn: api.adminMailboxes });
	const action = actions(["administration", "mailboxes"]);
	const [selected, setSelected] = useState("");
	const details = useRef<HTMLDivElement>(null);
	const canSwitch = () => !details.current?.querySelector("[data-unsaved=true]") || window.confirm("Discard unsaved changes?");
	const [address, setAddress] = useState("");
	const [name, setName] = useState("");
	const current = query.data?.find(({ id }) => id === selected);
	if (!query.data) return <Loading error={query.error} retry={() => void query.refetch()} />;
	return <>
		<Panel title="Mailboxes">
			<form data-unsaved={!!(address || name)} inert={action.isPending} className="grid items-end gap-2 lg:grid-cols-[1fr_1fr_auto]" onSubmit={(event) => {
				event.preventDefault();
				if (!canSwitch()) return;
				action.mutate(() => api.createMailbox(address.trim(), name.trim() || address.trim()), {
					onSuccess: () => { setSelected(address.trim().toLowerCase()); setAddress(""); setName(""); },
				});
			}}>
				<Input className="flex-1" label="Mailbox address" value={address} type="email" required onChange={(event) => setAddress(event.target.value)} />
				<Input className="flex-1" label="Display name" value={name} onChange={(event) => setName(event.target.value)} />
				<Button variant="primary" className="justify-self-start" type="submit" loading={action.isPending}>Create mailbox</Button>
			</form>
			<label className="flex flex-wrap items-center gap-2 text-sm">Manage mailbox
				<select className={select} aria-label="Manage mailbox" value={current?.id || ""} disabled={action.isPending} onChange={(event) => { if (canSwitch()) setSelected(event.target.value); }}>
					<option value="">Select mailbox</option>
					{query.data.map(({ id, owners }) => <option key={id} value={id}>{id}{owners ? "" : " - Unassigned"}</option>)}
				</select>
			</label>
			{current && <Button variant="secondary" disabled={action.isPending} onClick={() => {
				if (window.confirm(`Permanently delete ${current.id} and all its correspondence?`)) {
					action.mutate(() => api.adminRemoveMailbox(current.id), { onSuccess: () => setSelected("") });
				}
			}}>Delete mailbox</Button>}
		</Panel>
		{current && <div ref={details} className="space-y-4" key={current.id}>
			<Permissions mailbox={current.id} administrative />
			<Aliases mailbox={current.id} administrative />
		</div>}
	</>;
}

function Domains() {
	const query = useQuery({ queryKey: ["administration", "domains"], queryFn: api.adminDomains });
	return <Panel title="Domains">{query.data ? <ul className="space-y-1 text-sm">{query.data.map((domain) => <li key={domain}>{domain}</li>)}</ul>
		: <Loading error={query.error} retry={() => void query.refetch()} />}</Panel>;
}

function AuditLog() {
	const [before, setBefore] = useState<number>();
	const query = useQuery({ queryKey: ["administration", "audit", before], queryFn: () => api.audit(before) });
	if (!query.data) return <Loading error={query.error} retry={() => void query.refetch()} />;
	return <Panel title="Audit log">
		{!query.data.entries.length && <p className="text-sm text-kumo-subtle">No audit entries</p>}
		{query.data.entries.map((entry) => <div key={entry.id} className={row}>
			<div className="min-w-0 break-all"><p>{entry.operation} - {entry.result}</p><p className="text-kumo-subtle">{entry.resource}</p></div>
			<time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString()}</time>
			<details className="w-full text-kumo-subtle"><summary>Details</summary><p className="break-all">{entry.actor} - {entry.request_id}</p></details>
		</div>)}
		<div className="flex gap-2">
			{before && <Button variant="secondary" onClick={() => setBefore(undefined)}>Latest</Button>}
			{query.data.next && <Button variant="secondary" onClick={() => setBefore(query.data.next!)}>Older entries</Button>}
		</div>
	</Panel>;
}

export default function SettingsCenter() {
	const [params, setParams] = useSearchParams();
	const session = useSession();
	const mailboxes = useMailboxes();
	const requested = params.get("mailbox")?.toLowerCase();
	const current = requested ? mailboxes.data?.find(({ id }) => id === requested) : mailboxes.data?.[0];
	const content = useRef<HTMLDivElement>(null);
	const dirty = () => !sessionInvalid() && !!content.current?.querySelector("[data-unsaved=true]");
	useBlocker(() => dirty() && !window.confirm("Discard unsaved changes?"));
	useBeforeUnload((event) => { if (dirty()) event.preventDefault(); });
	const sections = ["general", "mailboxes", ...(session?.admin ? ["administration"] : []), "about"];
	const section = sections.find((item) => item === params.get("section")) || "general";
	const adminTabs = ["Users", "Mailboxes", "Domains", "Audit log"];
	const adminTab = adminTabs.find((item) => item === params.get("view")) || adminTabs[0];
	function change(key: string, value: string) {
		setParams((old) => { const next = new URLSearchParams(old); next.set(key, value); return next; });
	}
	return <MailboxLayout settingsMailbox={params.has("mailbox") ? current?.id : undefined}>
		<div className="h-full overflow-y-auto [scrollbar-gutter:stable] px-4 py-4 md:px-8 md:py-6">
			<div className="mx-auto grid max-w-5xl gap-4 md:grid-cols-[11rem_minmax(0,1fr)] md:gap-7">
				<nav aria-label="Settings sections" className="flex flex-wrap items-start gap-2 md:flex-col">
					{sections.map((item) => <Link key={item} to={"?" + new URLSearchParams({ ...Object.fromEntries(params), section: item })}
						aria-current={section === item ? "page" : undefined}
						className={`rounded-md px-3 py-2 text-sm hover:bg-kumo-tint ${section === item ? "bg-kumo-fill font-medium" : ""}`}>
						{label(item)}
					</Link>)}
				</nav>
				<div ref={content} className="min-w-0 space-y-4">
					{section === "general" && <PreferencesSettings />}
					{section === "about" && <AboutSettings />}
					{section === "mailboxes" && <><h1 className="text-lg font-semibold">Mailbox settings</h1>
						{mailboxes.data?.length ? <><label className="flex flex-wrap items-center gap-2 text-sm">Mailbox
							<select className={select} aria-label="Mailbox" value={current?.id || ""} onChange={(event) => change("mailbox", event.target.value)}>
								{!current && <option value="" disabled>Select mailbox</option>}
								{mailboxes.data?.map(({ id, email }) => <option key={id} value={id}>{email}</option>)}
							</select>{current && <span className="text-kumo-subtle">{label(current.role || "reader")}</span>}
						</label>{current && <div key={current.id} className="space-y-4">
							<AccountSettings mailboxId={current.id} />
							{current.role === "owner" && <><Identities mailbox={current.id} /><Permissions mailbox={current.id} administrative={false} /></>}
							<Aliases mailbox={current.id} administrative={false} />
							{current.role === "owner" && <Postmaster mailbox={current.id} />}
						</div>}</> : mailboxes.data ? <p className="text-sm text-kumo-subtle">No assigned mailboxes</p>
							: <Loading error={mailboxes.error} retry={() => void mailboxes.refetch()} />}</>}
					{section === "administration" && session?.admin && <><h1 className="text-lg font-semibold">Administration</h1>
						<nav aria-label="Administration" className="flex flex-wrap gap-2">
							{adminTabs.map((item) => <Button key={item} onClick={() => change("view", item)} variant={adminTab === item ? "secondary" : "ghost"}
								aria-pressed={adminTab === item}>{item}</Button>)}
						</nav>
						{adminTab === "Users" ? <Users /> : adminTab === "Mailboxes" ? <MailboxAdmin /> : adminTab === "Domains" ? <Domains /> : <AuditLog />}</>}
				</div>
			</div>
		</div>
	</MailboxLayout>;
}
