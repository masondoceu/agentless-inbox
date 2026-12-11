import type { Contact, ContactInput, RecipientSuggestion } from "../../shared/contacts";
import { MAX_CONTACT_FILE, MAX_CONTACTS } from "../../shared/contacts";
import { parseRecipients } from "../../shared/recipients";

type ContactRow = Omit<Contact, "emails"> & { addresses: string };
const contactColumns = `c.id, c.name, c.organization, c.phone, c.notes, c.created_at, c.updated_at, COALESCE((SELECT json_group_array(address) FROM
	(SELECT address FROM contact_addresses WHERE contact_id = c.id ORDER BY position)), '[]') AS addresses`;

function contactOf(row: ContactRow): Contact {
	const { addresses, ...contact } = row;
	return { ...contact, emails: JSON.parse(addresses) };
}

function like(query: string) {
	return "%" + normal(query).replace(/[\\%_]/g, "\\$&") + "%";
}

function normal(text: string) {
	return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

export function contactsPage(sql: SqlStorage, query: string, sort: "name" | "email" | "updated", offset: number, limit: number) {
	const where = `(c.search_name LIKE ?1 ESCAPE '\\' OR c.search_organization LIKE ?1 ESCAPE '\\' OR EXISTS (
		SELECT 1 FROM contact_addresses ca WHERE ca.contact_id = c.id AND ca.address LIKE ?1 ESCAPE '\\'))`;
	const order = sort === "updated" ? "c.updated_at DESC" : sort === "email"
		? "(SELECT MIN(address) FROM contact_addresses WHERE contact_id = c.id)" : "c.search_name";
	const search = like(query);
	const total = sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM contacts c WHERE ${where}`, search).one().count;
	const rows = sql.exec<ContactRow>(`SELECT ${contactColumns} FROM contacts c WHERE ${where}
		ORDER BY ${order}, c.id LIMIT ?2 OFFSET ?3`, search, limit, offset).toArray();
	return { contacts: rows.map(contactOf), total };
}

export function writeContact(sql: SqlStorage, input: ContactInput, id?: string) {
	const existing = id ? sql.exec<{ id: string }>("SELECT id FROM contacts WHERE id = ?", id).toArray()[0] : undefined;
	if (id && !existing) return { status: "missing" as const };
	if (!id && sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM contacts").one().count >= MAX_CONTACTS) {
		return { status: "full" as const };
	}
	for (const email of input.emails) {
		const owner = sql.exec<{ contact_id: string }>("SELECT contact_id FROM contact_addresses WHERE address = ?", email).toArray()[0];
		if (owner && owner.contact_id !== id) return { status: "duplicate" as const };
	}
	const contactId = id || crypto.randomUUID();
	const now = new Date().toISOString();
	sql.exec(`INSERT INTO contacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name = excluded.name, organization = excluded.organization,
		phone = excluded.phone, notes = excluded.notes, updated_at = excluded.updated_at,
		search_name = excluded.search_name, search_organization = excluded.search_organization`,
		contactId, input.name, input.organization, input.phone, input.notes, now, now, normal(input.name), normal(input.organization));
	sql.exec("DELETE FROM contact_addresses WHERE contact_id = ?", contactId);
	input.emails.forEach((address, position) => sql.exec("INSERT INTO contact_addresses VALUES (?, ?, ?)", address, contactId, position));
	return { status: "saved" as const, contact: contactOf(sql.exec<ContactRow>(
		`SELECT ${contactColumns} FROM contacts c WHERE c.id = ?`, contactId,
	).one()) };
}

export function contactExport(sql: SqlStorage, ids?: string[]) {
	const contacts: Contact[] = [];
	const encoder = new TextEncoder();
	let size = 0;
	const rows = ids ? ids.values() : sql.exec<{ id: string }>("SELECT id FROM contacts ORDER BY search_name, id").toArray().map(({ id }) => id);
	for (const id of rows) {
		const row = sql.exec<ContactRow>(`SELECT ${contactColumns} FROM contacts c WHERE c.id = ?`, id).toArray()[0];
		if (!row) continue;
		size += encoder.encode([row.name, row.organization, row.phone, row.notes, row.addresses].join("\n")).length;
		if (size > MAX_CONTACT_FILE) return null;
		contacts.push(contactOf(row));
	}
	return contacts;
}

export function suggestRecipients(sql: SqlStorage, query: string): RecipientSuggestion[] {
	const search = like(query);
	const contacts = sql.exec<{ email: string; name: string }>(`SELECT a.address AS email, c.name FROM contact_addresses a
		JOIN contacts c ON a.contact_id = c.id WHERE c.search_name LIKE ?1 ESCAPE '\\' OR a.address LIKE ?1 ESCAPE '\\'
		ORDER BY c.search_name, a.position, a.address LIMIT 12`, search).toArray();
	const seen = new Set(contacts.map(({ email }) => email));
	const results: RecipientSuggestion[] = contacts.map((value) => ({ ...value, source: "contact" }));
	const recent = sql.exec<{ recipient: string | null; cc: string | null; raw_headers: string | null }>(`SELECT e.recipient, e.cc, e.raw_headers
		FROM send_attempts s JOIN emails e ON e.id = s.sent_id
		ORDER BY s.started_at DESC, s.id DESC LIMIT 200`).toArray();
	const normalized = normal(query);
	for (const row of recent) {
		let names: string[] = [];
		try {
			const headers = JSON.parse(row.raw_headers || "[]");
			if (Array.isArray(headers)) names = headers.filter((item) => /^(to|cc)$/i.test(item.key)).map((item) => item.value);
		} catch { /* legacy headers */ }
		for (const { email, name } of parseRecipients([...names, row.recipient, row.cc].filter(Boolean).join(", ")).addresses) {
			if (seen.has(email) || !(email.includes(normalized) || normal(name || "").includes(normalized))) continue;
			seen.add(email);
			results.push({ email, name: name || "", source: "recent" });
			if (results.length >= 20) return results;
		}
	}
	return results;
}
