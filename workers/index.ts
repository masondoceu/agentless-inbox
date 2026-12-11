// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { z, ZodError } from "zod";
import { bodyLimit } from "hono/body-limit";
import { attachmentKey, cleanStagedObjects, mimeKey, safeFilename, safeImageType, storeAttachments } from "./lib/attachments";
import { searchFilters } from "./lib/search-options";
import { AttachmentSchema, boundedText, DraftIdSchema } from "./lib/schemas";
import { handleSendEmail, handleReplyEmail, handleForwardEmail } from "./routes/reply-forward";
import contactRoutes from "./routes/contacts";
import inboxRoutes from "./routes/inboxes";
import activityRoutes from "./routes/activity";
import { hasMimeHeaders, ingestMime, readMime, receiveEmail } from "./lib/mime";
import { MAX_ATTACHMENTS, MAX_COMPOSE_BYTES, MAX_MIME_BYTES } from "../shared/mail-limits";
import { Folders } from "../shared/folders";
import type { Env } from "./types";
import { availableMailboxes, requireMailbox, type MailboxContext } from "./lib/mailbox";

type AppContext = Context<MailboxContext>;

// -- Request body schemas (kept for validation) ---------------------

const CreateMailboxBody = z.object({
	email: z.string().email(),
	name: z.string().min(1),
	settings: z.record(z.any()).optional(),
});

const DraftBody = z.object({
	to: z.string().max(16384).optional(),
	cc: z.string().max(16384).optional(),
	bcc: z.string().max(16384).optional(),
	subject: z.string().max(998).optional(),
	body: boundedText,
	in_reply_to: z.string().max(998).optional(),
	references: z.array(z.string().max(998).regex(/^[^<>\s]+$/)).max(50).optional(),
	thread_id: z.string().max(998).optional(),
	draft_id: DraftIdSchema.optional(),
	revision: z.number().int().nonnegative().optional(),
	write_id: z.string().uuid().optional(),
	compose_mode: z.enum(["new", "reply", "reply-all", "forward"]).optional(),
	attachments: z.array(AttachmentSchema).max(MAX_ATTACHMENTS).optional(),
});

// -- Helpers --------------------------------------------------------

function slugify(text: string) { // can return "" for non-alphanumeric input
	return text.toString().toLowerCase()
		.replace(/\s+/g, "-").replace(/[^\w-]+/g, "")
		.replace(/--+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
}

function intQuery(c: AppContext, key: string): number | undefined {
	const v = c.req.query(key);
	if (!v) return undefined;
	const n = Number(v);
	return Number.isNaN(n) ? undefined : n;
}

function boolQuery(c: AppContext, key: string): boolean | undefined {
	const v = c.req.query(key);
	if (v === undefined || v === "") return undefined;
	return v === "true" || v === "1";
}

// -- App & middleware -----------------------------------------------

const app = new Hono<MailboxContext>();
app.use("/api/*", cors({
	origin: (origin) => {
		// Same-origin requests have no Origin header — allow them.
		if (!origin) return origin;
		// In development, allow localhost for Vite dev server.
		try {
			const url = new URL(origin);
			if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return origin;
		} catch { /* invalid origin */ }
		// Block all other cross-origin requests. The app is served from the
		// same origin as the API, so legitimate browser requests never send
		// an Origin header. Returning undefined omits Access-Control-Allow-Origin.
		return undefined;
	},
}));
app.use("/api/v1/mailboxes/:mailboxId/*", requireMailbox);
app.use("/api/*", async (c, next) => {
	const origin = c.req.header("Origin");
	if (origin && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && origin !== new URL(c.req.url).origin) {
		return c.json({ error: "Cross-origin request refused." }, 403);
	}
	await next();
});

app.onError((error, c) => {
	if (error instanceof ZodError || error instanceof SyntaxError) return c.json({ error: "Invalid request." }, 400);
	console.error("Mailbox request failed", error);
	return c.json({ error: "Mailbox request failed." }, 500);
});
app.use("/api/v1/mailboxes/:mailboxId/drafts", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails/:id/reply", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails/:id/forward", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.route("/", contactRoutes);
app.route("/", inboxRoutes);
app.route("/", activityRoutes);

// -- Config ---------------------------------------------------------

app.get("/api/v1/config", (c) => {
	const domainsRaw = c.env.DOMAINS || "";
	const domains = domainsRaw.split(",").map((d) => d.trim()).filter(Boolean);
	const emailAddresses = c.env.EMAIL_ADDRESSES ?? [];
	return c.json({ domains, emailAddresses });
});

// -- Mailboxes ------------------------------------------------------

app.get("/api/v1/mailboxes", async (c) => {
	const allMailboxes = await availableMailboxes(c.env);
	return c.json(allMailboxes.map((m) => ({ ...m, name: m.id })));
});

app.post("/api/v1/mailboxes", async (c) => {
	const { name, settings, email: rawEmail } = CreateMailboxBody.parse(await c.req.json());
	const email = rawEmail.toLowerCase();
	const domains = c.env.DOMAINS.split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
	if (!domains.includes(email.split("@").at(-1)!)) return c.json({ error: "Mailbox domain is not configured." }, 403);
	const allowedAddresses = (c.env.EMAIL_ADDRESSES ?? []) as string[];
	if (allowedAddresses.length > 0 && !allowedAddresses.map((a) => a.toLowerCase()).includes(email)) {
		return c.json({ error: "Mailbox creation is restricted to configured EMAIL_ADDRESSES" }, 403);
	}
	const defaultSettings = { fromName: name, forwarding: { enabled: false, email: "" }, signature: { enabled: false, text: "" }, autoReply: { enabled: false, subject: "", message: "" } };
	const finalSettings = { ...defaultSettings, ...settings };
	const stub = c.env.MAILBOX.get(c.env.MAILBOX.idFromName(email));
	if (!(await stub.registerMailbox(email, JSON.stringify(finalSettings)))) return c.json({ error: "Mailbox already exists" }, 409);
	return c.json({ id: email, email, name, settings: finalSettings }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const obj = await c.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
	if (!obj) return c.json({ error: "Not found" }, 404);
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings: await obj.json() });
});

app.put("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const { settings } = (await c.req.json()) as { settings: Record<string, unknown> };
	const key = `mailboxes/${mailboxId}.json`;
	const current = await c.env.BUCKET.head(key);
	if (!current) return c.json({ error: "Not found" }, 404);
	if (!(await c.env.BUCKET.put(key, JSON.stringify(settings), { onlyIf: { etagMatches: current.etag } }))) {
		return c.json({ error: "Mailbox settings changed. Reload and try again." }, 409);
	}
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings });
});

