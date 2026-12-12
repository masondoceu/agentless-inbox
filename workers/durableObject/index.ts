// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { executeSend, type SendPlan } from "../routes/reply-forward";
import { identityRegistry } from "../identity";
import { sendRateLimit, settings, save, processMail, runBatch, record, type Dispatch } from "./postmaster";
import { fold, type Config, type Manual, type Run } from "../../shared/postmaster";
import { DurableObject } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { eq, and, or, asc, desc, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import type { Env } from "../types";
import { applyMigrations, mailboxMigrations } from "./migrations";
import type { ContactInput } from "../../shared/contacts";
import { contactExport, contactsPage, suggestRecipients, writeContact } from "./contacts";
import { attachmentKey, bodyKey, mimeKey } from "../lib/attachments";

/**
 * SQL expression to normalize email subjects by stripping common
 * reply/forward prefixes (Re:, Fwd:, FW:, AW:, WG:, Réf:, SV:).
 * Used for conversation grouping. Hardcoded to the `subject` column.
 */
const NORMALIZED_SUBJECT_SQL = `LOWER(TRIM(
	REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
		LOWER(subject),
		'aw: ', ''), 'wg: ', ''), 'réf: ', ''), 'sv: ', ''),
		're: ', ''), 'fwd: ', ''), 'fw: ', '')
))`;

const FOLDER_FILTER_SQL = `((?1 = '${Folders.STARRED}' AND starred = 1 AND folder_id NOT IN ('trash', 'spam'))
	OR (?1 <> '${Folders.STARRED}' AND folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)))`;

const ALLOWED_SORT_COLUMNS = [
	"id",
	"subject",
	"sender",
	"recipient",
	"date",
	"read",
	"starred",
] as const;

type SortColumn = (typeof ALLOWED_SORT_COLUMNS)[number];

/**
 * Map SortColumn string names to Drizzle column references for safe
 * ORDER BY construction (no string interpolation into SQL).
 */
const SORT_COLUMN_MAP = {
	id: schema.emails.id,
	subject: schema.emails.subject,
	sender: schema.emails.sender,
	recipient: schema.emails.recipient,
	date: schema.emails.date,
	read: schema.emails.read,
	starred: schema.emails.starred,
} satisfies Record<SortColumn, typeof schema.emails[keyof typeof schema.emails]>;

export interface SearchFilterOptions {
	query: string;
	folder?: string;
	from?: string;
	to?: string;
	subject?: string;
	date_start?: string;
	date_end?: string;
	is_read?: boolean;
	is_starred?: boolean;
	has_attachment?: boolean;
}

export interface MailWindow {
	asOf: number;
	before?: { time: number; tie: -1 | 0 | 1; id: string };
}

export interface MailListRow {
	id: string;
	date: string | null;
	from?: string;
	sender: string | null;
	recipient: string | null;
	subject: string | null;
	cc?: string | null;
	bcc?: string | null;
	read: boolean;
	starred: boolean;
	folder_id: string;
	thread_id?: string | null;
	folder_name?: string | null;
	snippet?: string | null;
	sort_time?: number;
	thread_count?: number;
	thread_unread_count?: number;
}

function windowSql(clock: string, id: string, params: (string | number | null)[], window: MailWindow) {
	const first = params.length + 1;
	const before = window.before;
	params.push(window.asOf, before?.time ?? null, before?.tie ?? 0, before?.id ?? "");
	return `(${clock} <= ?${first} AND (?${first + 1} IS NULL OR ${clock} < ?${first + 1}
		OR (${clock} = ?${first + 1} AND (?${first + 2} = 1 OR (?${first + 2} = 0 AND ${id} < ?${first + 3})))))`;
}

interface GetEmailsOptions {
	folder?: string;
	thread_id?: string;
	page?: number;
	limit?: number;
	sortColumn?: SortColumn;
	sortDirection?: "ASC" | "DESC";
	window?: MailWindow;
}

interface EmailData {
	id: string;
	subject: string;
	sender: string;
	recipient: string;
	cc?: string | null;
	bcc?: string | null;
	date: string;
	body: string;
	read?: boolean;
	starred?: boolean;
	in_reply_to?: string | null;
	email_references?: string | null;
	thread_id?: string | null;
	message_id?: string | null;
	raw_headers?: string | null;
	has_original?: number;
	external_body?: number;
	ingest_key?: string | null;
	compose_mode?: string | null;
	envelope_to?: string | null;
	smtp_sender?: string | null;
	raw_size?: number;
	identity_id?: string | null;
	signature_body?: string | null;
}

interface AttachmentData {
	id: string;
	email_id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string | null;
	disposition?: string | null;
}

export class MailboxDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	db: ReturnType<typeof drizzle>;
	#mailboxChange: Promise<unknown> = Promise.resolve();

	constructor(state: DurableObjectState, env: Env) {
		super(state, env);
		this.db = drizzle(this.ctx.storage, { schema });
		applyMigrations(this.ctx.storage.sql, mailboxMigrations, this.ctx.storage);
	}

	async getContacts(query: string, sort: "name" | "email" | "updated", offset: number, limit: number) {
		return contactsPage(this.ctx.storage.sql, query, sort, offset, limit);
	}

	async saveContact(input: ContactInput, id?: string) {
		return this.ctx.storage.transactionSync(() => this.#closed() ? { status: "missing" as const }
			: writeContact(this.ctx.storage.sql, input, id));
	}

	async deleteContacts(ids: string[]) {
		return this.ctx.storage.transactionSync(() => {
			let deleted = 0;
			for (const id of ids) deleted += this.ctx.storage.sql.exec("DELETE FROM contacts WHERE id = ?", id).rowsWritten > 0 ? 1 : 0;
			return deleted;
		});
	}

	async importContacts(contacts: ContactInput[]) {
		return this.ctx.storage.transactionSync(() => {
			if (this.#closed()) throw new Error("Mailbox unavailable");
			const counts = { imported: 0, duplicate: 0, full: 0 };
			for (const contact of contacts) {
				const { status } = writeContact(this.ctx.storage.sql, contact);
				if (status === "saved") counts.imported++;
				else if (status !== "missing") counts[status]++;
			}
			return counts;
		});
	}

	async exportContacts(ids?: string[]) {
		return contactExport(this.ctx.storage.sql, ids);
	}

	async recipientSuggestions(query: string) {
		return suggestRecipients(this.ctx.storage.sql, query);
	}

	#closed() {
		return [...this.ctx.storage.sql.exec("SELECT closed FROM mailbox_lifecycle")].length > 0;
	}

	async registerMailbox(mailboxId: string, settings: string) {
		const task = this.#mailboxChange.catch(() => {}).then(async () => {
			const key = `mailboxes/${mailboxId}.json`;
			if (this.#closed() && !(await this.env.BUCKET.head(key))) {
				await this.#armCleanup();
				this.#purgeMailbox(mailboxId);
			}
			const saved = await this.env.BUCKET.put(key, settings, { onlyIf: { etagDoesNotMatch: "*" } });
			if (!saved) return false;
			this.ctx.storage.sql.exec("DELETE FROM mailbox_lifecycle");
			return true;
		});
		this.#mailboxChange = task;
		return task;
	}

	async removeMailbox(mailboxId: string) {
		const task = this.#mailboxChange.catch(() => {}).then(async () => {
			await this.#armCleanup();
			const deleted = this.ctx.storage.transactionSync(() => {
				if ([...this.ctx.storage.sql.exec("SELECT 1 FROM send_attempts WHERE active = 1 AND started_at > ? LIMIT 1", Date.now() - 10 * 60_000)].length) return false;
				this.ctx.storage.sql.exec("INSERT INTO mailbox_lifecycle (closed, removing) VALUES (1, ?) ON CONFLICT(closed) DO UPDATE SET removing = excluded.removing", mailboxId);
				return true;
			});
			if (!deleted) return false;
			const key = `mailboxes/${mailboxId}.json`;
			try {
				await this.env.BUCKET.delete(key);
			} catch (error) {
				if (await this.env.BUCKET.head(key).catch(() => undefined)) {
					this.ctx.storage.sql.exec("DELETE FROM mailbox_lifecycle WHERE removing = ?", mailboxId);
				}
				throw error;
			}
			await this.#armCleanup();
			this.#purgeMailbox(mailboxId);
			return true;
		});
		this.#mailboxChange = task;
		return task;
	}

	#purgeMailbox(mailboxId: string) {
		this.ctx.storage.transactionSync(() => {
			const pending = this.ctx.storage.sql.exec<{ removing: string | null }>("SELECT removing FROM mailbox_lifecycle").toArray()[0]?.removing;
			if (pending !== mailboxId) return;
			this.ctx.storage.sql.exec(`INSERT INTO object_cleanup
				SELECT 'attachments/' || email_id || '/' || id || '/' || filename, 0 FROM attachments WHERE 1
				ON CONFLICT(key) DO UPDATE SET due = 0`);
			this.ctx.storage.sql.exec(`INSERT INTO object_cleanup
				SELECT 'messages/' || id || '/original.eml', 0 FROM emails WHERE has_original = 1
				ON CONFLICT(key) DO UPDATE SET due = 0`);
			this.ctx.storage.sql.exec(`INSERT INTO object_cleanup
				SELECT 'messages/' || id || '/body', 0 FROM emails WHERE external_body = 1
				ON CONFLICT(key) DO UPDATE SET due = 0`);
			this.ctx.storage.sql.exec("DELETE FROM emails");
			this.ctx.storage.sql.exec("DELETE FROM contacts");
			this.ctx.storage.sql.exec("DELETE FROM outbox; DELETE FROM submission_history; DELETE FROM send_attempts;");
			this.ctx.storage.sql.exec("DELETE FROM postmaster; DELETE FROM rule_runs; DELETE FROM rule_effects;");
			this.ctx.storage.sql.exec("DELETE FROM folders WHERE is_deletable = 1");
			this.ctx.storage.sql.exec("UPDATE mailbox_lifecycle SET removing = NULL");
		});
	}

	async queueObjectCleanup(keys: string[]) {
		await this.#armCleanup();
		this.#queueObjects(keys);
	}

	async stageObjects(keys: string[]) {
		const due = Date.now() + 15 * 60_000;
		await this.#armCleanup(due);
		this.#queueObjects(keys, due);
	}

	async #armCleanup(due = Date.now() + 500) {
		const current = await this.ctx.storage.getAlarm();
		if (current === null || due < current) {
			await this.ctx.storage.setAlarm(due);
		}
	}

	#queueObjects(keys: string[], due = 0) {
		for (const key of keys) this.ctx.storage.sql.exec("INSERT INTO object_cleanup VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET due = MIN(due, excluded.due)", key, due);
	}

	async alarm() {
		try {
			try {
				await this.#cleanup();
			} finally {
				if (!this.#closed()) await this.#runDue();
			}
		} finally {
			const next = this.ctx.storage.sql
				.exec<{ due: number | null }>(
					"SELECT MIN(due) due FROM (SELECT MIN(due) due FROM outbox UNION ALL SELECT MIN(wake_at) FROM emails WHERE wake_at IS NOT NULL)",
				)
				.one().due;
			if (next !== null) await this.#armCleanup(Math.max(next, Date.now() + (this.#closed()?60000:1000)));
		}
	}

	async #cleanup() {
		const finishRemoval = this.#mailboxChange.catch(() => {}).then(async () => {
			const pending = this.ctx.storage.sql.exec<{ removing: string | null }>("SELECT removing FROM mailbox_lifecycle").toArray()[0]?.removing;
			if (!pending) return;
			if (await this.env.BUCKET.head(`mailboxes/${pending}.json`)) {
				this.ctx.storage.sql.exec("DELETE FROM mailbox_lifecycle WHERE removing = ?", pending);
			} else {
				this.#purgeMailbox(pending);
			}
		});
		this.#mailboxChange = finishRemoval;
		await finishRemoval;
		const rows = [...this.ctx.storage.sql.exec<{ key: string }>("SELECT key FROM object_cleanup WHERE due <= ? LIMIT 500", Date.now())];
		try {
			if (rows.length) {
				const keys = rows.map(({ key }) => key).filter((key) => !this.#isLiveObject(key));
				if (keys.length) await this.env.BUCKET.delete(keys);
				for (const { key } of rows) this.ctx.storage.sql.exec("DELETE FROM object_cleanup WHERE key = ?", key);
			}
		} finally {
			const next = this.ctx.storage.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM object_cleanup").one().due;
			if (next !== null) await this.#armCleanup(Math.max(next, Date.now() + 2_000));
		}
	}

	#isLiveObject(key: string) {
		const [prefix, id, child] = key.split("/");
		if (prefix === "attachments") {
			const att = this.db.select().from(schema.attachments).where(eq(schema.attachments.id, child)).get();
			return att && attachmentKey(att) === key;
		}
		const email = this.db.select({ has_original: schema.emails.has_original, external_body: schema.emails.external_body })
			.from(schema.emails).where(eq(schema.emails.id, id)).get();
		return child === "original.eml" ? email?.has_original === 1 : email?.external_body === 1;
	}

	async hasIngested(key: string) {
		return Boolean(this.db.select({ id: schema.emails.id }).from(schema.emails).where(eq(schema.emails.ingest_key, key)).get());
	}

	async hasOriginal(id: string) {
		return Boolean(this.db.select({ present: schema.emails.has_original })
			.from(schema.emails).where(eq(schema.emails.id, id)).get()?.present);
	}

	async applyBulk(selection: {
		ids: string[];
		folder?: string;
		threaded: boolean;
		wakeAt?: number;
		action: "snooze" | "read" | "unread" | "star" | "unstar" | "move" | "delete";
		folderId?: string;
	}) {
		const { ids, folder, threaded, action, folderId, wakeAt } = selection;
		if (folderId === Folders.SNOOZED) return null;
		if (action === "snooze" && (!wakeAt || wakeAt <= Date.now() || wakeAt > Date.now() + 366 * 86400000)) return null;
		await this.#armCleanup();
		return this.ctx.storage.transactionSync(() => {
			if (
				action === "move" &&
				(!folderId ||
					folderId === "draft" ||
					!this.db.select({ id: schema.folders.id }).from(schema.folders).where(eq(schema.folders.id, folderId)).get())
			)
				return null;
			const placeholders = ids.map((_, i) => `?${i + 2}`).join(", ");
			const rows = [
				...this.ctx.storage.sql.exec<{ id: string; folder_id: string }>(
					`WITH visible AS (
					SELECT id, folder_id, CASE
						WHEN folder_id = 'draft' AND ?1 = 'draft' THEN COALESCE(in_reply_to, id)
						WHEN thread_id IS NOT NULL THEN thread_id
						ELSE MIN(COALESCE(thread_id, id)) OVER (PARTITION BY ${NORMALIZED_SUBJECT_SQL})
					END AS conversation_id
					FROM emails WHERE ?1 IS NULL OR ${FOLDER_FILTER_SQL}
				)
				SELECT id, folder_id FROM visible WHERE ${threaded && folder ? `conversation_id IN (SELECT conversation_id FROM visible WHERE id IN (${placeholders}))` : `id IN (${placeholders})`}`,
					folder ?? null,
					...ids,
				),
			];
			for (const row of rows) {
				if (action === "snooze" && !["inbox", "~snoozed"].includes(row.folder_id)) return null;
				if ((action === "delete" || action === "move") && this.#sendingDraft(row.id)) return "busy" as const;
			}
			for (const row of rows) {
				if (action === "delete" && (row.folder_id === Folders.TRASH || row.folder_id === Folders.DRAFT)) {
					this.#deleteEmail(row.id);
					continue;
				}
				if (action === "snooze") {
					this.ctx.storage.sql.exec("UPDATE emails SET folder_id='~snoozed',wake_at=? WHERE id=?", wakeAt!, row.id);
					this.ctx.storage.sql.exec("DELETE FROM mail_arrivals WHERE email_id=?", row.id);
					continue;
				}
				const flags =
					action === "read" || action === "unread"
						? { read: Number(action === "read") }
						: action === "star" || action === "unstar"
							? { starred: Number(action === "star") }
							: { folder_id: action === "move" ? folderId : Folders.TRASH };
				this.db.update(schema.emails).set(flags).where(eq(schema.emails.id, row.id)).run();
			}
			return rows.length;
		});
	}

	async findReferencedThread(ids: string[]) {
		for (const id of ids) {
			const row = this.db.select({ id: schema.emails.id, thread: schema.emails.thread_id })
				.from(schema.emails).where(or(eq(schema.emails.message_id, id), eq(schema.emails.id, id))).get();
			if (row) return row.thread || row.id;
		}
		return null;
	}

	async reserveSend(plan: SendPlan) {
		const { requestId: id, user: actor, selected: identity, data } = plan;
		const draft = data.draft_id ?? null;
		const revision = data.draft_revision ?? null;
		const now = Date.now();
		const due = data.send_at ?? (data.undo_seconds ? now + data.undo_seconds * 1000 : null);
		const conflict = { status: "conflict" as const };
		if (due !== null && (due <= now || due > now + 366 * 86400000)) return conflict;
		await this.#armCleanup(due ?? now + 600000);
		return this.ctx.storage.transactionSync(() => {
			if (this.#closed()) return conflict;
			const sql = this.ctx.storage.sql;
			const prior = sql
				.exec<{ draft_id: string | null; sent_id: string | null; actor_id: string; identity_id: string }>(
					"SELECT draft_id,sent_id,actor_id,identity_id FROM send_attempts WHERE id=? OR draft_id=? ORDER BY (id=?) DESC LIMIT 1",
					id,
					draft,
					id,
				)
				.toArray()[0];
			if (prior) {
				if (prior.draft_id !== draft) return conflict;
				if (!prior.sent_id) return { status: "uncertain" as const };
				if (prior.actor_id !== actor || (prior.identity_id || "primary") !== identity) return conflict;
				return { status: "sent" as const, id: prior.sent_id };
			}
			const existing = sql
				.exec<{
					id: string;
					state: string;
					actor: string;
					draft: string;
					revision: number;
					identity: string;
					deferred: number;
				}>(
					"SELECT id,state,actor,draft,revision,identity,deferred FROM outbox WHERE id=? OR (draft=? AND state NOT IN ('accepted','cancelled')) ORDER BY (id=?) DESC LIMIT 1",
					id,
					draft,
					id,
				)
				.toArray()[0];
			if (
				existing &&
				!(
					existing.state === "failed" &&
					!existing.deferred &&
					(existing.id !== id || existing.actor === actor) &&
					existing.draft === draft
				)
			) {
				if (
					existing.id === id &&
					existing.actor === actor &&
					existing.draft === draft &&
					existing.revision === revision &&
					existing.identity === identity &&
					due &&
					["waiting", "scheduled"].includes(existing.state)
				)
					return { status: "queued" as const };
				else return conflict;
			}
			if (draft) {
				const d = this.#draftState(draft);
				if (
					d?.folder_id !== "draft" ||
					d.draft_revision !== revision ||
					(d.identity_id || "primary") !== identity ||
					(d.identity_id && d.sender !== plan.identity.email) ||
					this.#sendingDraft(draft)
				)
					return conflict;
			}
			const payload = JSON.stringify(plan);
			const length = new TextEncoder().encode(payload).length;
			const bytes = length + (draft ? this.#attachments(draft).reduce((n, a) => n + a.size, 0) : 0);
			const usage = sql
				.exec<{ n: number; total: number }>(
					"SELECT COUNT(*) n,coalesce(SUM(bytes),0) total FROM outbox WHERE state IN ('waiting','scheduled','preparing','submitting') OR (state='failed' AND deferred=1)",
				)
				.one();
			if (usage.n >= 100 || usage.total + bytes > 256 * 1024 * 1024 || (due && length > 1800000))
				return { status: "limited" as const, error: "Outbox capacity exceeded." };
			const limit = !due && sendRateLimit(sql);
			if (limit) return { status: "limited" as const, error: limit };
			if (existing !== undefined) sql.exec("DELETE FROM outbox WHERE id=?", existing.id);
			sql.exec(
				"INSERT INTO outbox(id,draft,actor,identity,revision,created,due,state,version,plan,bytes,deferred,subject) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?)",
				id,
				draft,
				actor,
				identity,
				revision,
				now,
				due,
				data.send_at ? "scheduled" : "waiting",
				due ? payload : null,
				bytes,
				Number(!!due),
				data.subject,
			);
			if (due) return { status: "queued" as const };
			return { status: "ready" as const, token: this.#claim(id) };
		});
	}

	#claim(id: string) {
		const sql = this.ctx.storage.sql;
		const token = crypto.randomUUID();
		const now = Date.now();
		sql.exec(
			"INSERT INTO send_attempts(id,draft_id,started_at,identity_id,actor_id,reservation) SELECT id,draft,?,identity,actor,? FROM outbox WHERE id=? AND state IN ('waiting','scheduled')",
			now,
			token,
			id,
		);
		sql.exec(
			"UPDATE outbox SET state='preparing',token=?,attempts=attempts+1,version=version+1,due=?,reason=NULL WHERE id=?",
			token,
			now + 600000,
			id,
		);
		sql.exec("INSERT INTO submission_history VALUES(?,?,?,'preparing',NULL)", token, id, now);
		return token;
	}

	async beginSubmission(id: string, token: string) {
		const sql = this.ctx.storage.sql;
		if (
			this.#closed() ||
			!sql.exec("UPDATE outbox SET state='submitting' WHERE id=? AND token=? AND state='preparing'", id, token)
				.rowsWritten
		)
			return false;
		sql.exec("UPDATE submission_history SET result='submitting' WHERE token=?", token);
		await this.ctx.storage.sync();
		return true;
	}

	async acceptReceipt(id: string, token: string, receipt: string) {
		const sql = this.ctx.storage.sql;
		sql.exec(
			"UPDATE outbox SET receipt=?,state='accepted',due=NULL,subject='',plan=NULL WHERE id=? AND token=?",
			receipt,
			id,
			token,
		);
		sql.exec("UPDATE submission_history SET result='accepted',receipt=? WHERE token=?", receipt, token);
		await this.ctx.storage.sync();
	}

	async rejectSend(id: string, token: string, keys: string[], reason = "Check sender and message", transient = false) {
		await this.#armCleanup();
		this.ctx.storage.transactionSync(() => {
			this.#queueObjects(keys);
			const sql = this.ctx.storage.sql;
			const row = sql
				.exec<{ attempts: number; deferred: number }>(
					"SELECT attempts,deferred FROM outbox WHERE id=? AND token=? AND state IN ('preparing','submitting')",
					id,
					token,
				)
				.toArray()[0];
			if (!row) return;
			const retry = row.deferred && row.attempts < 3 && (transient || reason === "preparation");
			sql.exec(
				"UPDATE outbox SET state=?,due=?,reason=?,version=version+1 WHERE id=?",
				retry ? "waiting" : "failed",
				retry ? Date.now() + 60000 * 4 ** (row.attempts - 1) : null,
				reason,
				id,
			);
			sql.exec("UPDATE submission_history SET result=? WHERE token=?", reason, token);
			sql.exec("DELETE FROM send_attempts WHERE id=? AND reservation=? AND sent_id IS NULL", id, token);
		});
	}

	async stopSend(id: string, token: string) {
		const sql = this.ctx.storage.sql;
		sql.exec("UPDATE send_attempts SET active=0 WHERE id=? AND reservation=?", id, token);
		sql.exec(
			"UPDATE outbox SET state='uncertain',due=NULL,plan=NULL WHERE id=? AND token=? AND receipt IS NULL",
			id,
			token,
		);
		sql.exec("UPDATE submission_history SET result='uncertain' WHERE token=? AND receipt IS NULL", token);
	}

	async listOutbox() {
		return this.ctx.storage.sql
			.exec<{
				id: string;
				draft: string | null;
				actor: string;
				due: number | null;
				state: string;
				subject: string;
				version: number;
				reason: string | null;
				deferred: number;
			}>(
				"SELECT id,draft,actor,due,state,subject,version,reason,deferred FROM outbox WHERE state NOT IN ('cancelled','accepted') ORDER BY (due IS NULL),deferred DESC,created DESC LIMIT 200",
			)
			.toArray();
	}

	async changeJob(id: string, version: number, user: string, owner: boolean, action: string, at?: number) {
		const now = Date.now();
		if (action === "reschedule" && (!at || at <= now || at > now + 366 * 86400000)) return false;
		await this.#armCleanup(action === "reschedule" ? at : now + 100);
		return this.ctx.storage.transactionSync(() => {
			const sql = this.ctx.storage.sql;
			const job = sql
				.exec<{ actor: string; draft: string; state: string; deferred: number }>(
					"SELECT actor,draft,state,deferred FROM outbox WHERE id=? AND version=?",
					id,
					version,
				)
				.toArray()[0];
			if (
				this.#closed() ||
				!job ||
				(job.actor !== user && !(owner && action === "cancel")) ||
				!["scheduled", "waiting", "failed"].includes(job.state)
			)
				return false;
			if (action === "cancel") {
				sql.exec("UPDATE outbox SET state='cancelled',subject='',plan=NULL,due=NULL,version=version+1 WHERE id=?", id);
				if (job.deferred)
					sql.exec(
						"UPDATE emails SET draft_revision=draft_revision+1,draft_write_id=NULL WHERE id=? AND folder_id='draft'",
						job.draft,
					);
			} else {
				if (!job.deferred) return false;
				sql.exec(
					"UPDATE outbox SET state=?,due=?,version=version+1 WHERE id=?",
					action === "reschedule" ? "scheduled" : "waiting",
					action === "reschedule" ? at! : now,
					id,
				);
			}
			return true;
		});
	}

	async #runDue() {
		if (this.#closed()) return;
		const sql = this.ctx.storage.sql;
		sql.exec(
			"UPDATE emails SET folder_id='inbox',wake_at=NULL WHERE id IN (SELECT id FROM emails WHERE folder_id='~snoozed' AND wake_at<=? LIMIT 100)",
			Date.now(),
		);
		for (let i = 0; i < 3 && !this.#closed(); i++) {
			const row = sql
				.exec<{ id: string; plan: string; token: string; state: string; due: number }>(
					"SELECT id,plan,token,state,due FROM outbox WHERE due<=? ORDER BY due,id LIMIT 1",
					Date.now(),
				)
				.toArray()[0];
			if (!row) break;
			if (row.state === "submitting") {
				await this.stopSend(row.id, row.token);
				continue;
			}
			if (row.state === "preparing") {
				await this.rejectSend(row.id, row.token, [], "preparation");
				continue;
			}
			if (Date.now() - row.due > 86400000 || sendRateLimit(sql)) {
				sql.exec(
					"UPDATE outbox SET state='failed',reason=?,due=NULL,version=version+1 WHERE id=?",
					Date.now() - row.due > 86400000 ? "Over 24 hours late" : "Mailbox sending limit",
					row.id,
				);
				continue;
			}
			const token = this.ctx.storage.transactionSync(() => this.#claim(row.id));
			let plan: SendPlan;
			try {
				plan = JSON.parse(row.plan);
			} catch {
				await this.rejectSend(row.id, token, [], "Invalid queue entry");
				continue;
			}
			await executeSend(this.env, this, plan, token);
		}
	}

	async completeSend(requestId: string, token: string, draftId: string | null, revision: number | undefined, email: EmailData, attachments: AttachmentData[]) {
		await this.#armCleanup();
		this.ctx.storage.transactionSync(() => {
			if (this.#closed()) throw new Error("Mailbox is being removed");
			if (!this.ctx.storage.sql.exec("SELECT 1 FROM send_attempts WHERE id = ? AND reservation = ? AND sent_id IS NULL", requestId, token).toArray().length) {
				throw new Error("Sending reservation is no longer available");
			}
			this.#insertEmail(Folders.SENT, email, attachments);
			const draft = draftId ? this.#draftState(draftId) : undefined;
			if (draftId && draft?.folder_id === Folders.DRAFT && (revision === undefined || draft.draft_revision === revision)) this.#deleteEmail(draftId);
			this.ctx.storage.sql.exec("UPDATE send_attempts SET sent_id = ?, active = 0 WHERE id = ? AND reservation = ?", email.id, requestId, token);
		});
	}

	#draftState(id: string) {
		return this.db.select({ folder_id: schema.emails.folder_id, draft_revision: schema.emails.draft_revision,
			draft_write_id: schema.emails.draft_write_id, sender: schema.emails.sender, identity_id: schema.emails.identity_id })
			.from(schema.emails).where(eq(schema.emails.id, id)).get();
	}

	#sendingDraft(id: string) {
		if (
			this.ctx.storage.sql
				.exec(
					"SELECT 1 FROM outbox WHERE draft=? AND (state IN ('waiting','scheduled','preparing','submitting','uncertain') OR (deferred=1 AND state='failed')) LIMIT 1",
					id,
				)
				.toArray().length
		)
			return true;
		return (
			[
				...this.ctx.storage.sql.exec(
					"SELECT 1 FROM send_attempts WHERE draft_id = ? AND active = 1 AND started_at > ?",
					id,
					Date.now() - 10 * 60_000,
				),
			].length > 0
		);
	}

	async saveDraft(email: EmailData, attachments: AttachmentData[] | undefined, expected: number | undefined, writeId?: string) {
		await this.#armCleanup();
		return this.ctx.storage.transactionSync(() => {
			const current = this.#draftState(email.id);
			if (this.#closed()) return null;
			if (writeId && current?.folder_id === Folders.DRAFT && current.draft_write_id === writeId) {
				return { revision: current.draft_revision, replayed: true };
			}
			if ((current && (current.folder_id !== Folders.DRAFT || expected === undefined))
				|| this.#sendingDraft(email.id)
				|| (expected !== undefined && expected !== (current?.draft_revision ?? 0))
				|| (!current && [...this.ctx.storage.sql.exec("SELECT 1 FROM send_attempts WHERE draft_id = ? LIMIT 1", email.id)].length)) return null;
			const revision = (current?.draft_revision ?? 0) + 1;
			if (!current) {
				this.#insertEmail(Folders.DRAFT, email, attachments ?? []);
			} else {
				this.db.update(schema.emails).set({
					subject: email.subject, recipient: email.recipient, cc: email.cc ?? null, bcc: email.bcc ?? null,
					date: email.date, body: email.body, in_reply_to: email.in_reply_to ?? null,
					thread_id: email.thread_id, compose_mode: email.compose_mode,
					sender: email.sender, identity_id: email.identity_id, signature_body: email.signature_body,
					email_references: email.email_references ?? null,
				}).where(eq(schema.emails.id, email.id)).run();
				if (attachments) {
					this.#queueObjects(this.#attachments(email.id).map(attachmentKey));
					this.db.delete(schema.attachments).where(eq(schema.attachments.email_id, email.id)).run();
					if (attachments.length) this.db.insert(schema.attachments).values(attachments).run();
				}
			}
			this.db.update(schema.emails).set({ draft_revision: revision, draft_write_id: writeId ?? null }).where(eq(schema.emails.id, email.id)).run();
			return { revision, replayed: false };
		});
	}

	// ── Email CRUD (Drizzle) ───────────────────────────────────────

	async getEmails(options: GetEmailsOptions = {}) {
		const {
			folder,
			thread_id,
			page = 1,
			limit: rawLimit = 25,
			sortColumn: rawSortColumn = "date",
			sortDirection = "DESC",
		} = options;

		// Cap pagination limit to prevent unbounded queries
		const limit = Math.min(Math.max(rawLimit, 1), 100);

		const sortColumn: SortColumn = ALLOWED_SORT_COLUMNS.includes(
			rawSortColumn as SortColumn,
		)
			? rawSortColumn
			: "date";

		const offset = (page - 1) * limit;

		const conditions: SQL[] = [];
		if (folder) {
			conditions.push(
				sql`${schema.emails.folder_id} = (SELECT id FROM folders WHERE name = ${folder} OR id = ${folder} LIMIT 1)`,
			);
		}
		if (thread_id) {
			conditions.push(eq(schema.emails.thread_id, thread_id));
		}

		const orderCol = SORT_COLUMN_MAP[sortColumn];
		const orderDir = sortDirection === "ASC" ? asc(orderCol) : desc(orderCol);

		const result = this.db
			.select({
				id: schema.emails.id,
				subject: schema.emails.subject,
				sender: schema.emails.sender,
				recipient: schema.emails.recipient,
				cc: schema.emails.cc,
				bcc: schema.emails.bcc,
				date: schema.emails.date,
				read: schema.emails.read,
				starred: schema.emails.starred,
				in_reply_to: schema.emails.in_reply_to,
				email_references: schema.emails.email_references,
				thread_id: schema.emails.thread_id,
				folder_id: schema.emails.folder_id,
				draft_revision: schema.emails.draft_revision,
				snippet: sql<string>`SUBSTR(${schema.emails.body}, 1, 300)`,
			})
			.from(schema.emails)
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(orderDir)
			.limit(limit)
			.offset(offset)
			.all();

		return result.map((email) => ({
			...email,
			read: !!email.read,
			starred: !!email.starred,
		}));
	}

	/**
	 * Count total emails matching the given filters (for pagination).
	 */
	async countEmails(options: { folder?: string; thread_id?: string } = {}) {
		const { folder, thread_id } = options;
		const conditions: string[] = [];
		const params: (string | number)[] = [];

		if (folder) {
			conditions.push(
				"folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)",
			);
			params.push(folder);
		}

		if (thread_id) {
			conditions.push(`thread_id = ?${params.length + 1}`);
			params.push(thread_id);
		}

		const where =
			conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const row = [
			...this.ctx.storage.sql.exec(
				`SELECT COUNT(*) as total FROM emails ${where}`,
				...params,
			),
		][0] as { total: number } | undefined;

		return row?.total ?? 0;
	}

	// ── Threaded queries (raw SQL — too complex for Drizzle's builder) ──

	async mailActivity() {
		return this.ctx.storage.sql.exec<{ revision: number; received: number; unread: number }>(`
			SELECT revision, received,
				(SELECT COUNT(*) FROM emails WHERE folder_id = 'inbox' AND read = 0) AS unread
			FROM mailbox_activity WHERE id = 1
		`).one();
	}

	async mailArrivals(after: number, through: number, preview: boolean) {
		return this.ctx.storage.sql.exec<{ id: string; subject?: string; snippet?: string }>(`
			SELECT e.id ${preview ? ", SUBSTR(e.subject, 1, 160) AS subject, SUBSTR(e.body, 1, 300) AS snippet" : ""}
			FROM mail_arrivals a JOIN emails e ON e.id = a.email_id
			WHERE a.seq > ? AND a.seq <= ? AND e.folder_id = 'inbox' AND e.read = 0
			ORDER BY a.seq DESC LIMIT 25
		`, after, through).toArray();
	}

	async inboxSlice(window: MailWindow, limit: number): Promise<{ emails: MailListRow[]; unread: number }> {
	const emails = await this.getThreadedEmails({ folder: Folders.INBOX, limit, window });
	const unread = this.ctx.storage.sql.exec<{ total: number }>(
		"SELECT COUNT(*) AS total FROM emails WHERE folder_id = 'inbox' AND read = 0",
	).one().total;
	return { emails, unread };
}

	async getThreadedEmails(options: GetEmailsOptions = {}) {
		const {
			folder,
			page = 1,
			limit: rawLimit = 25,
		} = options;
		const limit = Math.min(Math.max(rawLimit, 1), 100);

		if (!folder) {
			// Fallback to regular getEmails if no folder specified
			return this.getEmails(options);
		}

		const offset = (page - 1) * limit;

		// Thread grouping strategy:
		// For DRAFT folder: group by in_reply_to (the email being replied to).
		//   This ensures reply-drafts to different emails stay separate, even if
		//   they share a thread_id or subject. New drafts (no in_reply_to) each
		//   get their own group via their unique id.
		// For other folders:
		//   1. Primary: group by thread_id (from email threading headers)
		//   2. Fallback: group by normalized subject (strips Re:/Fwd:/FW: prefixes)
		//      for legacy emails that lack threading headers (thread_id IS NULL).
		const isDraftFolder = folder === Folders.DRAFT;

		if (isDraftFolder) {
			const result = this.ctx.storage.sql.exec(
				`WITH
				folder_emails AS (
					SELECT *,
						COALESCE(in_reply_to, id) as draft_group_key
					FROM emails
					WHERE ${FOLDER_FILTER_SQL}
				),
				draft_stats AS (
					SELECT
						draft_group_key,
						COUNT(*) as thread_count,
						SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) as thread_unread_count,
						GROUP_CONCAT(DISTINCT sender) as participants
					FROM folder_emails
					GROUP BY draft_group_key
				),
				latest_per_group AS (
					SELECT
						fe.*,
						ROW_NUMBER() OVER (
							PARTITION BY fe.draft_group_key
							ORDER BY fe.date DESC
						) as rn
					FROM folder_emails fe
				)
				SELECT
					lp.id, lp.subject, lp.sender, lp.recipient, lp.date,
					lp.read, lp.starred, lp.thread_id, lp.folder_id, lp.draft_revision,
					lp.in_reply_to, lp.email_references,
					SUBSTR(lp.body, 1, 300) as snippet,
					ds.thread_count, ds.thread_unread_count, ds.participants
				FROM latest_per_group lp
				JOIN draft_stats ds ON lp.draft_group_key = ds.draft_group_key
				WHERE lp.rn = 1
				ORDER BY lp.date DESC
				LIMIT ?2 OFFSET ?3`,
				folder, limit, offset
			);

			const rows = [...result];
			return rows.map((row: any) => ({
				...row,
				read: !!row.read,
				starred: !!row.starred,
				thread_count: row.thread_count || 1,
				thread_unread_count: row.thread_unread_count || 0,
				participants: row.participants || row.sender,
			}));
		}

		// Non-draft folders: full threading logic
		const params: (string | number | null)[] = [folder, limit, offset];
		const clock = "COALESCE(julianday(lif.date), 0)";
		const bounds = options.window ? windowSql(clock, "lif.id", params, options.window) : "1";
		const folderSnapshot = options.window ? "AND COALESCE(julianday(date), 0) <= ?4" : "";
		const order = options.window ? clock : "lif.date";
		const result = this.ctx.storage.sql.exec(
			`WITH
			folder_emails AS (
				SELECT id, subject, sender, recipient, date, read, starred, thread_id, folder_id, in_reply_to, draft_revision,
					email_references, SUBSTR(body, 1, 300) AS snippet,
					COALESCE(thread_id, id) as raw_thread_id,
					${NORMALIZED_SUBJECT_SQL} as normalized_subject
				FROM emails
				WHERE ${FOLDER_FILTER_SQL} ${folderSnapshot}
			),
			thread_to_conversation AS (
				SELECT
					raw_thread_id,
					CASE
						WHEN MAX(thread_id) IS NOT NULL THEN raw_thread_id
						ELSE MIN(raw_thread_id) OVER (PARTITION BY MIN(normalized_subject))
					END as conversation_id
				FROM folder_emails
				GROUP BY raw_thread_id
			),
			all_emails_with_conversation AS (
				SELECT
					e.id, e.thread_id, e.folder_id, e.read, e.sender, e.date, e.starred,
					COALESCE(tc.conversation_id, COALESCE(e.thread_id, e.id)) as conversation_id
				FROM emails e
				LEFT JOIN thread_to_conversation tc
					ON COALESCE(e.thread_id, e.id) = tc.raw_thread_id
			),
			conversation_stats AS (
				SELECT
					conversation_id,
					COUNT(*) as thread_count,
					SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) as thread_unread_count,
					SUM(CASE WHEN read = 1 THEN 1 ELSE 0 END) as thread_read_count,
					GROUP_CONCAT(DISTINCT sender) as participants,
					SUM(CASE WHEN folder_id = (SELECT id FROM folders WHERE name = 'draft' LIMIT 1) THEN 1 ELSE 0 END) as has_draft
				FROM all_emails_with_conversation
				WHERE conversation_id IN (
					SELECT DISTINCT conversation_id FROM all_emails_with_conversation
					WHERE ${FOLDER_FILTER_SQL}
				)
				GROUP BY conversation_id
			),
			latest_message_per_conversation AS (
				SELECT
					conversation_id,
					folder_id,
					ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY date DESC) as rn
				FROM all_emails_with_conversation
			),
			latest_in_folder AS (
				SELECT
					fe.*,
					COALESCE(tc.conversation_id, fe.raw_thread_id) as conversation_id,
					ROW_NUMBER() OVER (
						PARTITION BY COALESCE(tc.conversation_id, fe.raw_thread_id)
						ORDER BY ${options.window ? "COALESCE(julianday(fe.date), 0)" : "fe.date"} DESC, fe.id DESC
					) as rn
				FROM folder_emails fe
				LEFT JOIN thread_to_conversation tc
					ON fe.raw_thread_id = tc.raw_thread_id
			)
			SELECT
				lif.id, lif.subject, lif.sender, lif.recipient, lif.date,
				${options.window ? clock + " AS sort_time," : ""}
				lif.read, lif.starred, lif.thread_id, lif.folder_id, lif.draft_revision,
				lif.in_reply_to, lif.email_references,
				lif.snippet,
				cs.thread_count, cs.thread_unread_count, cs.participants,
				CASE WHEN lmc.folder_id != (SELECT id FROM folders WHERE name = 'sent' LIMIT 1)
					AND lmc.folder_id != (SELECT id FROM folders WHERE name = 'draft' LIMIT 1)
					AND cs.thread_read_count > 0
					THEN 1 ELSE 0 END as needs_reply,
				CASE WHEN cs.has_draft > 0 THEN 1 ELSE 0 END as has_draft
			FROM latest_in_folder lif
			JOIN conversation_stats cs ON lif.conversation_id = cs.conversation_id
			LEFT JOIN latest_message_per_conversation lmc
				ON lmc.conversation_id = lif.conversation_id AND lmc.rn = 1
			WHERE lif.rn = 1 AND ${bounds}
			ORDER BY ${order} DESC, lif.id DESC
			LIMIT ?2 OFFSET ?3`,
			...params
		);

		const rows = [...result];
		return rows.map((row: any) => ({
			...row,
			read: !!row.read,
			starred: !!row.starred,
			thread_count: row.thread_count || 1,
			thread_unread_count: row.thread_unread_count || 0,
			participants: row.participants || row.sender,
			needs_reply: !!row.needs_reply,
			has_draft: !!row.has_draft,
		}));
	}

	/**
	 * Count threaded conversations in a folder (for pagination).
	 * Returns the number of conversation groups, not individual emails.
	 */
	async countThreadedEmails(folder: string) {
		const isDraftFolder = folder === Folders.DRAFT;

		if (isDraftFolder) {
			const row = [
				...this.ctx.storage.sql.exec(
					`SELECT COUNT(DISTINCT COALESCE(in_reply_to, id)) as total
					 FROM emails
					 WHERE ${FOLDER_FILTER_SQL}`,
					folder,
				),
			][0] as { total: number } | undefined;
			return row?.total ?? 0;
		}

		const row = [
			...this.ctx.storage.sql.exec(
				`WITH
				folder_emails AS (
					SELECT
						COALESCE(thread_id, id) as raw_thread_id,
						thread_id,
					${NORMALIZED_SUBJECT_SQL} as normalized_subject
					FROM emails
					WHERE ${FOLDER_FILTER_SQL}
				),
				thread_to_conversation AS (
					SELECT
						raw_thread_id,
						CASE
							WHEN MAX(thread_id) IS NOT NULL THEN raw_thread_id
							WHEN normalized_subject != '' THEN MIN(raw_thread_id) OVER (PARTITION BY MIN(normalized_subject))
							ELSE raw_thread_id
						END as conversation_id
					FROM folder_emails
					GROUP BY raw_thread_id
				)
				SELECT COUNT(DISTINCT conversation_id) as total
				FROM thread_to_conversation`,
				folder,
			),
		][0] as { total: number } | undefined;
		return row?.total ?? 0;
	}

	// ── Single email operations (Drizzle) ──────────────────────────

	async getEmail(id: string) {
		const email = this.db
			.select()
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();

		if (!email) return null;

		const emailAttachments = this.#attachments(id);

		return {
			...email,
			queued: email.folder_id === "draft" && this.#sendingDraft(id),
			body: email.external_body ? await this.#loadBody(id) : email.body,
			read: !!email.read,
			starred: !!email.starred,
			attachments: emailAttachments,
		};
	}

	async #loadBody(id: string) {
		const stored = await this.env.BUCKET.get(bodyKey(id));
		if (!stored) throw new Error("Message body unavailable");
		return stored.text();
	}

	/**
	 * Fetch all emails in a thread with full bodies and attachments in
	 * two queries (one for emails, one for attachments) instead of
	 * N+1 individual getEmail calls.
	 */
	async getThreadEmails(threadId: string) {
		const size = this.ctx.storage.sql.exec<{ count: number; bytes: number }>(`
			SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM
				(SELECT LENGTH(CAST(body AS BLOB)) AS bytes FROM emails WHERE thread_id = ? LIMIT 101)
		`, threadId).one();
		if (size.count > 100 || size.bytes > 8 * 1024 * 1024) return null;
		const emailRows = [
			...this.ctx.storage.sql.exec(
				`SELECT * FROM emails WHERE thread_id = ?1 ORDER BY date ASC`,
				threadId,
			),
		] as any[];

		if (emailRows.length === 0) return [];

		const attachmentRows = this.ctx.storage.sql.exec(`
			SELECT a.* FROM attachments a JOIN emails e ON e.id = a.email_id WHERE e.thread_id = ?
		`, threadId).toArray() as any[];

		// Group attachments by email_id
		const attachmentsByEmail = new Map<string, any[]>();
		for (const att of attachmentRows) {
			const list = attachmentsByEmail.get(att.email_id) || [];
			list.push(att);
			attachmentsByEmail.set(att.email_id, list);
		}

		return emailRows.map((email) => ({
			queued: email.folder_id === "draft" && this.#sendingDraft(email.id),
			...email,
			read: !!email.read,
			starred: !!email.starred,
			attachments: attachmentsByEmail.get(email.id) || [],
		}));
	}

	async updateEmail(
		id: string,
		{ read, starred }: { read?: boolean; starred?: boolean },
	) {
		const data: { read?: number; starred?: number } = {};
		if (read !== undefined) {
			data.read = read ? 1 : 0;
		}
		if (starred !== undefined) {
			data.starred = starred ? 1 : 0;
		}

		if (Object.keys(data).length === 0) {
			return this.getEmail(id);
		}

		this.db
			.update(schema.emails)
			.set(data)
			.where(eq(schema.emails.id, id))
			.run();

		return this.getEmail(id);
	}

	async markThreadRead(threadId: string) {
		this.ctx.storage.sql.exec(
			`UPDATE emails SET read = 1 WHERE thread_id = ? AND read = 0`,
			threadId,
		);
		return { threadId, markedRead: true };
	}

	async deleteEmail(id: string, draftRevision?: number) {
		await this.#armCleanup();
		return this.ctx.storage.transactionSync(() => {
			if (this.#sendingDraft(id)) return "busy" as const;
			const draft = this.#draftState(id);
			if (draftRevision !== undefined || draft?.folder_id === Folders.DRAFT) {
				if (!draft) return false;
				if (draft.folder_id !== Folders.DRAFT || draft.draft_revision !== draftRevision) return "conflict" as const;
			}
			return this.#deleteEmail(id);
		});
	}

	#attachments(id: string) {
		return this.db.select().from(schema.attachments).where(eq(schema.attachments.email_id, id)).all();
	}

	#deleteEmail(id: string) {
		this.ctx.storage.sql.exec("UPDATE outbox SET state='cancelled',subject='' WHERE draft=? AND state='failed' AND deferred=0", id);
		const email = this.db.select({ has_original: schema.emails.has_original, external_body: schema.emails.external_body })
			.from(schema.emails).where(eq(schema.emails.id, id)).get();
		if (!email) return false;
		const keys = this.#attachments(id).map(attachmentKey);
		if (email.has_original) keys.push(mimeKey(id));
		if (email.external_body) keys.push(bodyKey(id));
		this.#queueObjects(keys);
		this.db.delete(schema.emails).where(eq(schema.emails.id, id)).run();
		return true;
	}

	async getAttachment(id: string) {
		return (
			this.db
				.select()
				.from(schema.attachments)
				.where(eq(schema.attachments.id, id))
				.get() ?? null
		);
	}

	// ── Folders (Drizzle) ──────────────────────────────────────────

	async getFolders() {
		const result = this.db
			.select({
				id: schema.folders.id,
				name: schema.folders.name,
				unreadCount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.emails.read} = 0 THEN 1 ELSE 0 END), 0)`.mapWith(Number),
			})
			.from(schema.folders)
			.leftJoin(schema.emails, eq(schema.emails.folder_id, schema.folders.id))
			.groupBy(schema.folders.id, schema.folders.name)
			.all();
		return result;
	}

	saveFolder(name: string, existing?: string) {
		const sql = this.ctx.storage.sql;
		const id = existing ?? crypto.randomUUID();
		if (this.#closed() || ["starred","~starred"].includes(fold(name))) return null;
		const folders = sql.exec<{id:string; name:string; is_deletable:number}>("SELECT * FROM folders").toArray();
		if (existing && !folders.some(f=>f.id===id && f.is_deletable)) return null;
		if (!existing && folders.length >= 256) return null;
		if (folders.some(f=>f.id!==id && (fold(f.id)===fold(name) || fold(f.name)===fold(name))) || ["inbox","sent","trash","spam","archive","draft","drafts","snoozed","scheduled","outbox"].includes(fold(name))) return null;
		if (existing) sql.exec("UPDATE folders SET name=? WHERE id=?",name,id);
		else sql.exec("INSERT INTO folders VALUES(?,?,1)",id,name);
		return {id,name};
	}

	deleteFolder(id: string) {
		const sql = this.ctx.storage.sql;
		if (this.#closed() || settings(sql).rules.some(r=>r.actions.some(a=>a.type==="move" && a.folder===id))) return false;
		return !!sql.exec("DELETE FROM folders WHERE id=? AND is_deletable=1 AND NOT EXISTS(SELECT 1 FROM emails WHERE folder_id=?)",id,id).rowsWritten;
	}

	postmaster() { return settings(this.ctx.storage.sql); }

	savePostmaster(config: Config, actor: string) {
		return this.ctx.storage.transactionSync(()=>this.#closed()?null:save(this.ctx.storage.sql,config,actor));
	}

	runRules(input: Manual, mailbox:string, user:string) {
		return runBatch(this.ctx.storage,this.env.BUCKET,input,
			async()=>await identityRegistry(this.env).role(user,mailbox)==="owner",()=>this.#closed());
	}

	runs(before: number) {
		return this.ctx.storage.sql.exec<Run>("SELECT * FROM rule_runs WHERE id<? ORDER BY id DESC LIMIT 50",before).toArray();
	}

	canDispatch(token: string, revision: number, message: string) {
		return !this.#closed() && settings(this.ctx.storage.sql).revision===revision &&
			this.ctx.storage.sql.exec("SELECT 1 FROM rule_effects WHERE token=? AND result='uncertain' AND EXISTS(SELECT 1 FROM emails WHERE id=? AND folder_id NOT IN ('trash','spam'))",token,message).toArray().length===1;
	}

	finishEffect(token: string, result: string, receipt: string | null) {
		const sql = this.ctx.storage.sql;
		sql.exec("UPDATE rule_effects SET result=?,provider_id=? WHERE token=? AND result='uncertain'",result,receipt,token);
		sql.exec("UPDATE rule_runs SET result=?,provider_id=? WHERE diagnostic=? AND result='uncertain'",result,receipt,token);
	}

	async moveEmail(id: string, folderId: string) {
		const folder = this.db
			.select({ id: schema.folders.id })
			.from(schema.folders)
			.where(eq(schema.folders.id, folderId))
			.get();

		if (!folder || folderId === Folders.SNOOZED || folderId === "draft" || this.#sendingDraft(id)) return false;

		this.db
			.update(schema.emails)
			.set({ folder_id: folderId })
			.where(eq(schema.emails.id, id))
			.run();

		return true;
	}

	// ── Search (raw SQL — dynamic condition builder) ───────────────

	/**
	 * Build WHERE conditions and params for search queries.
	 * Shared between searchEmails and countSearchResults.
	 */
	#buildSearchConditions(
		options: SearchFilterOptions,
		tableAlias = "",
	): { conditions: string[]; params: (string | number)[] } {
		const { query, folder, from, to, subject, date_start, date_end, is_read, is_starred, has_attachment } = options;
		const prefix = tableAlias ? `${tableAlias}.` : "";
		const conditions: string[] = [];
		const params: (string | number)[] = [];
		let paramIdx = 0;

		const addParam = (value: string | number) => {
			paramIdx++;
			params.push(value);
			return `?${paramIdx}`;
		};

		if (query) {
			const p1 = addParam(`%${query}%`);
			const p2 = addParam(`%${query}%`);
			const p3 = addParam(`%${query}%`);
			const p4 = addParam(`%${query}%`);
			conditions.push(`(${prefix}subject LIKE ${p1} OR ${prefix}body LIKE ${p2} OR ${prefix}sender LIKE ${p3} OR ${prefix}recipient LIKE ${p4} OR ${prefix}cc LIKE ${p4} OR ${prefix}bcc LIKE ${p4})`);
		}
		if (folder) {
			const p = addParam(folder);
			conditions.push(`${prefix}folder_id = (SELECT id FROM folders WHERE name = ${p} OR id = ${p} LIMIT 1)`);
		}
		if (from) { const p = addParam(`%${from}%`); conditions.push(`${prefix}sender LIKE ${p}`); }
		if (to) { const p = addParam(`%${to}%`); conditions.push(`(${prefix}recipient LIKE ${p} OR ${prefix}cc LIKE ${p} OR ${prefix}bcc LIKE ${p})`); }
		if (subject) { const p = addParam(`%${subject}%`); conditions.push(`${prefix}subject LIKE ${p}`); }
		if (date_start) { const p = addParam(date_start); conditions.push(`${prefix}date >= ${p}`); }
		if (date_end) { const p = addParam(date_end); conditions.push(`${prefix}date <= ${p}`); }
		if (is_read !== undefined) { const p = addParam(is_read ? 1 : 0); conditions.push(`${prefix}read = ${p}`); }
		if (is_starred !== undefined) { const p = addParam(is_starred ? 1 : 0); conditions.push(`${prefix}starred = ${p}`); }
		if (has_attachment) { conditions.push(`${prefix}id IN (SELECT DISTINCT email_id FROM attachments)`); }

		return { conditions, params };
	}

	async searchEmails(options: SearchFilterOptions & { page?: number; limit?: number; window?: MailWindow }): Promise<MailListRow[]> {
		const { page = 1, limit: rawLimit = 25 } = options;
		const limit = Math.min(Math.max(rawLimit, 1), 100);
		const { conditions, params: values } = this.#buildSearchConditions(options, "e");
		const params: (string | number | null)[] = values;
		const clock = "COALESCE(julianday(e.date), 0)";
		if (options.window) conditions.push(windowSql(clock, "e.id", params, options.window));
		const order = options.window ? clock : "e.date";

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const offset = (page - 1) * limit;

		const query = `
			SELECT e.id, e.subject, e.sender, e.recipient, e.cc, e.date,
				${options.window ? clock + " AS sort_time," : ""}
				e.read, e.starred, e.in_reply_to, e.email_references,
				e.thread_id, e.folder_id,
				SUBSTR(e.body, 1, 300) as snippet,
				f.name as folder_name
			FROM emails e
			LEFT JOIN folders f ON e.folder_id = f.id
			${where}
			ORDER BY ${order} DESC, e.id DESC LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`;
		params.push(limit, offset);

		const result = this.ctx.storage.sql.exec(query, ...params);
		return [...result].map((row: any) => ({
			...row,
			read: !!row.read,
			starred: !!row.starred,
		}));
	}

	/**
	 * Count total search results matching the given filters (for pagination).
	 */
	async countSearchResults(options: SearchFilterOptions) {
		const { conditions, params } = this.#buildSearchConditions(options);

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const query = `SELECT COUNT(*) as total FROM emails ${where}`;

		const row = [...this.ctx.storage.sql.exec(query, ...params)][0] as
			| { total: number }
			| undefined;
		return row?.total ?? 0;
	}

	// ── Threading helpers (raw SQL) ────────────────────────────────

	async findThreadBySubject(subject: string, senderAddress?: string): Promise<string | null> {
		const normalized = subject
			.replace(/^(?:(?:re|fwd?|fw|aw|wg|r[eé]f|sv)\s*:\s*)+/i, "")
			.trim()
			.toLowerCase();

		if (!normalized) return null;

		const result = this.ctx.storage.sql.exec(
			`SELECT thread_id, subject,
			        GROUP_CONCAT(DISTINCT LOWER(sender)) as senders,
			        GROUP_CONCAT(DISTINCT LOWER(recipient)) as recipients
			 FROM emails
			 WHERE thread_id IS NOT NULL
			   AND thread_id != id
			   AND date >= datetime('now', '-7 days')
			 GROUP BY thread_id
			 ORDER BY MAX(date) DESC
			 LIMIT 50`,
		);

		const normalizedSender = senderAddress?.toLowerCase().trim();

		for (const row of result) {
			const rowSubject = String((row as any).subject || "")
				.replace(/^(?:(?:re|fwd?|fw|aw|wg|r[eé]f|sv)\s*:\s*)+/i, "")
				.trim()
				.toLowerCase();
			if (rowSubject !== normalized) continue;

			if (normalizedSender) {
				const threadSenders = String((row as any).senders || "");
				const threadRecipients = String((row as any).recipients || "");
				const allParticipants = `${threadSenders},${threadRecipients}`;
				if (!allParticipants.includes(normalizedSender)) {
					continue;
				}
			}

			return String((row as any).thread_id);
		}
		return null;
	}

	// ── Email creation (Drizzle) ───────────────────────────────────

	async createEmail(folder: string, email: EmailData, attachments: AttachmentData[], ruleBody?:string) {
		const sql = this.ctx.storage.sql;
		const insert = (evaluate: boolean): Dispatch[] | null => this.ctx.storage.transactionSync(() => {
			if (this.#closed()) throw new Error("Mailbox is being removed");
			if (email.ingest_key && sql.exec("SELECT 1 FROM emails WHERE ingest_key=?",email.ingest_key).toArray().length) return null;
			this.#insertEmail(folder, email, attachments);
			if (!evaluate || !email.ingest_key) return [];
			const config = settings(sql);
			if (!config.rules.length && !config.vacation?.enabled && !config.blocked.length) return [];
			return processMail(sql,config,email.external_body ? {...email,body:ruleBody ?? null}:email,attachments).dispatch;
		});
		try { return insert(true); }
		catch {
			const stored = insert(false);
			if (stored) {
				try { record(sql,"smtp",{id:"configuration",revision:0},email.id,"evaluate","failed"); }
				catch { console.error("Could not log rule failure"); }
			}
			return stored;
		}
	}

	#insertEmail(folder: string, email: EmailData, attachments: AttachmentData[]) {
		// Resolve folder name or ID to the actual folder ID.
		const folderRow = this.db
			.select({ id: schema.folders.id })
			.from(schema.folders)
			.where(or(eq(schema.folders.id, folder), eq(schema.folders.name, folder)))
			.limit(1)
			.get();

		if (!folderRow) {
			throw new Error(
				`createEmail: folder "${folder}" not found. ` +
					"Ensure the folder exists before inserting an email.",
			);
		}

		const folderId = folderRow.id;
		const isSent = folderId === Folders.SENT;

		// Sent emails are always read — the sender obviously knows what they wrote.
		// This prevents sent replies from inflating thread_unread_count.
		this.db
			.insert(schema.emails)
			.values({
				id: email.id,
				folder_id: folderId,
				subject: email.subject,
				sender: email.sender,
				recipient: email.recipient,
				cc: email.cc ?? null,
				bcc: email.bcc ?? null,
				date: email.date,
				read: isSent ? 1 : (email.read ? 1 : 0),
				starred: email.starred ? 1 : 0,
				body: email.body,
				in_reply_to: email.in_reply_to ?? null,
				email_references: email.email_references ?? null,
				thread_id: email.thread_id ?? null,
				message_id: email.message_id ?? null,
				raw_headers: email.raw_headers ?? null,
				envelope_to: email.envelope_to ?? null,
				smtp_sender: email.smtp_sender ?? null,
				raw_size: email.raw_size ?? null,
				identity_id: email.identity_id ?? null,
				signature_body: email.signature_body ?? null,
				has_original: email.has_original ?? 0,
				external_body: email.external_body ?? 0,
				ingest_key: email.ingest_key ?? null,
				compose_mode: email.compose_mode ?? null,
			})
			.run();

		if (attachments.length > 0) {
			this.db.insert(schema.attachments).values(attachments).run();
		}
	}
}
