import { addressParser } from "postal-mime";
import {
	fold,
	configSchema,
	type Config,
	type Effect,
	type Manual,
	type Rule,
	type Preview,
} from "../../shared/postmaster";

type Message = {
	id: string;
	sender: string;
	recipient: string;
	subject: string;
	body: string;
	raw_headers?: string | null;
	envelope_to?: string | null;
	cc?: string | null;
	smtp_sender?: string | null;
	raw_size?: number | null;
	ingest_key?: string | null;
};
type FileInfo = { filename: string; mimetype: string };
type Entry = Pick<Rule, "id" | "revision">;
export type Dispatch = { token: string; action: Effect; to: string; revision: number };
const day = 86400000;

export function settings(sql: SqlStorage): Config {
	const row = sql.exec<{ config: string }>("SELECT config FROM postmaster").toArray()[0];
	return row
		? configSchema.parse(JSON.parse(row.config))
		: { revision: 0, rules: [], safe: [], blocked: [], vacation: null };
}

export function save(sql: SqlStorage, next: Config, actor: string) {
	const previous = settings(sql);
	if (next.revision !== previous.revision) return null;
	const now = Date.now();
	for (const [index, rule] of next.rules.entries()) {
		const prior = previous.rules.find((r) => r.id === rule.id);
		for (const a of rule.actions) {
			if (
				a.type === "move" &&
				(["sent", "draft"].includes(a.folder) ||
					!sql.exec("SELECT 1 FROM folders WHERE id=?", a.folder).toArray().length)
			)
				return null;
		}
		if (rule.revision !== (prior?.revision ?? 0)) return null;
		rule.created = prior?.created ?? now;
		rule.updated = prior?.updated ?? now;
		if (previous.rules[index]?.id !== rule.id || JSON.stringify(rule) !== JSON.stringify(prior)) {
			rule.revision++;
			rule.updated = now;
		}
	}
	next.revision++;
	sql.exec("INSERT OR REPLACE INTO postmaster VALUES(1,?)", JSON.stringify(next));
	record(sql, "settings", { id: "configuration", revision: next.revision }, actor, "save", "completed");
	return next;
}

export function record(
	sql: SqlStorage,
	source: string,
	entry: Entry,
	message: string,
	action: string,
	result: string,
	diagnostic: string = crypto.randomUUID(),
) {
	sql.exec(
		"INSERT INTO rule_runs(at,source,rule,revision,message,action,result,diagnostic) VALUES(?,?,?,?,?,?,?,?)",
		Date.now(),
		source,
		entry.id,
		entry.revision,
		message,
		action,
		result,
		diagnostic,
	);
	sql.exec("DELETE FROM rule_runs WHERE id <= last_insert_rowid()-2000");
}

