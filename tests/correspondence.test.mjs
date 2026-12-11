import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mailboxUrl, startWorker } from "./worker-fixture.mjs";

let app;
const one = "one@example.com", two = "two@example.com";
const box = (address) => mailboxUrl(address);
const contacts = (address) => box(address) + "/contacts";
const base = "/api/v1/inboxes";
const post = (json, headers) => ({ method: "POST", json, headers });
const form = { name: "Érica 日本", emails: ["erica@example.net", "work@example.net", "ERICA@example.net"], organization: "Café, Ltda.", phone: "+55 11", notes: 'Linha 1\nLinha "2"' };

before(async () => {
	app = await startWorker();
	for (const email of [one, two]) await request("/api/v1/mailboxes", 201, post({ email, name: email }));
});
after(async () => app?.close());

async function request(url, expected, options) {
	const response = await app.request(url, options);
	const text = await response.text();
	assert.equal(response.status, expected, url + " " + text.slice(0, 240));
	return response.headers.get("Content-Type")?.includes("application/json") ? JSON.parse(text) : text;
}

test("contact CRUD, Unicode search and suggestions stay in the originating mailbox", async () => {
	const saved = await request(contacts(one), 201, post(form));
	assert.deepEqual(saved.emails, ["erica@example.net", "work@example.net"]);
	assert.ok(saved.created_at && saved.updated_at);
	assert.equal((await request(contacts(one) + "?q=erica", 200)).total, 1);
	assert.equal((await request(contacts(two), 200)).total, 0);
	assert.equal((await request(box(two) + "/recipients?q=erica", 200)).length, 0);
	assert.equal((await request(box(one) + "/recipients?q=erica", 200)).length, 2);
	await request(contacts(one), 409, post({ name: "Duplicate", emails: ["work@example.net"] }));
	const updated = await request(contacts(one) + "/" + saved.id, 200, { method: "PUT", json: { ...form, name: "Érica Updated" } });
	assert.equal(updated.id, saved.id);
	assert.equal(updated.created_at, saved.created_at);
	await request(contacts(two) + "/" + saved.id, 404, { method: "DELETE" });
	await request(contacts(one) + "/" + saved.id, 204, { method: "DELETE" });
	assert.equal((await request(contacts(one), 200)).total, 0);
});

test("CSV and vCard round-trip Unicode, quotes, multiple addresses and skip duplicates", async () => {
	const contact = await request(contacts(one), 201, post(form));
	const exportFile = (type) => app.request(contacts(one) + "/export", post({ format: type, ids: [contact.id] }));
	const upload = async (to, type, body, expected = 200) => request(contacts(to) + "/import?format=" + type, expected, {
		method: "POST", headers: { "Content-Type": "application/octet-stream" }, body,
	});
	for (const format of ["csv", "vcf"]) {
		const exported = await exportFile(format);
		assert.equal(exported.status, 200);
		assert.match(exported.headers.get("content-disposition"), new RegExp("contacts\\." + format));
		const bytes = await exported.arrayBuffer();
		const imported = await upload(two, format, bytes);
		assert.deepEqual(imported, { imported: 1, duplicate: 0, full: 0, invalid: 0 });
		assert.equal((await upload(two, format, bytes)).duplicate, 1);
		const [copied] = (await request(contacts(two), 200)).contacts;
		assert.equal(copied.name, form.name);
		assert.deepEqual(copied.emails, ["erica@example.net", "work@example.net"]);
		assert.equal(copied.notes, form.notes);
		assert.equal(copied.phone, form.phone);
		await request(contacts(two) + "/delete", 200, post({ ids: [copied.id, copied.id] }));
	}
	await upload(two, "csv", 'Name,Email\n"Sofia,sofia@example.net', 400);
	await upload(two, "vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:broken\r\n", 400);
	assert.equal((await upload(two, "csv", "Name,Email\nInvalid,not-an-email\n")).invalid, 1);
});

