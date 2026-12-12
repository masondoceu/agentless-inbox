import { bodyKey } from "../lib/attachments";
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
	body: string | null;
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
export const MAX_RULE_BODY = 2 * 1024 * 1024;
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
				(["sent", "draft","~snoozed"].includes(a.folder) ||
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
	if (source === "settings" || result === "failed") trimRuns(sql);
}

function trimRuns(sql: SqlStorage) {
	sql.exec("DELETE FROM rule_runs WHERE id <= (SELECT MAX(id)-2000 FROM rule_runs)");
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
	const incomplete = new Set<string>();
	const addresses = (key: string) => {
		const raw = headers.get(key)?.join(",");
		if (raw === undefined) return [];
		if (!raw.trim()) return [""];
		if (raw.length <= 8192) {
			const parsed = addressParser(raw, { flatten: true }).flatMap((a) => (a.address ? [a.address] : []));
			if (parsed.length) return parsed;
		}
		incomplete.add(key);
		return [];
	};
	const to = addresses("to");
	const cc = addresses("cc");
	const one = (value?: string | null) => (value == null ? [] : [value]);
	const knownHeaders = m.raw_headers != null && m.raw_headers.length <= 131072;
	const values = {
		envelopeFrom: m.envelope_to == null ? undefined : one(m.smtp_sender),
		envelopeTo: one(m.envelope_to),
		from: m.sender ? [m.sender] : headers.has("from") ? [""] : [],
		domain: one(m.sender?.split("@")[1]),
		recipient: [...to, ...cc],
		to,
		cc,
		replyTo: addresses("reply-to"),
		subject: m.subject ? [m.subject] : headers.has("subject") ? [""] : [],
		size: one(m.raw_size?.toString()),
		attachments: files.length ? ["yes"] : [],
		filename: files.map((f) => f.filename),
		mime: files.map((f) => f.mimetype),
	};
	const cache = new Map<string, string[]>();
	const answers = new Map<string, boolean | undefined>();
	let remaining = 16 * 1024 * 1024;
	function evaluate(c: Rule["conditions"][number]): boolean | undefined {
		const field = c.field;
		const header = field === "header" ? fold(c.header!) : "";
		if (
			(field === "envelopeFrom" && (m.smtp_sender == null || !m.envelope_to)) ||
			(field === "envelopeTo" && !m.envelope_to) ||
			(field === "size" && m.raw_size == null) ||
			(field === "body" && m.body == null) ||
			(["to", "cc", "replyTo", "recipient", "header"].includes(field) && !knownHeaders) ||
			(["from", "domain"].includes(field) && !m.sender && !knownHeaders) ||
			(field === "subject" && !m.subject && !knownHeaders) ||
			(field === "recipient" && (incomplete.has("to") || incomplete.has("cc"))) ||
			incomplete.has(field === "replyTo" ? "reply-to" : field)
		)
			return undefined;
		const key = field + ":" + header;
		let list = cache.get(key);
		if (!list) {
			const raw =
				field === "body"
					? [plain(m.body!, MAX_RULE_BODY)]
					: field === "header"
						? headers.get(header) || []
						: values[field]!;
			list = raw.map(fold);
			cache.set(key, list);
		}
		if (c.op === "exists") return list.length > 0;
		if (c.op === "missing") return list.length === 0;
		if (!list.length) return false;
		if (field === "body" && (remaining -= list[0].length) < 0) return undefined;
		const term = fold(c.value!);
		const found = list.some((value) => {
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
	function matches(c: Rule["conditions"][number]) {
		const key = JSON.stringify(c);
		if (!answers.has(key)) answers.set(key, evaluate(c));
		return answers.get(key);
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
					"x-forwarded-for",
					"x-auto-reply",
					"x-mailing-list",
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

export function sendRateLimit(sql: SqlStorage, automatic = false) {
	const now = Date.now();
	const { hourly, daily, automations } = sql
		.exec<{ hourly: number; daily: number; automations: number }>(
			`
		SELECT COUNT(*) FILTER(WHERE at>=?1) hourly, COUNT(*) daily, COUNT(*) FILTER(WHERE auto=1) automations
		FROM (SELECT started_at at,0 auto FROM send_attempts WHERE started_at>=?2
			UNION ALL SELECT at,1 auto FROM rule_effects WHERE at>=?2)`,
			now - 3600000,
			now - day,
		)
		.one();
	if (hourly >= 20) return "Rate limit exceeded: max 20 emails per hour per mailbox";
	if (daily >= 100) return "Rate limit exceeded: max 100 emails per day per mailbox";
	if (automatic && automations >= 50) return "daily automation limit";
	return null;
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
	const limit = sendRateLimit(sql, true);
	if (limit) return limit;
	sql.exec(
		"INSERT INTO rule_effects(key,token,at,recipient,result) VALUES(?,?,?,?,'uncertain')",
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
	let uncertain = false;
	const assignments = new Map<string, { entry: Entry; action: string }>();
	function assign(key: string, entry: Entry, action: string) {
		const prior = assignments.get(key);
		if (prior) log(prior.entry, prior.action, "superseded");
		assignments.set(key, { entry, action });
	}
	const log = (entry: Entry, action: string, result: string, token?: string) => {
		actions.push(action + (result === "completed" ? "" : " - " + result));
		if (!manual?.preview) record(sql, source, entry, m.id, action, result, token);
	};
	const listed = (items: string[]) =>
		items.includes(fold(m.sender || "")) || items.includes(fold(m.sender || "").split("@")[1]);
	const blocked = !manual && !listed(config.safe) && listed(config.blocked);
	for (const r of config.rules) {
		if (!r.enabled || (manual?.rule && manual.rule !== r.id)) continue;
		let unknown = false;
		const decisive = r.conditions.some((c) => {
			const outcome = matches(c);
			if (outcome === undefined) unknown = true;
			return outcome === r.any;
		});
		if (!decisive && unknown) {
			log(r, "evaluate", "inconclusive");
			uncertain = true;
			if (r.stop) break;
			continue;
		}
		if (decisive !== r.any) continue;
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
			assign(
				a.type === "read" || a.type === "unread"
					? "read"
					: a.type === "star" || a.type === "unstar"
						? "star"
						: "folder",
				r,
				a.type === "move" ? "move " + a.folder : a.type,
			);
		}
		if (r.stop) break;
	}
	if (blocked) {
		changes.folder = "spam";
		assign("folder", { id: "blocked", revision: config.revision }, "spam");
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
	for (const { entry, action } of assignments.values()) log(entry, action, "completed");
	const v = config.vacation;
	if (!manual && v?.enabled && (v.start === null || now >= v.start) && (v.end === null || now < v.end)) {
		pending.push({ entry: { id: "vacation", revision: config.revision }, action: { type: "reply", ...v } });
	}
	for (const { entry, action: a } of pending) {
		const token = crypto.randomUUID();
		const from = m.smtp_sender || "";
		const reason = manual
			? "manual"
			: uncertain
				? "inconclusive"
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
	if (!manual?.preview && actions.length) trimRuns(sql);
	return { dispatch, actions };
}

function activity(sql: SqlStorage) {
	return sql.exec<{ revision: number }>("SELECT revision FROM mailbox_activity WHERE id=1").one().revision;
}

export async function runBatch(
	storage: DurableObjectStorage,
	bucket: R2Bucket,
	input: Manual,
	authorized: () => Promise<boolean>,
	closed: () => boolean,
): Promise<Preview | null> {
	const sql = storage.sql;
	const version = activity(sql);
	const config = settings(sql);
	const rules = config.rules.filter((r) => r.enabled && (!input.rule || r.id === input.rule));
	if (
		closed() ||
		config.revision !== input.revision ||
		(input.rule && !rules.length) ||
		(input.version !== undefined && input.version !== version)
	)
		return null;
	const ids = input.ids;
	const page = sql
		.exec<{ id: string; cursor: number; external_body: number }>(
			"SELECT id,rowid AS cursor,external_body FROM emails WHERE rowid>? AND folder_id NOT IN ('draft','sent') AND " +
				(ids ? "id IN (SELECT value FROM json_each(?))" : "folder_id=?") +
				" ORDER BY rowid LIMIT 11",
			input.after || 0,
			ids ? JSON.stringify(ids) : input.folder!,
		)
		.toArray();
	const bodies = new Map<string, string>();
	const useBody = rules.some((r) => r.conditions.some((c) => c.field === "body"));
	if (useBody) {
		for (const row of page.slice(0, 10)) {
			if (!row.external_body) continue;
			try {
				const obj = await bucket.get(bodyKey(row.id), { range: { offset: 0, length: MAX_RULE_BODY } });
				if (obj && obj.size <= MAX_RULE_BODY) bodies.set(row.id, await obj.text());
				else await obj?.body.cancel();
			} catch {
				continue;
			}
		}
	}
	if (!(await authorized())) return null;
	return storage.transactionSync(() => {
		if (closed() || version !== activity(sql) || settings(sql).revision !== input.revision) return null;
		const rows: Preview["rows"] = [];
		for (const { id, external_body } of page.slice(0, 10)) {
			const m = sql
				.exec<Message>(
					"SELECT id,sender,subject,recipient,cc,raw_headers,envelope_to,smtp_sender,raw_size," +
						(useBody && !external_body ? "body" : "NULL AS body") +
						" FROM emails WHERE id=?",
					id,
				)
				.one();
			if (external_body) m.body = bodies.get(id) ?? null;
			const files = sql
				.exec<FileInfo>("SELECT filename,mimetype FROM attachments WHERE email_id=? LIMIT 100", id)
				.toArray();
			const { actions } = processMail(sql, config, m, files, input);
			if (actions.length) rows.push({ id, subject: m.subject, actions });
		}
		return { rows, version: activity(sql), next: page.length > 10 ? page[9].cursor : null };
	});
}