function facts(m: Message, files: FileInfo[]) {
	const headers = new Map<string, string[]>();
	for (const line of (m.raw_headers || "")
		.slice(0, 131072)
		.replace(/\r?\n[ \t]+/g, " ")
		.split(/\r?\n/)) {
		const i = line.indexOf(":");
		if (i < 1) continue;
		const key = fold(line.slice(0, i));
		if (!headers.has(key)) headers.set(key, []);
		headers.get(key)!.push(line.slice(i + 1).trim());
	}
	const addresses = (key: string, fallback?: string | null) =>
		headers.has(key)
			? addressParser(headers.get(key)!.join(",").slice(0, 8192), { flatten: true })
					.map((a) => a.address || "")
					.filter(Boolean)
			: fallback?.split(", ") || [];
	const to = addresses("to", m.envelope_to ? null : m.recipient);
	const cc = addresses("cc", m.cc);
	const one = (s?: string | null) => (s ? [s] : []);
	const values = {
		envelopeFrom: one(m.smtp_sender),
		envelopeTo: one(m.envelope_to),
		from: one(m.sender),
		domain: one(m.sender?.split("@")[1]),
		recipient: [...to, ...cc],
		to,
		cc,
		replyTo: addresses("reply-to"),
		subject: one(m.subject),
		body: one(plain(m.body || "")),
		size: m.raw_size ? [String(m.raw_size)] : [],
		attachments: files.length ? ["yes"] : [],
		filename: files.map((f) => f.filename),
		mime: files.map((f) => f.mimetype),
	};
	function matches(c: Rule["conditions"][number]) {
		const list = c.field === "header" ? headers.get(fold(c.header!)) || [] : values[c.field];
		if (c.op === "exists") return !!list.length;
		if (c.op === "missing") return !list.length;
		const term = fold(c.value!);
		const found = list.some((item) => {
			const value = fold(item);
			switch (c.op) {
				case "gt":
					return Number(value) > Number(term);
				case "lt":
					return Number(value) < Number(term);
				case "starts":
					return value.startsWith(term);
				case "ends":
					return value.endsWith(term);
				case "contains":
				case "excludes":
					return value.includes(term);
				default:
					return value === term;
			}
		});
		return c.op === "ne" || c.op === "excludes" ? !found : found;
	}
	const automated =
		[...headers.keys()].some(
			(k) =>
				k.startsWith("list-") ||
				k.startsWith("resent-") ||
				[
					"precedence",
					"x-auto-response-suppress",
					"x-agentless-loop",
					"x-loop",
					"x-forwarded-to",
					"x-autoreply",
					"x-autorespond",
				].includes(k),
		) ||
		headers.get("auto-submitted")?.some((v) => fold(v) !== "no") ||
		headers.get("content-type")?.some((v) => /multipart\/report|delivery-status/i.test(v));
	return { matches, automated, direct: values.recipient.some((v) => fold(v) === m.envelope_to) };
}

