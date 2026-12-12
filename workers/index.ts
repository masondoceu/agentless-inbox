// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { configSchema, manualSchema } from "../shared/postmaster";
import { policy } from "./lib/automatic";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { z, ZodError } from "zod";
import { bodyLimit } from "hono/body-limit";
import { attachmentKey, cleanStagedObjects, mimeKey, safeFilename, safeImageType, storeAttachments } from "./lib/attachments";
import { searchFilters } from "./lib/search-options";
import { AttachmentSchema, boundedText, DraftIdSchema, SendingIdentityId } from "./lib/schemas";
import { handleSendEmail, handleReplyEmail, handleForwardEmail } from "./routes/reply-forward";
import contactRoutes from "./routes/contacts";
import inboxRoutes from "./routes/inboxes";
import activityRoutes from "./routes/activity";
import identityRoutes from "./routes/identity";
import { identityRegistry } from "./identity";
import { InvalidMime, ingestMime, readMime, receiveEmail } from "./lib/mime";
import { MAX_ATTACHMENTS, MAX_COMPOSE_BYTES, MAX_MIME_BYTES } from "../shared/mail-limits";
import { Folders } from "../shared/folders";
import type { Env } from "./types";
import { availableMailboxes, requireMailbox, type MailboxContext } from "./lib/mailbox";
import { logFailure } from "./lib/diagnostics";

type AppContext = Context<MailboxContext>;

// -- Request body schemas (kept for validation) ---------------------

const mailboxSettings = z.looseObject({
	fromName: z.string().max(200).regex(/^[^\r\n]*$/).optional(),
	signature: z.looseObject({
		enabled: z.boolean(), text: z.string().max(64000).optional(), html: z.string().max(64000).optional(),
	}).optional(),
});

const CreateMailboxBody = z.object({
	email: z.string().email().max(254),
	name: z.string().min(1).max(200),
	settings: mailboxSettings.optional(),
	ownerId: z.string().uuid().optional(),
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
	identity_id: SendingIdentityId.optional(),
	signature_body: z.string().max(256000).optional(),
	attachments: z.array(AttachmentSchema).max(MAX_ATTACHMENTS).optional(),
});

// -- Helpers --------------------------------------------------------

function intQuery(c: AppContext, key: string): number | undefined {
	const value = c.req.query(key);
	return value === undefined ? undefined : z.coerce.number().int().min(1).max(key === "limit" ? 100 : 10000).parse(value);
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
			if (import.meta.env.DEV && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return origin;
		} catch { /* invalid origin */ }
		// Block all other cross-origin requests. The app is served from the
		// same origin as the API, so legitimate browser requests never send
		// an Origin header. Returning undefined omits Access-Control-Allow-Origin.
		return undefined;
	},
}));
app.use("/api/*", async (c, next) => {
	const origin = c.req.header("Origin");
	const source = c.req.header("Sec-Fetch-Site");
	if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)
		&& (origin ? origin !== new URL(c.req.url).origin : source === "cross-site" || source === "same-site")) {
		return c.json({ error: "Cross-origin request refused." }, 403);
	}
	await next();
});
app.use("/api/v1/mailboxes/:mailboxId/*", requireMailbox);

app.onError((error, c) => {
	if (error instanceof ZodError || error instanceof SyntaxError) return c.json({ error: "Invalid request." }, 400);
	logFailure("mailbox-request", error, c.var.requestId);
	return c.json({ error: "Mailbox request failed." }, 500);
});
app.use("/api/v1/mailboxes/:mailboxId/drafts", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails/:id/reply", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes/:mailboxId/emails/:id/forward", bodyLimit({ maxSize: MAX_COMPOSE_BYTES }));
app.use("/api/v1/mailboxes", bodyLimit({ maxSize: 2 * 1024 * 1024 }));
app.use("/api/v1/mailboxes/:mailboxId", bodyLimit({ maxSize: 2 * 1024 * 1024 }));
app.route("/", contactRoutes);
app.route("/", inboxRoutes);
app.route("/", activityRoutes);
app.route("/", identityRoutes);

// -- Config ---------------------------------------------------------

app.get("/api/v1/config", (c) => {
	const domainsRaw = c.env.DOMAINS || "";
	const domains = domainsRaw.split(",").map((d) => d.trim()).filter(Boolean);
	const emailAddresses = c.var.session.admin ? c.env.EMAIL_ADDRESSES ?? [] : [];
	return c.json({ domains: c.var.session.admin ? domains : [], emailAddresses });
});

// -- Mailboxes ------------------------------------------------------

app.get("/api/v1/mailboxes", async (c) => {
	const allMailboxes = await availableMailboxes(c.env, c.var.session.id);
	return c.json(allMailboxes.map((m) => ({ ...m, name: m.id })));
});

