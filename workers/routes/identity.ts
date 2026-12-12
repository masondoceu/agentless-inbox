import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { configuredDomains, identityRegistry } from "../identity";
import { validMailboxId, type MailboxContext } from "../lib/mailbox";

const routes = new Hono<MailboxContext>();
const admin = "/api/v1/administration";
const box = "/api/v1/mailboxes/:mailboxId";
const email = z.string().trim().max(254).email().transform((address) => address.toLowerCase());
const id = z.string().uuid();
const rev = z.number().int().nonnegative();
const grant = z.object({
	userId: id.optional(),
	email: email.optional(),
	role: z.enum(["owner", "member", "reader"]).nullable(),
	revision: rev,
}).refine((value) => Boolean(value.userId) !== Boolean(value.email));

const sender = z.object({
	email, name: z.string().trim().max(200).regex(/^[^\r\n]*$/), replyTo: z.union([email, z.literal("")]),
	signature: z.object({ enabled: z.boolean(), html: z.string().max(64000).optional(), text: z.string().max(64000).optional() }),
	active: z.boolean(), default: z.boolean(),
});

const actor = (c: Context<MailboxContext>) => ({ id: c.var.session.id, requestId: c.var.requestId });
const registry = (c: Context<MailboxContext>) => identityRegistry(c.env);
type Result = { status: 201 | 204 | 400 | 403 | 404 | 409; error?: string };
const respond = (c: Context<MailboxContext>, result: Result) => result.error
	? c.json({ error: result.error }, result.status as 400 | 403 | 404 | 409)
	: c.body(null, 204);

routes.get("/api/v1/session", (c) => c.json(c.var.session));
routes.use(admin + "/*", bodyLimit({ maxSize: 256 * 1024 }), async (c, next) => {
	if (!c.var.session.admin) return c.json({ error: "Access denied." }, 403);
	await next();
});

routes.get(admin + "/users", async (c) => {
	const after = z.union([id, z.literal("")]).parse(c.req.query("after") || "");
	const results = await registry(c).users(c.var.session.id, after);
	if (!results) return c.json({ error: "Access denied." }, 403);
	return c.json({ users: results.slice(0, 100), next: results.length > 100 ? results[99].id : null });
});
routes.put(admin + "/users/:userId", async (c) => {
	const changes = z.object({ status: z.enum(["pending", "active", "disabled"]), admin: z.boolean(), revision: rev }).parse(await c.req.json());
	return respond(c, await registry(c).changeUser(actor(c), id.parse(c.req.param("userId")), changes));
});
routes.get(admin + "/mailboxes", async (c) => {
	const result = await registry(c).catalog(c.var.session.id);
	return result ? c.json(result) : c.json({ error: "Access denied." }, 403);
});
routes.get(admin + "/domains", (c) => c.json(configuredDomains(c.env)));
routes.get(admin + "/audit", async (c) => {
	const before = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).parse(c.req.query("before") || Number.MAX_SAFE_INTEGER);
	const results = await registry(c).audit(c.var.session.id, before);
	if (!results) return c.json({ error: "Access denied." }, 403);
	return c.json({ entries: results.slice(0, 50), next: results.length > 50 ? results[49].id : null });
});

function mailbox(c: Context<MailboxContext>) {
	const mailboxId = c.req.param("mailboxId")?.toLowerCase() || "";
	return validMailboxId(mailboxId) ? mailboxId : null;
}

for (const administrative of [true, false]) {
	const path = administrative ? admin + "/mailboxes/:mailboxId" : box;
	routes.get(path + "/permissions", async (c) => {
		const mailboxId = mailbox(c);
		const value = mailboxId && await registry(c).grants(c.var.session.id, mailboxId, administrative);
		return value ? c.json(value) : c.json({ error: "Permissions unavailable." }, 404);
	});
	routes.put(path + "/permissions", bodyLimit({ maxSize: 4096 }), async (c) => {
		const mailboxId = mailbox(c);
		if (!mailboxId) return c.json({ error: "Mailbox not found." }, 404);
		return respond(c, await registry(c).changeGrant(actor(c), mailboxId, grant.parse(await c.req.json()), administrative));
	});
	routes.get(path + "/aliases", async (c) => {
		const mailboxId = mailbox(c);
		const value = mailboxId && await registry(c).aliases(c.var.session.id, mailboxId, administrative);
		return value ? c.json(value) : c.json({ error: "Aliases unavailable." }, 404);
	});
}

routes.delete(admin + "/mailboxes/:mailboxId", async (c) => {
	const mailboxId = mailbox(c);
	if (!mailboxId) return c.json({ error: "Mailbox not found." }, 404);
	return respond(c, await registry(c).removeMailbox(actor(c), mailboxId, true));
});
routes.put(admin + "/mailboxes/:mailboxId/aliases", async (c) => {
	const mailboxId = mailbox(c);
	if (!mailboxId) return c.json({ error: "Mailbox not found." }, 404);
	const { address, previous, active } = z.object({ address: email, previous: email.optional(), active: z.boolean() }).parse(await c.req.json());
	return respond(c, await registry(c).changeAlias(actor(c), mailboxId, address, previous, active));
});
routes.delete(admin + "/mailboxes/:mailboxId/aliases/:address", async (c) => {
	const mailboxId = mailbox(c);
	if (!mailboxId) return c.json({ error: "Mailbox not found." }, 404);
	const address = email.parse(c.req.param("address"));
	return respond(c, await registry(c).changeAlias(actor(c), mailboxId, address, address, null));
});

routes.get(box + "/identities", async (c) => {
	const result = await registry(c).identities(c.var.session.id, c.var.mailboxId);
	return result ? c.json(result) : c.json({ error: "Mailbox not found." }, 404);
});
const identityId = z.union([id, z.literal("primary")]);
routes.put(box + "/identities/:id", bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
	return respond(c, await registry(c).changeIdentity(actor(c), c.var.mailboxId,
		identityId.parse(c.req.param("id")), sender.parse(await c.req.json())));
});
routes.delete(box + "/identities/:id", async (c) => {
	return respond(c, await registry(c).changeIdentity(actor(c), c.var.mailboxId, identityId.parse(c.req.param("id")), null));
});

export default routes;
