import type { ComposeMode } from "~/hooks/useUIStore";
import type { Email } from "~/types";
import { userStorageKey } from "~/lib/session";

export interface ComposeFields {
	to: string;
	cc: string;
	bcc: string;
	showCcBcc: boolean;
	subject: string;
	body: string;
}

export interface ComposeFile {
	id: string;
	filename: string;
	size: number;
	type: string;
	file?: Blob;
	contentId?: string;
	disposition?: "inline" | "attachment";
}

export interface DraftSnapshot {
	id: string;
	journal?: string;
	sendUncertain?: boolean;
	identityId?: string;
	signatureBody?: string;
	revision: number;
	writeId: string;
	published?: boolean;
	fields: ComposeFields;
	files: ComposeFile[];
	filesChanged?: boolean;
	mode: ComposeMode;
	originalId?: string;
	threadId?: string;
	externalReply?: { id: string; references: string[] };
}

export function emailReferences(email?: Email | null): string[] {
	try {
		const values = JSON.parse(email?.email_references || "[]");
		return Array.isArray(values) ? values.filter((id) => typeof id === "string" && /^[^<>\s]{1,998}$/.test(id)).slice(-49) : [];
	} catch { return []; }
}

const tabKey = (mailbox: string) => userStorageKey(`agentless-compose:${mailbox}`);
const pending = new Map<string, Promise<void>>();

function writeJournal(mailbox: string, write: () => Promise<void>) {
	const job = (pending.get(mailbox) || Promise.resolve()).catch(() => {}).then(write);
	pending.set(mailbox, job);
	const clear = () => { if (pending.get(mailbox) === job) pending.delete(mailbox); };
	void job.then(clear, clear);
	return job;
}

function journalKey(mailbox: string, id: string, journal?: string) {
	return journal ? [mailbox, id, journal] : [mailbox, id];
}

async function drafts<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const req = indexedDB.open(userStorageKey("agentless-compose"), 1);
		req.onupgradeneeded = () => req.result.createObjectStore("drafts");
		req.onerror = () => reject(req.error);
		req.onsuccess = () => resolve(req.result);
	});
	try {
		return await new Promise<T>((resolve, reject) => {
			const transaction = db.transaction("drafts", mode);
			const req = action(transaction.objectStore("drafts"));
			transaction.oncomplete = () => resolve(req.result);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

export async function rememberDraft(mailbox: string, snapshot: DraftSnapshot, active = true) {
	const saved = { ...snapshot };
	const key = journalKey(mailbox, saved.id, saved.journal);
	await writeJournal(mailbox, async () => {
		await drafts("readwrite", (store) => store.put(saved, key));
		if (active) sessionStorage.setItem(tabKey(mailbox), key.slice(1).join("/"));
	});
}

export async function forgetDraft(mailbox: string, id: string, journal?: string) {
	const key = journalKey(mailbox, id, journal);
	await writeJournal(mailbox, async () => {
		if (sessionStorage.getItem(tabKey(mailbox)) === key.slice(1).join("/")) sessionStorage.removeItem(tabKey(mailbox));
		await drafts("readwrite", (store) => store.delete(key));
	});
}

export async function recoverDraft(mailbox: string): Promise<DraftSnapshot | undefined> {
	const pointer = sessionStorage.getItem(tabKey(mailbox));
	if (pointer) {
		const [id, journal] = pointer.split("/");
		return drafts("readonly", (store) => store.get(journalKey(mailbox, id, journal)));
	}
}

export function draftFiles(email?: Email | null): ComposeFile[] {
	return (email?.attachments || []).map((file) => ({
		id: file.id, filename: file.filename, size: file.size, type: file.mimetype,
		contentId: file.content_id, disposition: file.disposition === "inline" ? "inline" : "attachment",
	}));
}

export function encodeFile(file: Blob) {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",", 2)[1] || "");
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}
