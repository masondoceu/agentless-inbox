// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Config, Manual, Preview, Run } from "shared/postmaster";
import type { Email, Folder, Mailbox } from "~/types";
import type { Contact, ContactFormat, ContactInput, RecipientSuggestion } from "shared/contacts";
import type { MailActivity, MailArrival } from "shared/mail-activity";
import { mailboxSegment, sessionKey, type AuditEntry, type InstanceUser, type MailboxAlias, type MailboxGrant, type MailboxRole, type SendingIdentity, type Session } from "shared/identity";
import { browserSession, invalidateSession, sessionSignal } from "~/lib/session";

const REQUEST_TIMEOUT_MS = 30_000;

export class ApiError extends Error {
	status: number;
	body: Record<string, unknown>;
	diagnosticId?: string;

	constructor(status: number, body: Record<string, unknown>, diagnosticId?: string) {
		super(typeof body.error === "string" ? body.error : `Request failed (${status}).`);
		this.name = "ApiError";
		this.status = status;
		this.body = body;
		this.diagnosticId = diagnosticId && /^[0-9a-f-]{36}$/i.test(diagnosticId) ? diagnosticId : undefined;
	}
}

function invalidResponse(): never {
	throw new Error("The server returned an invalid response.");
}

async function request<T>(
	url: string,
	options: RequestInit = {},
	responseType?: "blob",
): Promise<T> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	// Combine caller signal (e.g. TanStack Query abort) with our timeout signal
	const signal = AbortSignal.any([sessionSignal(), controller.signal, ...(options.signal ? [options.signal] : [])]);
	const session = browserSession();
	const expected = session && sessionKey(session);

	try {
		const res = await fetch(url, {
			...options,
			signal,
			headers: {
				"Content-Type": "application/json",
				...(expected ? { "X-Agentless-Session": expected } : {}),
				...(options.headers as Record<string, string>),
			},
		});
		const responseSession = res.headers.get("x-agentless-session");
		if (expected && responseSession && responseSession !== expected) {
			invalidateSession(true, responseSession.split(".", 1)[0] !== session?.id);
			throw new ApiError(409, { code: "session_changed", error: "Session changed." });
		}

		if (!res.ok) {
			const body: unknown = await res.json().catch(() => null);
			const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
			if (code === "session_changed") invalidateSession(true);
			if (res.status === 401 || (res.status === 403 && !responseSession) || code === "access_session_expired" || code === "access_session_required" || code === "access_denied" || code === "account_unavailable") {
				invalidateSession(false);
			}
			throw new ApiError(res.status, body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {}, res.headers.get("x-request-id") ?? undefined);
		}

		if (res.status === 204) return undefined as T;

		const contentType = res.headers.get("content-type") ?? "";
		if (res.redirected && contentType.includes("text/html")) {
			invalidateSession(false);
			throw new ApiError(401, { code: "access_session_required", error: "Sign in to continue." });
		}
		if (responseType === "blob" && !contentType.includes("text/html")) return await res.blob() as T;
		if (!contentType.includes("application/json")) return invalidResponse();
		const body: unknown = await res.json().catch(() => invalidResponse());
		if (!body || typeof body !== "object") return invalidResponse();
		return body as T;
	} finally {
		clearTimeout(timeout);
	}
}

function get<T>(url: string, opts?: { params?: Record<string, string>; responseType?: "blob"; signal?: AbortSignal }) {
	const query = opts?.params ? `?${new URLSearchParams(opts.params)}` : "";
	return request<T>(`${url}${query}`, {
		method: "GET",
		signal: opts?.signal,
		...(opts?.responseType === "blob" ? { headers: { Accept: "*/*" } } : {}),
	}, opts?.responseType);
}

function post<T>(url: string, body?: unknown, opts?: { signal?: AbortSignal; responseType?: "blob" }) {
	return request<T>(url, {
		method: "POST",
		signal: opts?.signal,
		body: body != null ? JSON.stringify(body) : undefined,
	}, opts?.responseType);
}