app.post("/api/v1/mailboxes", async (c) => {
	if (!c.var.session.admin) return c.json({ error: "Access denied." }, 403);
	const { name, settings, ownerId, email: rawEmail } = CreateMailboxBody.parse(await c.req.json());
	const email = rawEmail.toLowerCase();
	const domains = c.env.DOMAINS.split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
	if (!domains.includes(email.split("@").at(-1)!)) return c.json({ error: "Mailbox domain is not configured." }, 403);
	const allowedAddresses = (c.env.EMAIL_ADDRESSES ?? []) as string[];
	if (allowedAddresses.length > 0 && !allowedAddresses.map((a) => a.toLowerCase()).includes(email)) {
		return c.json({ error: "Mailbox creation is restricted to configured EMAIL_ADDRESSES" }, 403);
	}
	const defaultSettings = { fromName: name, forwarding: { enabled: false, email: "" }, signature: { enabled: false, text: "" }, autoReply: { enabled: false, subject: "", message: "" } };
	const finalSettings = { ...defaultSettings, ...settings };
	const result = await identityRegistry(c.env).createMailbox({ id: c.var.session.id, requestId: c.var.requestId }, email, JSON.stringify(finalSettings), ownerId);
	if ("error" in result && result.error) return c.json({ error: result.error }, result.status as 400 | 403 | 404 | 409);
	return c.json({ id: email, email, name, settings: finalSettings }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.var.mailboxId;
	const obj = await c.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
	if (!obj) return c.json({ error: "Not found" }, 404);
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, role: c.var.mailboxRole, settings: await obj.json(), settings_revision: obj.etag });
});

app.put("/api/v1/mailboxes/:mailboxId", async (c) => {
	if (c.var.mailboxRole !== "owner") return c.json({ error: "Access denied." }, 403);
	const mailboxId = c.var.mailboxId;
	const { settings, revision } = z.object({
		settings: mailboxSettings, revision: z.string().regex(/^[a-f0-9]{32}(?:-\d+)?$/i),
	}).parse(await c.req.json());
	const saved = await identityRegistry(c.env).saveSettings(
		{ id: c.var.session.id, requestId: c.var.requestId }, mailboxId, JSON.stringify(settings), revision,
	);
	if ("error" in saved) return c.json({ error: saved.error }, saved.status);
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, role: c.var.mailboxRole, settings, settings_revision: saved.etag });
});

