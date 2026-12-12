import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { MailListRow, MailWindow } from "../durableObject";
import { availableMailboxes, mailboxStub, type MailboxContext } from "../lib/mailbox";
import { searchFilters } from "../lib/search-options";
import { logFailure } from "../lib/diagnostics";
import { identityRegistry } from "../identity";
import { canWriteMail } from "../../shared/identity";

const inboxes = new Hono<MailboxContext>();
const base = "/api/v1/inboxes";
const width = 5;
const cursorSchema = z.object({
	asOf: z.number().finite().min(0).max(6e6),
	time: z.number().finite().min(0).max(6e6),
	mailboxId: z.string().max(254), id: z.string().max(256),
	scope: z.string().max(10000),
});
type Cursor = z.infer<typeof cursorSchema>;
type Item = Omit<MailListRow, "bcc" | "sort_time"> & { sort_time: number; mailboxId: string };

function compareText(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function order(a: Item, b: Item) {
	return b.sort_time - a.sort_time || compareText(a.mailboxId, b.mailboxId) || compareText(b.id, a.id);
}

function encodeCursor(cursor: Cursor) {
	const bytes = new TextEncoder().encode(JSON.stringify(cursor));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseCursor(wire: string) {
	try {
		const bytes = Uint8Array.from(atob(wire.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
		return cursorSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
	} catch {
		return null;
	}
}

inboxes.get(base, async (c) => {
	const input = z.object({
		view: z.enum(["inbox", "search"]).default("inbox"),
		limit: z.coerce.number().int().min(1).max(50).default(25),
		cursor: z.string().max(16000).optional(),
	}).parse(c.req.query());
	const filters = searchFilters(c.req.query());
	const scope = JSON.stringify([c.var.session.id, c.var.session.revision, input.view, input.view === "search" ? filters : null]);
	const cursor = input.cursor ? parseCursor(input.cursor) : null;
	if (input.cursor && (!cursor || cursor.scope !== scope || cursor.time > cursor.asOf)) {
		return c.json({ error: "Invalid page cursor." }, 400);
	}
	const asOf = cursor?.asOf ?? Date.now() / 86400000 + 2440587.5;
	const boxes = await availableMailboxes(c.env, c.var.session.id);
	let page: Item[] = [], unread = 0;
	try {
		for (let i = 0; i < boxes.length; i += width) {
			const batches = await Promise.all(boxes.slice(i, i + width).map(async ({ id }) => {
				const window: MailWindow = { asOf };
				if (cursor) window.before = { time: cursor.time, id: cursor.id, tie: compareText(id, cursor.mailboxId) };
				const stub = mailboxStub(c.env, id);
				const limit = input.limit + 1;
				const batch = input.view === "search"
					? { emails: await stub.searchEmails({ ...filters, limit, window }), unread: 0 }
					: await stub.inboxSlice(window, limit);
				const items = batch.emails.map(({ bcc: _bcc, ...row }) => ({ ...row, sort_time: row.sort_time ?? 0, mailboxId: id }));
				return { items, unread: batch.unread };
			}));
			for (const batch of batches) {
				unread += batch.unread;
				page.push(...batch.items);
			}
			page = page.sort(order).slice(0, input.limit + 1);
		}
	} catch (error) {
		logFailure("unified-inbox-page", error, c.var.requestId);
		return c.json({ error: "One or more mailboxes are unavailable. Retry this page." }, 503);
	}
	const more = page.length > input.limit;
	const items = page.slice(0, input.limit);
	const tail = items.at(-1);
	const next = more && tail ? encodeCursor({ asOf, time: tail.sort_time, mailboxId: tail.mailboxId, id: tail.id, scope }) : null;
	const start = encodeCursor({ asOf, time: asOf, mailboxId: "", id: "", scope });
	c.header("Cache-Control", "private, no-store");
	return c.json({ emails: items.map(({ sort_time: _time, ...email }) => email), next, start, unread });
});

inboxes.post(base + "/bulk", bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
	const input = z.object({
		view: z.enum(["inbox", "search"]),
		items: z.array(z.object({ mailboxId: z.string().max(254), id: z.string().min(1).max(128) })).min(1).max(100),
		action: z.enum(["read", "unread", "star", "unstar", "archive", "spam", "inbox", "delete"]),
	}).parse(await c.req.json());
	const available = new Set((await availableMailboxes(c.env, c.var.session.id)).filter(({ role }) => canWriteMail(role)).map((box) => box.id));
	const groups = new Map<string, Set<string>>();
	for (const item of input.items) {
		const ids = groups.get(item.mailboxId) || new Set();
		ids.add(item.id);
		groups.set(item.mailboxId, ids);
	}
	const entries = [...groups];
	const results: { mailboxId: string; error?: string; affected?: number }[] = [];
	for (let i = 0; i < entries.length; i += width) {
		results.push(...await Promise.all(entries.slice(i, i + width).map(async ([mailboxId, ids]) => {
			if (!available.has(mailboxId)) return { mailboxId, error: "Mailbox unavailable." };
			try {
				const role = await identityRegistry(c.env).role(c.var.session.id, mailboxId);
				if (!canWriteMail(role ?? undefined)) return { mailboxId, error: "Mailbox unavailable." };
				const result = await mailboxStub(c.env, mailboxId).applyBulk({
					ids: [...ids], folder: input.view === "inbox" ? "inbox" : undefined,
					threaded: input.view === "inbox",
					action: input.action === "archive" || input.action === "spam" || input.action === "inbox" ? "move" : input.action, folderId: input.action,
				});
				if (typeof result !== "number") return { mailboxId, error: result === "busy" ? "A selected draft is being sent." : "Action unavailable." };
				return { mailboxId, affected: result };
			} catch (error) {
				logFailure("unified-bulk-action", error, c.var.requestId);
				return { mailboxId, error: "Could not update this mailbox." };
			}
		})));
	}
	return c.json({ results });
});

export default inboxes;