test("confirmed recipients support named addresses and deduplicate across To, Cc and Bcc", async () => {
	const payload = {
		from: one, to: [{ email: "known@example.net", name: "José, J." }, "KNOWN@example.net"],
		cc: ["known@example.net", "copy@example.net"], bcc: ["copy@example.net", "blind@example.net"],
		subject: "Confirm", text: "Test",
	};
	const sent = await request(box(one) + "/emails", 202, post(payload, { "x-fixture-send": "accept", "x-fixture-attempt": "contacts-named" }));
	const [file] = (await app.bucket.list({ prefix: "fixture/contacts-named/" })).objects;
	const submitted = await (await app.bucket.get(file.key)).json();
	assert.deepEqual(submitted.to, [{ email: "known@example.net", name: "José, J." }]);
	assert.deepEqual(submitted.cc, ["copy@example.net"]);
	assert.deepEqual(submitted.bcc, ["blind@example.net"]);
	assert.ok(sent.id);
	for (const [mode, status] of [["reject", 422], ["unknown", 502]]) {
		await request(box(one) + "/emails", status, post({ from: one, to: mode + "@example.net", subject: mode, text: "Test" }, { "x-fixture-send": mode }));
	}
	const list = await request(box(one) + "/recipients?q=jose", 200);
	assert.deepEqual(list, [{ email: "known@example.net", name: "José, J.", source: "recent" }]);
	const all = await request(box(one) + "/recipients", 200);
	assert.ok(all.some(({ email }) => email === "copy@example.net"));
	assert.ok(all.every(({ email }) => !["blind@example.net", "unknown@example.net", "reject@example.net"].includes(email)));
	assert.equal((await request(box(two) + "/recipients", 200)).length, 0);
	const search = await request(base + "?view=search&subject=Confirm", 200);
	assert.equal(search.emails[0].id, sent.id);
	assert.equal(Object.hasOwn(search.emails[0], "bcc"), false);
});

async function seed(mailbox, id, day, thread = id, subject = "Aggregate fixture") {
	const message = { id, date: "2026-01-" + String(day).padStart(2, "0") + "T10:00:00Z",
		subject, sender: "test@example.net", recipient: mailbox, body: "Fixture body", thread_id: thread };
	await app.mailbox(mailbox).createEmail("inbox", message, []);
	return { ...message, mailboxId: mailbox };
}

async function collect(path, limit) {
	let cursor, rows = [], start, unread;
	do {
		const response = await request(path + "&limit=" + limit + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), 200);
		if (!start) { start = response.start; unread = response.unread; }
		assert.ok(response.emails.length <= limit);
		rows.push(...response.emails);
		cursor = response.next;
		assert.ok(rows.length < 100);
	} while (cursor);
	return { rows, unread, start };
}

test("unified inbox globally merges uneven pages and keeps identical IDs distinct", async () => {
	const expected = [];
	for (let day = 3; day <= 12; day++) expected.push(await seed(one, "one-" + day, day));
	expected.push(await seed(one, "same-id", 13, "same-thread", "Shared subject"));
	expected.push(await seed(two, "same-id", 13, "same-thread", "Shared subject"));
	await seed(two, "older-member", 2, "same-thread");
	expected.push(await seed(two, "two-tie", 13));
	expected.sort((a, b) => b.date.localeCompare(a.date) || a.mailboxId.localeCompare(b.mailboxId) || b.id.localeCompare(a.id));
	const path = base + "?view=inbox";
	const { rows, unread, start } = await collect(path, 3);
	assert.deepEqual(rows.map(({ mailboxId, id }) => [mailboxId, id]), expected.map(({ mailboxId, id }) => [mailboxId, id]));
	assert.equal(unread, expected.length + 1);
	assert.equal(rows.find(({ mailboxId, id }) => mailboxId === two && id === "same-id").thread_count, 2);
	const restored = await request(path + "&limit=3&cursor=" + start, 200);
	assert.deepEqual(restored.emails.map(({ mailboxId, id }) => [mailboxId, id]), rows.slice(0, 3).map(({ mailboxId, id }) => [mailboxId, id]));
	const { rows: search } = await collect(base + "?view=search&subject=Shared&from=test@example.net&is_read=false", 1);
	assert.deepEqual(search.map(({ mailboxId, id }) => [mailboxId, id]), [[one, "same-id"], [two, "same-id"]]);
	await request(base + "?view=search&cursor=" + start, 400);
	await request(base + "?view=inbox", 403, { authHeaders: {} });
});

test("unified bulk operates on source mailboxes and reports partial failures", async () => {
	const items = [one, two].map((mailboxId) => ({ mailboxId, id: "same-id" }));
	const payload = { action: "star", view: "inbox", items };
	await request(base + "?view=inbox", 503, { headers: { "x-fixture-unavailable-mailbox": two } });
	const partial = await request(base + "/bulk", 200, post(payload, { "x-fixture-unavailable-mailbox": two }));
	assert.deepEqual(partial.results.map(({ mailboxId, affected }) => [mailboxId, affected]), [[one, 1], [two, undefined]]);
	assert.equal((await app.mailbox(one).getEmail("same-id")).starred, true);
	assert.equal((await app.mailbox(two).getEmail("same-id")).starred, false);
	await request(base + "/bulk", 200, post({ ...payload, action: "archive" }));
	assert.equal((await app.mailbox(one).getEmail("same-id")).folder_id, "archive");
	assert.equal((await app.mailbox(two).getEmail("same-id")).folder_id, "archive");
	assert.equal((await app.mailbox(two).getEmail("older-member")).folder_id, "archive");
	const denied = await request(base + "/bulk", 200, post({ ...payload, items: [{ mailboxId: "missing@example.com", id: "same-id" }] }));
	assert.ok(denied.results[0].error);
});
