// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Email, Folder, Mailbox } from "~/types";
import type { Contact, ContactFormat, ContactInput, RecipientSuggestion } from "shared/contacts";
import type { MailActivity, MailArrival } from "shared/mail-activity";

const REQUEST_TIMEOUT_MS = 30_000;

export class ApiError extends Error {
	status: number;
	body: Record<string, unknown>;

	constructor(status: number, body: Record<string, unknown>) {
		super((body.error as string) || `Request failed: ${status}`);
		this.name = "ApiError";
		this.status = status;
		this.body = body;
	}
}

async function request<T>(
	url: string,
	options: RequestInit = {},
): Promise<T> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	// Combine caller signal (e.g. TanStack Query abort) with our timeout signal
	const signal = options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal;

	try {
		const res = await fetch(url, {
			...options,
			signal,
			headers: {
				"Content-Type": "application/json",
				...(options.headers as Record<string, string>),
			},
		});

		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			throw new ApiError(res.status, body as Record<string, unknown>);
		}

		if (res.status === 204) return undefined as T;

		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			return res.json() as Promise<T>;
		}
		return res.blob() as unknown as T;
	} finally {
		clearTimeout(timeout);
	}
}

function get<T>(url: string, opts?: { params?: Record<string, string>; responseType?: string; signal?: AbortSignal }) {
	const query = opts?.params ? `?${new URLSearchParams(opts.params)}` : "";
	return request<T>(`${url}${query}`, {
		method: "GET",
		signal: opts?.signal,
		...(opts?.responseType === "blob" ? { headers: { Accept: "*/*" } } : {}),
	});
}

function post<T>(url: string, body?: unknown, opts?: { signal?: AbortSignal }) {
	return request<T>(url, {
		method: "POST",
		signal: opts?.signal,
		body: body != null ? JSON.stringify(body) : undefined,
	});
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
	attachments?: { content: string; filename: string; type: string; disposition: "attachment" | "inline"; contentId?: string }[];
}

// ---------- API client ----------

const api = {
	mailActivity: (signal?: AbortSignal) => get<MailActivity[]>("/api/v1/mail-activity", { signal }),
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
		post<Blob>(`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/contacts/export`, { format, ids }),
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
	listMailboxes: () => get<Mailbox[]>("/api/v1/mailboxes"),
	createMailbox: (email: string, name: string, settings?: unknown) =>
		post<Mailbox>("/api/v1/mailboxes", { email, name, settings }),
	getMailbox: (mailboxId: string) =>
		get<Mailbox>(`/api/v1/mailboxes/${mailboxId}`),
	updateMailbox: (mailboxId: string, settings: unknown) =>
		put<Mailbox>(`/api/v1/mailboxes/${mailboxId}`, { settings }),
	deleteMailbox: (mailboxId: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}`),

	// Emails
	listEmails: (mailboxId: string, params: Record<string, string>, opts?: { signal?: AbortSignal }) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/emails`, { params, signal: opts?.signal }),
	sendEmail: (mailboxId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails`, email),
	getEmail: (mailboxId: string, id: string, opts?: { signal?: AbortSignal }) =>
		get<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`, { signal: opts?.signal }),
	updateEmail: (mailboxId: string, id: string, data: unknown) =>
		put<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`, data),
	deleteEmail: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`),
	moveEmail: (mailboxId: string, id: string, folderId: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${id}/move`, { folderId }),
	bulk: (mailboxId: string, selection: { ids: string[]; folder?: string; threaded: boolean; action: string; folderId?: string }) =>
		post<{ affected: number }>(`/api/v1/mailboxes/${mailboxId}/bulk`, selection),
	getThread: (mailboxId: string, threadId: string, opts?: { signal?: AbortSignal }) =>
		get<Email[]>(`/api/v1/mailboxes/${mailboxId}/threads/${threadId}`, { signal: opts?.signal }),
	markThreadRead: (mailboxId: string, threadId: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/threads/${threadId}/read`),
	getAttachment: (mailboxId: string, emailId: string, attachmentId: string) =>
		get<Blob>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/attachments/${attachmentId}`, { responseType: "blob" }),
	saveDraft: (mailboxId: string, draft: DraftInput) =>
		post<{ id: string; draft_id: string; revision: number }>(`/api/v1/mailboxes/${mailboxId}/drafts`, draft),
	importEmail: (mailboxId: string, file: File) =>
		request<{ id: string }>(`/api/v1/mailboxes/${mailboxId}/import`, {
			method: "POST", body: file, headers: { "Content-Type": "message/rfc822" },
		}),
	replyToEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/reply`, email),
	forwardEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/forward`, email),

	// Folders
	listFolders: (mailboxId: string) =>
		get<Folder[]>(`/api/v1/mailboxes/${mailboxId}/folders`),
	createFolder: (mailboxId: string, name: string) =>
		post<Folder>(`/api/v1/mailboxes/${mailboxId}/folders`, { name }),
	updateFolder: (mailboxId: string, id: string, name: string) =>
		put<Folder>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`, { name }),
	deleteFolder: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`),

	// Search
	searchEmails: (mailboxId: string, params: Record<string, string>) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/search`, { params }),
};

export default api;
