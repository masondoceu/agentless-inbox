import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { contactInput, MAX_CONTACT_FILE } from "../../shared/contacts";
import { formatContactFile, parseContactFile } from "../lib/contact-files";
import type { MailboxContext } from "../lib/mailbox";

const contacts = new Hono<MailboxContext>();
const base = "/api/v1/mailboxes/:mailboxId";
const directory = base + "/contacts";
const format = z.enum(["csv", "vcf"]);
const ids = z.array(z.string().uuid()).min(1).max(1000).transform((value) => [...new Set(value)]);

contacts.get(directory, async (c) => {
	const query = z.object({
		q: z.string().max(200).default(""),
		sort: z.enum(["name", "email", "updated"]).default("name"),
		page: z.coerce.number().int().min(1).max(200).default(1),
	}).parse(c.req.query());
	return c.json(await c.var.mailboxStub.getContacts(query.q.trim(), query.sort, (query.page - 1) * 30, 30));
});

async function save(c: Context<MailboxContext>, id?: string) {
	const input = contactInput.parse(await c.req.json());
	const result = await c.var.mailboxStub.saveContact(input, id);
	if (result.status === "saved") return c.json(result.contact, id ? 200 : 201);
	if (result.status === "missing") return c.json({ error: "Contact unavailable." }, 404);
	const error = result.status === "duplicate" ? "This address belongs to another contact." : "Contact limit reached.";
	return c.json({ error }, 409);
}

const contactLimit = bodyLimit({ maxSize: 32 * 1024 });
contacts.post(directory, contactLimit, (c) => save(c));
contacts.put(directory + "/:id", contactLimit, (c) => save(c, z.string().uuid().parse(c.req.param("id"))));
contacts.delete(directory + "/:id", async (c) => {
	const id = z.string().uuid().parse(c.req.param("id"));
	return await c.var.mailboxStub.deleteContacts([id]) ? c.body(null, 204) : c.json({ error: "Contact unavailable." }, 404);
});
contacts.post(directory + "/delete", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
	const input = z.object({ ids }).parse(await c.req.json());
	return c.json({ deleted: await c.var.mailboxStub.deleteContacts(input.ids) });
});

contacts.post(directory + "/import", bodyLimit({ maxSize: MAX_CONTACT_FILE }), async (c) => {
	const type = format.parse(c.req.query("format"));
	let parsed;
	try {
		parsed = parseContactFile(await c.req.arrayBuffer(), type);
	} catch (error) {
		return c.json({ error: error instanceof Error && !(error instanceof TypeError) ? error.message : "Invalid UTF-8 contact file." }, 400);
	}
	const counts = await c.var.mailboxStub.importContacts(parsed.contacts);
	return c.json({ ...counts, invalid: parsed.invalid });
});

contacts.post(directory + "/export", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
	const input = z.object({ format, ids: ids.optional() }).parse(await c.req.json());
	const rows = await c.var.mailboxStub.exportContacts(input.ids);
	if (!rows) return c.json({ error: "Export exceeds 4 MiB. Select fewer contacts." }, 413);
	const data = formatContactFile(rows, input.format);
	if (new TextEncoder().encode(data).length > MAX_CONTACT_FILE) {
		return c.json({ error: "Export exceeds 4 MiB. Select fewer contacts." }, 413);
	}
	return c.body(data, 200, {
		"Content-Type": input.format === "csv" ? "text/csv; charset=utf-8" : "text/vcard; charset=utf-8",
		"Content-Disposition": `attachment; filename="contacts.${input.format}"`,
		"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
	});
});

contacts.get(base + "/recipients", async (c) => {
	const query = z.string().max(200).default("").parse(c.req.query("q"));
	c.header("Cache-Control", "private, no-store");
	return c.json(await c.var.mailboxStub.recipientSuggestions(query.trim()));
});

export default contacts;