app.delete("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.var.mailboxId;
	if (c.var.mailboxRole !== "owner") return c.json({ error: "Access denied." }, 403);
	const result = await identityRegistry(c.env).removeMailbox({ id: c.var.session.id, requestId: c.var.requestId }, mailboxId, false);
	if ("error" in result && result.error) return c.json({ error: result.error }, result.status as 400 | 403 | 404 | 409);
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

const outboxPath="/api/v1/mailboxes/:mailboxId/outbox";
app.get(outboxPath,async (c:AppContext)=>c.json(await c.var.mailboxStub.listOutbox()));
app.post(outboxPath,bodyLimit({maxSize:4096}),async(c:AppContext)=>{
	const {id,version,action,at}=z.object({id:z.string().max(128),version:z.number().int(),action:z.enum(["cancel","reschedule","now"]),at:z.number().int().optional()}).parse(await c.req.json());
	return await c.var.mailboxStub.changeJob(id,version,c.var.session.id,c.var.mailboxRole==="owner",action,at)
		? c.json({ok:true}) : c.json({error:"Send changed or no longer available."},409);
});

app.post("/api/v1/mailboxes/:mailboxId/emails", handleSendEmail);

app.post("/api/v1/mailboxes/:mailboxId/bulk", async (c: AppContext) => {
	const selection = z.object({
		ids: z.array(z.string().min(1).max(128)).min(1).max(100),
		folder: z.string().min(1).max(128).optional(),
		threaded: z.boolean().default(false),
		wakeAt: z.number().int().optional(),
		action: z.enum(["snooze","read", "unread", "star", "unstar", "move", "delete"]),
		folderId: z.string().min(1).max(128).optional(),
	}).parse(await c.req.json());
	const affected = await c.var.mailboxStub.applyBulk(selection);
	if (affected === null) return c.json({ error: "Folder not found." }, 400);
	if (affected === "busy") return c.json({ error: "A selected draft is being sent." }, 409);
	return c.json({ affected });
});

app.post("/api/v1/mailboxes/:mailboxId/drafts", async (c: AppContext) => {
	const mailboxId = c.var.mailboxId;
	const { to, cc, bcc, subject, body, in_reply_to, references, thread_id, draft_id, revision, write_id, compose_mode, attachments, identity_id, signature_body } = DraftBody.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const identity = (await identityRegistry(c.env).identities(c.var.session.id, mailboxId))
		?.find((entry) => entry.id === (identity_id || "primary"));
	if (!identity) return c.json({ error: "Sending identity unavailable." }, 409);
	const id = draft_id || crypto.randomUUID();
	const date = new Date().toISOString();
	const keys: string[] = [];
	try {
		const files = attachments ? await storeAttachments(c.env.BUCKET, stub, keys, id, attachments) : undefined;
		const saved = await stub.saveDraft({
			id, subject: subject || "", sender: identity.email, recipient: to || "",
			identity_id: identity.id, signature_body,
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
	if (!bytes) return c.json({ error: "Invalid or oversized .eml file." }, 400);
	try {
		const id = await ingestMime(bytes, c.var.mailboxId, c.env, null);
		return c.json({ id }, 201);
	} catch (error) {
		if (error instanceof InvalidMime) return c.json({ error: "Invalid or oversized .eml file." }, 400);
		throw error;
	}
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
	const { read, starred } = z.object({ read: z.boolean().optional(), starred: z.boolean().optional() }).parse(await c.req.json());
	const email = await c.var.mailboxStub.updateEmail(c.req.param("id")!, { read, starred });
	return email ? c.json(email) : c.json({ error: "Email not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const id = c.req.param("id")!;
	const raw = c.req.query("revision");
	const revision = raw === undefined ? undefined : z.coerce.number().int().nonnegative().parse(raw);
	const result = await c.var.mailboxStub.deleteEmail(id, revision);
	if (result === "busy") return c.json({ error: "This draft is being sent." }, 409);
	if (result === "conflict") return c.json({ error: "This draft changed. Reopen it before discarding." }, 409);
	if (!result) return c.json({ error: "Not found" }, 404);
	return c.body(null, 204);
});

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/move", async (c: AppContext) => {
	const { folderId } = z.object({ folderId: z.string().min(1).max(128) }).parse(await c.req.json());
	const success = await c.var.mailboxStub.moveEmail(c.req.param("id")!, folderId);
	return success ? c.json({ status: "moved" }) : c.json({ error: "Folder not found" }, 400);
});

// -- Threads --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", async (c: AppContext) => {
	const stub = c.var.mailboxStub as unknown as { getThreadEmails(id: string): Promise<unknown> };
	const messages = await stub.getThreadEmails(c.req.param("threadId")!);
	if (messages === null) return c.json({ error: "This conversation is too large to load together." }, 413);
	return new Response(JSON.stringify(messages), { headers: { "Content-Type": "application/json" } });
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

const foldersPath = "/api/v1/mailboxes/:mailboxId/folders";
app.use(foldersPath + "/*", bodyLimit({maxSize:2048}));
const folderName = z.object({ name: z.string().trim().normalize().min(1).max(80).regex(/^[^\x00-\x1f/]+$/) });
app.post(foldersPath, async c => {
	if (c.var.mailboxRole !== "owner") return c.json({error:"Access denied."},403);
	const folder = await c.var.mailboxStub.saveFolder(folderName.parse(await c.req.json()).name);
	return folder ? c.json(folder,201) : c.json({error:"Folder name in use."},409);
});
app.put(foldersPath + "/:id", async c => {
	if (c.var.mailboxRole !== "owner") return c.json({error:"Access denied."},403);
	const folder = await c.var.mailboxStub.saveFolder(folderName.parse(await c.req.json()).name,c.req.param("id")!);
	return folder ? c.json(folder) : c.json({error:"Folder unavailable or name in use."},409);
});
app.delete(foldersPath + "/:id", async c => {
	if (c.var.mailboxRole !== "owner") return c.json({error:"Access denied."},403);
	return await c.var.mailboxStub.deleteFolder(c.req.param("id")!) ? c.body(null,204)
		: c.json({error:"Only empty custom folders without rules can be deleted."},409);
});

const rulesPath = "/api/v1/mailboxes/:mailboxId/postmaster";
app.use(rulesPath + "/*", bodyLimit({maxSize:128*1024}),async(c,next)=>{
	if (c.var.mailboxRole !== "owner") return c.json({error:"Access denied."},403);
	await next();
});
app.get(rulesPath, async c=>c.json({config:await c.var.mailboxStub.postmaster(),policy:policy(c.env)}));
app.put(rulesPath, async c=>{
	const config = configSchema.parse(await c.req.json());
	const identities = await identityRegistry(c.env).identities(c.var.session.id,c.var.mailboxId);
	const allowed = policy(c.env);
	const effects = config.rules.filter(r=>r.enabled).flatMap(r=>r.actions).filter(a=>"identity" in a);
	if (config.vacation?.enabled) effects.push({...config.vacation,type:"reply"});
	for (const effect of effects) {
		if (!identities?.some(i=>i.id===effect.identity && i.active)
			|| (effect.type==="forward" ? !allowed.forward.includes(effect.to) : !allowed.replies))
			return c.json({error:"Check active identities and automation policy."},400);
	}
	if (await identityRegistry(c.env).role(c.var.session.id,c.var.mailboxId)!=="owner") return c.json({error:"Access denied."},403);
	const saved = await c.var.mailboxStub.savePostmaster(config,c.var.session.id);
	return saved ? c.json(saved) : c.json({error:"Settings or folders changed. Reopen before editing."},409);
});
app.get(rulesPath + "/runs",async c=>c.json(await c.var.mailboxStub.runs(z.coerce.number().int().positive().parse(c.req.query("before") || Number.MAX_SAFE_INTEGER))));
app.post(rulesPath + "/run",async c=>{
	const input = manualSchema.parse(await c.req.json());
	const batch = await c.var.mailboxStub.runRules(input,c.var.mailboxId,c.var.session.id);
	return batch ? c.json(batch) : c.json({error:"Mail or rules changed. Preview again."},409);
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