app.delete("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const key = `mailboxes/${mailboxId}.json`;
	if (!(await c.env.BUCKET.head(key))) return c.json({ error: "Not found" }, 404);
	if (!(await c.var.mailboxStub.removeMailbox(mailboxId))) return c.json({ error: "A message is being sent from this mailbox." }, 409);
	return c.body(null, 204);
});

// -- Emails ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const folder = c.req.query("folder");
	const thread_id = c.req.query("thread_id");
	const threaded = boolQuery(c, "threaded");
	const page = intQuery(c, "page");
	const limit = intQuery(c, "limit");
	const sortColumn = c.req.query("sortColumn") as any;
	const sortDirection = c.req.query("sortDirection") as "ASC" | "DESC" | undefined;
	const stub = c.var.mailboxStub;

	if (threaded && folder) {
		const emails = await (stub as any).getThreadedEmails({ folder, page, limit });
		const totalCount = await (stub as any).countThreadedEmails(folder);
		return c.json({ emails, totalCount });
	}
	const emails = await stub.getEmails({ folder, thread_id, page, limit, sortColumn, sortDirection });
	if (folder) {
		const totalCount = await stub.countEmails({ folder, thread_id });
		return c.json({ emails, totalCount });
	}
	return c.json(emails);
});

app.post("/api/v1/mailboxes/:mailboxId/emails", handleSendEmail);

app.post("/api/v1/mailboxes/:mailboxId/bulk", async (c: AppContext) => {
	const selection = z.object({
		ids: z.array(z.string().min(1).max(128)).min(1).max(100),
		folder: z.string().min(1).max(128).optional(),
		threaded: z.boolean().default(false),
		action: z.enum(["read", "unread", "star", "unstar", "move", "delete"]),
		folderId: z.string().min(1).max(128).optional(),
	}).parse(await c.req.json());
	const affected = await c.var.mailboxStub.applyBulk(selection);
	if (affected === null) return c.json({ error: "Folder not found." }, 400);
	if (affected === "busy") return c.json({ error: "A selected draft is being sent." }, 409);
	return c.json({ affected });
});

app.post("/api/v1/mailboxes/:mailboxId/drafts", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const { to, cc, bcc, subject, body, in_reply_to, references, thread_id, draft_id, revision, write_id, compose_mode, attachments } = DraftBody.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const id = draft_id || crypto.randomUUID();
	const date = new Date().toISOString();
	const keys: string[] = [];
	try {
		const files = attachments ? await storeAttachments(c.env.BUCKET, stub, keys, id, attachments) : undefined;
		const saved = await stub.saveDraft({
			id, subject: subject || "", sender: mailboxId, recipient: to || "",
			cc, bcc, date, body, in_reply_to, thread_id: thread_id || in_reply_to || id, compose_mode,
			email_references: references?.length ? JSON.stringify(references) : null,
		}, files, revision, write_id);
		if (saved === null) {
			await cleanStagedObjects(stub, keys);
			return c.json({ error: "This draft changed or was already sent. Reopen it to continue." }, 409);
		}
		if (saved.replayed) await cleanStagedObjects(stub, keys);
		return c.json({ id, draft_id: id, revision: saved.revision, status: "draft", subject: subject || "", recipient: to || "", date }, 201);
	} catch (error) {
		await cleanStagedObjects(stub, keys);
		throw error;
	}
});