function put<T>(url: string, body?: unknown) {
	return request<T>(url, {
		method: "PUT",
		body: body != null ? JSON.stringify(body) : undefined,
	});
}

function del<T>(url: string) {
	return request<T>(url, { method: "DELETE" });
}

// ---------- Typed response shapes ----------

interface EmailListResponse {
	emails: Email[];
	totalCount: number;
}

async function send(url: string, email: unknown) {
	const result = await post<{ id: string; status: string }>(url, email);
	if (!result || !["sent","queued"].includes(result.status) || typeof result.id !== "string" || !result.id) invalidResponse();
	return result;
}

function list<T>(items: T[]): T[] {
	if (!Array.isArray(items)) return invalidResponse();
	return items;
}

function emailResults(data: EmailListResponse | Email[]) {
	const rows = Array.isArray(data) ? data : data?.emails;
	if (!Array.isArray(rows) || rows.some((row) => !row || typeof row.id !== "string")
		|| (!Array.isArray(data) && (!Number.isSafeInteger(data.totalCount) || data.totalCount < 0))) return invalidResponse();
	return data;
}

export interface DraftInput {
	to?: string;
	cc?: string;
	bcc?: string;
	subject?: string;
	body: string;
	in_reply_to?: string;
	references?: string[];
	thread_id?: string;
	draft_id?: string;
	revision?: number;
	write_id?: string;
	compose_mode?: string;
	identity_id?: string;
	signature_body?: string;
	attachments?: { content: string; filename: string; type: string; disposition: "attachment" | "inline"; contentId?: string }[];
}

// ---------- API client ----------

const adminPath = "/api/v1/administration";
export type Job={id:string;draft:string|null;actor:string;state:string;reason:string|null;due:number|null;version:number;subject:string;deferred:number};
const mailboxPath = (id: string, administrative = false) => `${administrative ? adminPath : "/api/v1"}/mailboxes/${mailboxSegment(id)}`;

