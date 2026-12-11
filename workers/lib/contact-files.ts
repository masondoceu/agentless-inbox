import { contactInput, MAX_CONTACT_IMPORT, type Contact, type ContactFormat, type ContactInput } from "../../shared/contacts";

function csvRows(text: string) {
	const rows: string[][] = [];
	let row: string[] = [], field = "", quoted = false, closed = false;
	const endField = () => { row.push(field); field = ""; closed = false; };
	const endRow = () => {
		endField();
		if (row.some((value) => value.trim())) rows.push(row);
		row = [];
		if (rows.length > MAX_CONTACT_IMPORT + 1) throw new Error("Too many contacts in this file.");
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch !== '"') field += ch;
			else if (text[i + 1] === '"') { field += '"'; i++; }
			else { quoted = false; closed = true; }
		} else if (ch === ",") {
			endField();
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			endRow();
		} else if (ch === '"' && !field && !closed) {
			quoted = true;
		} else if (closed || ch === '"') {
			throw new Error("Invalid CSV quoting.");
		} else {
			field += ch;
		}
	}
	if (quoted) throw new Error("Unclosed CSV field.");
	endRow();
	return rows;
}

function csvContacts(text: string) {
	const [header = [], ...data] = csvRows(text);
	const fields = header.map((value) => value.trim().toLowerCase().replace(/[^a-z0-9]/g, ""));
	const emailFields = fields.flatMap((value, index) => /^(email|emails|emailaddress|email\d+|email\d+value|emailaddress\d+|primaryemail|secondaryemail)$/.test(value) ? [index] : []);
	if (!emailFields.length) throw new Error("CSV requires an Email column.");
	const get = (row: string[], ...keys: string[]) => {
		const index = fields.findIndex((field) => keys.includes(field));
		return index < 0 ? "" : (row[index] || "").replace(/^'(?=[=+\-@\t\r])/g, "");
	};
	return data.map((row) => {
		const emails = emailFields.flatMap((index) => (row[index] || "").split(/[;\r\n]+/)).map((value) => value.trim()).filter(Boolean);
		return {
			name: get(row, "name", "displayname", "fullname") ||
				[get(row, "firstname", "givenname"), get(row, "lastname", "familyname")].filter(Boolean).join(" ") || emails[0],
			emails, organization: get(row, "organization", "company"),
			phone: get(row, "phone", "telephone"), notes: get(row, "notes", "note"),
		};
	});
}

function cardText(value: string) {
	return value.replace(/\\([nN,;\\])/g, (_, ch: string) => ch.toLowerCase() === "n" ? "\n" : ch);
}

function cardContacts(text: string) {
	const cards: { name: string; emails: string[]; organization: string; phone: string; notes: string }[] = [];
	let current: typeof cards[number] | undefined, version = "";
	for (const line of text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		if (/^BEGIN:VCARD$/i.test(line)) {
			if (current) throw new Error("Nested vCard.");
			current = { name: "", emails: [], organization: "", phone: "", notes: "" };
			version = "";
			continue;
		}
		if (!current) throw new Error("Invalid vCard file.");
		if (/^END:VCARD$/i.test(line)) {
			if (!["3.0", "4.0"].includes(version)) throw new Error("Use a vCard 3.0 or 4.0 file.");
			if (!current.name) current.name = current.emails[0] || "";
			cards.push(current);
			if (cards.length > MAX_CONTACT_IMPORT) throw new Error("Too many contacts in this file.");
			current = undefined;
			continue;
		}
		const match = /^((?:[^":]|"[^"]*")+):(.*)$/.exec(line);
		if (!match) throw new Error("Invalid vCard property.");
		const [key, ...params] = match[1].split(";");
		const field = key.split(".").at(-1)?.toUpperCase();
		if (params.some((part) => /^ENCODING=/i.test(part)) && ["FN", "EMAIL", "ORG", "TEL", "NOTE"].includes(field || "")) {
			throw new Error("Use a UTF-8 vCard without encoded text fields.");
		}
		const value = cardText(match[2]);
		switch (field) {
			case "VERSION": version = value; break;
			case "FN": current.name = value; break;
			case "EMAIL": if (value) current.emails.push(value.replace(/^mailto:/i, "")); break;
			case "ORG": current.organization = cardText(match[2].replace(/(?<!\\);/g, " / ")); break;
			case "TEL": if (!current.phone) current.phone = value.replace(/^tel:/i, ""); break;
			case "NOTE": current.notes = value; break;
		}
	}
	if (current || !cards.length) throw new Error("Incomplete vCard file.");
	return cards;
}

export function parseContactFile(buffer: ArrayBuffer, format: ContactFormat) {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/^\uFEFF/, "");
	if (!text.trim() || text.includes("\0")) throw new Error("Choose a UTF-8 contact file.");
	const rows = format === "csv" ? csvContacts(text) : cardContacts(text);
	const contacts: ContactInput[] = [];
	let invalid = 0;
	for (const row of rows) {
		const result = contactInput.safeParse(row);
		if (result.success) contacts.push(result.data);
		else invalid++;
	}
	return { contacts, invalid };
}

function foldCard(line: string) {
	const encoder = new TextEncoder();
	let result = "", bytes = 0;
	for (const character of line) {
		const length = encoder.encode(character).length;
		if (bytes + length > 75) { result += "\r\n "; bytes = 1; }
		result += character;
		bytes += length;
	}
	return result;
}

export function formatContactFile(contacts: Contact[], format: ContactFormat) {
	if (format === "csv") {
		const cell = (value: string) => {
			const safe = /^[\s]*[=+\-@\t\r]/.test(value) ? "'" + value : value;
			return '"' + safe.replace(/"/g, '""') + '"';
		};
		return "\uFEFFName,Emails,Organization,Phone,Notes,Created,Updated\r\n" + contacts.map((c) =>
			[c.name, c.emails.join(";"), c.organization, c.phone, c.notes, c.created_at, c.updated_at].map(cell).join(","),
		).join("\r\n") + "\r\n";
	}
	const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/\r?\n|\r/g, "\\n").replace(/[;,]/g, "\\$&");
	return contacts.flatMap((c) => ["BEGIN:VCARD", "VERSION:4.0", "FN:" + escape(c.name),
		...c.emails.map((email) => "EMAIL:" + escape(email)), ...(c.organization ? ["ORG:" + escape(c.organization)] : []),
		...(c.phone ? ["TEL;VALUE=text:" + escape(c.phone)] : []), ...(c.notes ? ["NOTE:" + escape(c.notes)] : []),
		"REV:" + c.updated_at.replace(/\.\d+Z$/, "Z").replace(/[-:]/g, ""), "END:VCARD",
	].map(foldCard)).join("\r\n") + (contacts.length ? "\r\n" : "");
}