app.post("/api/v1/mailboxes/:mailboxId/import", bodyLimit({ maxSize: MAX_MIME_BYTES }), async (c: AppContext) => {
	const bytes = await readMime(c.req.raw.body);
	if (!bytes || !hasMimeHeaders(bytes)) return c.json({ error: "Invalid or oversized .eml file." }, 400);
	const id = await ingestMime(bytes, c.req.param("mailboxId")!.toLowerCase(), c.env, null);
	return c.json({ id }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId/emails/:id/original.eml", async (c: AppContext) => {
	const id = c.req.param("id")!;
	if (!(await c.var.mailboxStub.hasOriginal(id))) return c.notFound();
	const object = await c.env.BUCKET.get(mimeKey(id));
	if (!object) return c.notFound();
	return new Response(object.body, { headers: {
		"Content-Type": "message/rfc822", "Content-Disposition": `attachment; filename="${safeFilename(id)}.eml"`,
		"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
		"Content-Security-Policy": "sandbox; default-src 'none'",
	} });
});

app.get("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const email = await c.var.mailboxStub.getEmail(c.req.param("id")!);
	if (!email) return c.json({ error: "Email not found" }, 404);
	return new Response(JSON.stringify(email), {
		headers: { "Content-Type": "application/json" },
	});
});

app.put("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const { read, starred } = (await c.req.json()) as { read?: boolean; starred?: boolean };
	const email = await c.var.mailboxStub.updateEmail(c.req.param("id")!, { read, starred });
	return email ? c.json(email) : c.json({ error: "Email not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const id = c.req.param("id")!;
	if (!(await c.var.mailboxStub.deleteEmail(id))) return c.json({ error: "Not found" }, 404);
	return c.body(null, 204);
});

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/move", async (c: AppContext) => {
	const { folderId } = (await c.req.json()) as { folderId: string };
	const success = await c.var.mailboxStub.moveEmail(c.req.param("id")!, folderId);
	return success ? c.json({ status: "moved" }) : c.json({ error: "Folder not found" }, 400);
});

// -- Threads --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", async (c: AppContext) => {
	return c.json(await (c.var.mailboxStub as any).getThreadEmails(c.req.param("threadId")!));
});

app.post("/api/v1/mailboxes/:mailboxId/threads/:threadId/read", async (c: AppContext) => {
	await c.var.mailboxStub.markThreadRead(c.req.param("threadId")!);
	return c.json({ status: "marked_read" });
});

// -- Reply / Forward ------------------------------------------------

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/reply", handleReplyEmail);
app.post("/api/v1/mailboxes/:mailboxId/emails/:id/forward", handleForwardEmail);

// -- Folders --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => c.json(await c.var.mailboxStub.getFolders()));

app.post("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const slug = slugify(name);
	if (!slug) return c.json({ error: "Folder name must contain alphanumeric characters" }, 400);
	const f = await c.var.mailboxStub.createFolder(slug, name);
	return f ? c.json(f, 201) : c.json({ error: "Folder with this name already exists" }, 409);
});

app.put("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const f = await c.var.mailboxStub.updateFolder(c.req.param("id")!, name);
	return f ? c.json(f) : c.json({ error: "Folder not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const ok = await c.var.mailboxStub.deleteFolder(c.req.param("id")!);
	return ok ? c.body(null, 204) : c.json({ error: "Folder not found or cannot be deleted" }, 400);
});

// -- Search ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/search", async (c: AppContext) => {
	const searchOpts = searchFilters(c.req.query());
	const stub = c.var.mailboxStub as any;
	const emails = await stub.searchEmails({ ...searchOpts, page: intQuery(c, "page"), limit: intQuery(c, "limit") });
	const totalCount = await stub.countSearchResults(searchOpts);
	return c.json({ emails, totalCount });
});

// -- Attachments ----------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId", async (c: AppContext) => {
	const emailId = c.req.param("emailId")!;
	const attachmentId = c.req.param("attachmentId")!;
	const attachment = await c.var.mailboxStub.getAttachment(attachmentId);
	if (!attachment || attachment.email_id !== emailId) return c.json({ error: "Attachment not found" }, 404);
	const obj = await c.env.BUCKET.get(attachmentKey(attachment));
	if (!obj) return c.json({ error: "Attachment file not found" }, 404);
	const headers = new Headers();
	headers.set("Content-Type", safeImageType(attachment.mimetype) ? attachment.mimetype : "application/octet-stream");
	headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(safeFilename(attachment.filename)).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16))}`);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Cache-Control", "private, no-store");
	headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
	return new Response(obj.body, { headers });
});

export { app, receiveEmail };