const api = {
	session: () => get<Session>("/api/v1/session"),
	identities: (mailbox: string) => get<SendingIdentity[]>(mailboxPath(mailbox) + "/identities").then(list),
	saveIdentity: (mailbox: string, identity: SendingIdentity) => {
		const { id, ...data } = identity;
		return put<void>(mailboxPath(mailbox) + "/identities/" + encodeURIComponent(id), data);
	},
	removeIdentity: (mailbox: string, id: string) => del<void>(mailboxPath(mailbox) + "/identities/" + encodeURIComponent(id)),
	permissions: (mailbox: string, administrative: boolean) =>
		get<{ grants: MailboxGrant[]; revision: number }>(mailboxPath(mailbox, administrative) + "/permissions"),
	changePermission: (mailbox: string, administrative: boolean, change: { userId?: string; email?: string; role: MailboxRole | null; revision: number }) =>
		put<void>(mailboxPath(mailbox, administrative) + "/permissions", change),
	aliases: (mailbox: string, administrative: boolean) => get<MailboxAlias[]>(mailboxPath(mailbox, administrative) + "/aliases").then(list),
	saveAlias: (mailbox: string, alias: MailboxAlias, previous?: string) =>
		put<void>(mailboxPath(mailbox, true) + "/aliases", { ...alias, previous }),
	removeAlias: (mailbox: string, address: string) => del<void>(mailboxPath(mailbox, true) + "/aliases/" + encodeURIComponent(address)),
	adminUsers: (after: string) => get<{ users: InstanceUser[]; next: string | null }>(adminPath + "/users", { params: { after } }),
	changeUser: (user: InstanceUser) => put<void>(adminPath + "/users/" + encodeURIComponent(user.id),
		{ status: user.status, admin: user.admin, revision: user.revision }),
	adminMailboxes: () => get<{ id: string; members: number; owners: number }[]>(adminPath + "/mailboxes").then(list),
	adminRemoveMailbox: (mailbox: string) => del<void>(mailboxPath(mailbox, true)),
	adminDomains: () => get<string[]>(adminPath + "/domains").then(list),
	audit: (before?: number) => get<{ entries: AuditEntry[]; next: number | null }>(adminPath + "/audit",
		{ params: before ? { before: String(before) } : {} }),
	mailActivity: (signal?: AbortSignal) => get<MailActivity[]>("/api/v1/mail-activity", { signal }).then(list),
	mailArrivals: (mailboxId: string, after: number, through: number, preview: boolean) =>
		get<MailArrival[]>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/arrivals`, {
			params: { after: String(after), through: String(through), preview: preview ? "yes" : "no" },
		}),
	contacts: (mailboxId: string, query: string, sort: string, page: number, signal?: AbortSignal) =>
		get<{ contacts: Contact[]; total: number }>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts`, { params: { q: query, sort, page: String(page) }, signal }),
	saveContact: (mailboxId: string, input: ContactInput, id?: string) => id
		? put<Contact>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts/${encodeURIComponent(id)}`, input)
		: post<Contact>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts`, input),
	deleteContacts: (mailboxId: string, ids: string[]) =>
		post<{ deleted: number }>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts/delete`, { ids }),
	importContacts: (mailboxId: string, format: ContactFormat, file: File) =>
		request<{ imported: number; duplicate: number; invalid: number; full: number }>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts/import?format=${format}`, {
			method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" },
		}),
	exportContacts: (mailboxId: string, format: ContactFormat, ids?: string[]) =>
		post<Blob>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts/export`, { format, ids }, { responseType: "blob" }),
	recipients: (mailboxId: string, query: string, signal?: AbortSignal) =>
		get<RecipientSuggestion[]>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/recipients`, { params: { q: query }, signal }),
	unified: (view: "inbox" | "search", params: Record<string, string>, cursor?: string, signal?: AbortSignal) =>
		get<{ emails: (Email & { mailboxId: string })[]; next: string | null; start: string; unread: number }>("/api/v1/inboxes", { params: { ...params, view, ...(cursor ? { cursor } : {}) }, signal }),
	unifiedBulk: (view: "inbox" | "search", action: string, items: { mailboxId: string; id: string }[]) =>
		post<{ results: { mailboxId: string; affected?: number; error?: string }[] }>("/api/v1/inboxes/bulk", { view, action, items }),
	// Config
	getConfig: () =>
		get<{ domains: string[]; emailAddresses: string[] }>("/api/v1/config"),

	// Mailboxes
	listMailboxes: () => get<Mailbox[]>("/api/v1/mailboxes").then(list),
	createMailbox: (email: string, name: string, ownerId?: string) =>
		post<Mailbox>("/api/v1/mailboxes", { email, name, ownerId }),
	getMailbox: (mailboxId: string) =>
		get<Mailbox>(mailboxPath(mailboxId)),
	updateMailbox: (mailboxId: string, settings: unknown, revision?: string) =>
		put<Mailbox>(mailboxPath(mailboxId), { settings, revision }),
	deleteMailbox: (mailboxId: string) =>
		del<void>(mailboxPath(mailboxId)),

	// Emails
	listEmails: (mailboxId: string, params: Record<string, string>, opts?: { signal?: AbortSignal }) =>
		get<EmailListResponse | Email[]>(`${mailboxPath(mailboxId)}/emails`, { params, signal: opts?.signal }).then(emailResults),
	outbox:(box:string)=>get<Job[]>(mailboxPath(box)+"/outbox").then(list),
	changeJob:(box:string,input:{id:string;version:number;action:string;at?:number})=>post(mailboxPath(box)+"/outbox",input),
	sendEmail: (mailboxId: string, email: unknown) =>
		send(`${mailboxPath(mailboxId)}/emails`, email),
	getEmail: (mailboxId: string, id: string, opts?: { signal?: AbortSignal }) =>
		get<Email>(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(id)}`, { signal: opts?.signal }).then((item) =>
			item && item.id === id && typeof item.sender === "string" && Array.isArray(item.attachments) ? item : invalidResponse()),
	updateEmail: (mailboxId: string, id: string, data: unknown) =>
		put<Email>(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(id)}`, data),
	deleteEmail: (mailboxId: string, id: string, revision?: number) =>
		del<void>(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(id)}${revision === undefined ? "" : "?revision=" + revision}`),
	moveEmail: (mailboxId: string, id: string, folderId: string) =>
		post<void>(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(id)}/move`, { folderId }),
	bulk: (mailboxId: string, selection: { wakeAt?:number; ids: string[]; folder?: string; threaded: boolean; action: string; folderId?: string }) =>
		post<{ affected: number }>(`${mailboxPath(mailboxId)}/bulk`, selection),
	getThread: (mailboxId: string, threadId: string, opts?: { signal?: AbortSignal }) =>
		get<Email[]>(`${mailboxPath(mailboxId)}/threads/${encodeURIComponent(threadId)}`, { signal: opts?.signal }).then(list),
	markThreadRead: (mailboxId: string, threadId: string) =>
		post<void>(`${mailboxPath(mailboxId)}/threads/${encodeURIComponent(threadId)}/read`),
	getAttachment: (mailboxId: string, emailId: string, attachmentId: string) =>
		get<Blob>(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`, { responseType: "blob" }),
	getInlineImage: (path: string, signal: AbortSignal) => get<Blob>(path, { responseType: "blob", signal }),
	saveDraft: (mailboxId: string, draft: DraftInput) =>
		post<{ id: string; draft_id: string; revision: number }>(`${mailboxPath(mailboxId)}/drafts`, draft).then((result) =>
			result && typeof result.id === "string" && (!draft.draft_id || result.id === draft.draft_id)
				&& Number.isSafeInteger(result.revision) && result.revision > 0 ? result : invalidResponse()),
	importEmail: (mailboxId: string, file: File) =>
		request<{ id: string }>(`${mailboxPath(mailboxId)}/import`, {
			method: "POST", body: file, headers: { "Content-Type": "message/rfc822" },
		}),
	replyToEmail: (mailboxId: string, emailId: string, email: unknown) =>
		send(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(emailId)}/reply`, email),
	forwardEmail: (mailboxId: string, emailId: string, email: unknown) =>
		send(`${mailboxPath(mailboxId)}/emails/${encodeURIComponent(emailId)}/forward`, email),

	postmaster: (box:string) => get<{config:Config;policy:{forward:string[];replies:boolean}}>(mailboxPath(box)+"/postmaster"),
	saveRules: (box:string, config:Config) => put<Config>(mailboxPath(box)+"/postmaster",config),
	runRules: (box:string, input:Manual) => post<Preview>(mailboxPath(box)+"/postmaster/run",input),
	ruleRuns: (box:string, before?:number) => get<Run[]>(mailboxPath(box)+"/postmaster/runs"+(before?"?before="+before:"")),

	// Folders
	listFolders: (mailboxId: string) =>
		get<Folder[]>(`${mailboxPath(mailboxId)}/folders`).then(list),
	createFolder: (mailboxId: string, name: string) =>
		post<Folder>(`${mailboxPath(mailboxId)}/folders`, { name }),
	updateFolder: (mailboxId: string, id: string, name: string) =>
		put<Folder>(`${mailboxPath(mailboxId)}/folders/${encodeURIComponent(id)}`, { name }),
	deleteFolder: (mailboxId: string, id: string) =>
		del<void>(`${mailboxPath(mailboxId)}/folders/${encodeURIComponent(id)}`),

	// Search
	searchEmails: (mailboxId: string, params: Record<string, string>, signal?: AbortSignal) =>
		get<EmailListResponse | Email[]>(`${mailboxPath(mailboxId)}/search`, { params, signal }).then(emailResults),
};

export default api;