export function plain(body: string, limit = 65536) {
	return body
		.slice(0, limit)
		.replace(/<[^<>]*>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&")
		.replace(/\s+/g, " ")
		.trim();
}

function reserve(sql: SqlStorage, m: Message, a: Effect, token: string) {
	const now = Date.now();
	const to = a.type === "reply" ? m.smtp_sender! : a.to;
	const key = JSON.stringify([m.ingest_key, a.type, to]);
	sql.exec("DELETE FROM rule_effects WHERE at < ?", now - 90 * day);
	if (sql.exec("SELECT 1 FROM rule_effects WHERE key=?", key).toArray().length) return "duplicate";
	if (
		a.type === "reply" &&
		sql.exec("SELECT 1 FROM rule_effects WHERE recipient=? AND at>? LIMIT 1", to, now - day * a.days).toArray()
			.length
	)
		return "interval";
	if (sql.exec<{ n: number }>("SELECT count(*) n FROM rule_effects WHERE at>?", now - day).one().n >= 50)
		return "daily limit";
	sql.exec(
		"INSERT INTO rule_effects VALUES(?,?,?,?,'uncertain')",
		key,
		token,
		now,
		a.type === "reply" ? to : null,
	);
	return null;
}

export function processMail(sql: SqlStorage, config: Config, m: Message, files: FileInfo[], manual?: Manual) {
	const { matches, automated, direct } = facts(m, files);
	const source = manual ? "manual" : "smtp";
	const now = Date.now();
	const changes: { folder?: string; read?: number; starred?: number } = {};
	const pending: { entry: Entry; action: Effect }[] = [];
	const dispatch: Dispatch[] = [];
	const actions: string[] = [];
	const log = (entry: Entry, action: string, result: string, token?: string) => {
		actions.push(action + (result === "completed" ? "" : " · " + result));
		if (!manual?.preview) record(sql, source, entry, m.id, action, result, token);
	};
	const listed = (items: string[]) =>
		items.includes(fold(m.sender || "")) || items.includes(fold(m.sender || "").split("@")[1]);
	const blocked = !manual && !listed(config.safe) && listed(config.blocked);
	for (const r of config.rules) {
		if (!r.enabled || (manual?.rule && manual.rule !== r.id)) continue;
		if (!(r.any ? r.conditions.some(matches) : r.conditions.every(matches))) continue;
		for (const a of r.actions) {
			switch (a.type) {
				case "move":
					changes.folder = a.folder;
					break;
				case "archive":
				case "trash":
				case "spam":
					changes.folder = a.type;
					break;
				case "clean":
					changes.folder = "inbox";
					break;
				case "read":
				case "unread":
					changes.read = Number(a.type === "read");
					break;
				case "star":
				case "unstar":
					changes.starred = Number(a.type === "star");
					break;
				case "forward":
				case "reply":
					pending.push({ entry: r, action: a });
					continue;
			}
			log(r, a.type === "move" ? "move " + a.folder : a.type, "completed");
		}
		if (r.stop) break;
	}
	if (blocked) {
		changes.folder = "spam";
		log({ id: "blocked", revision: config.revision }, "spam", "completed");
	}
	if (!manual?.preview && Object.keys(changes).length) {
		sql.exec(
			"UPDATE emails SET folder_id=coalesce(?,folder_id),read=coalesce(?,read),starred=coalesce(?,starred) WHERE id=?",
			changes.folder ?? null,
			changes.read ?? null,
			changes.starred ?? null,
			m.id,
		);
	}
	if (!manual && (changes.read === 1 || (changes.folder && changes.folder !== "inbox"))) {
		sql.exec("DELETE FROM mail_arrivals WHERE email_id=?", m.id);
	}
	const v = config.vacation;
	if (!manual && v?.enabled && (v.start === null || now >= v.start) && (v.end === null || now < v.end)) {
		pending.push({ entry: { id: "vacation", revision: config.revision }, action: { type: "reply", ...v } });
	}
	for (const { entry, action: a } of pending) {
		const token = crypto.randomUUID();
		const from = m.smtp_sender || "";
		const reason = manual
			? "manual"
			: automated || !from || /^(mailer-daemon|postmaster|no-?reply|bounce)([+@-])/i.test(from)
				? "automated"
				: changes.folder === "spam" || changes.folder === "trash"
					? "filtered"
					: a.type === "reply" && (!direct || from !== m.sender)
						? "indirect"
						: dispatch.some((d) => d.action.type === a.type)
							? "limit"
							: reserve(sql, m, a, token);
		log(entry, a.type, reason ? "skipped: " + reason : "uncertain", token);
		if (!reason)
			dispatch.push({ action: a, token, to: a.type === "reply" ? from : a.to, revision: config.revision });
	}
	return { dispatch, actions };
}

export function runBatch(sql: SqlStorage, input: Manual): Preview | null {
	const config = settings(sql);
	if (config.revision !== input.revision || (input.rule && !config.rules.some((r) => r.id === input.rule)))
		return null;
	const ids = input.ids;
	const page = sql
		.exec<{ id: string; cursor: number }>(
			"SELECT id,rowid AS cursor FROM emails WHERE rowid>? AND folder_id NOT IN ('draft','sent') AND " +
				(ids ? "id IN (SELECT value FROM json_each(?))" : "folder_id=?") +
				" ORDER BY rowid LIMIT 11",
			input.after || 0,
			ids ? JSON.stringify(ids) : input.folder!,
		)
		.toArray();
	const rows: Preview["rows"] = [];
	for (const { id } of page.slice(0, 10)) {
		const m = sql
			.exec<Message>(
				"SELECT id,sender,subject,recipient,cc,raw_headers,envelope_to,smtp_sender,raw_size,substr(body,1,65536) AS body FROM emails WHERE id=?",
				id,
			)
			.one();
		const files = sql
			.exec<FileInfo>("SELECT filename,mimetype FROM attachments WHERE email_id=? LIMIT 100", id)
			.toArray();
		const { actions } = processMail(sql, config, m, files, input);
		if (actions.length) rows.push({ id, subject: m.subject, actions });
	}
	return { rows, next: page.length > 10 ? page[9].cursor : null };
}
