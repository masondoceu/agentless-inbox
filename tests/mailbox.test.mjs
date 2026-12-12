import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { file, mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const one = "one@example.com";
const two = "two@example.com";
const first = mailboxUrl(one);
const second = mailboxUrl(two);
let fixture;

async function api(url, expected, options) {
	const response = await fixture.request(url, options);
	const text = await response.text();
	assert.equal(response.status, expected, url + ": " + text.slice(0, 300));
	return response.headers.get("Content-Type")?.includes("application/json") ? JSON.parse(text) : text;
}
const post = (json, headers) => ({ method: "POST", json, headers });
async function receive(raw, recipient) {
	return api("/__receive", 204, { method: "POST", body: raw, headers: { "x-fixture-recipient": recipient } });
}
async function eventually(check) {
	for (let i = 0; i < 60; i++) {
		if (await check()) return;
		await delay(100);
	}
	assert.fail("condition did not become true");
}
function sending(tag, mode) { return { "x-fixture-attempt": tag, "x-fixture-send": mode }; }

before(async () => {
	fixture = await startWorker();
	await api("/api/v1/mailboxes", 201, post({ email: one, name: "One" }));
	await api("/api/v1/mailboxes", 201, post({ email: two, name: "Two" }));
});
after(async () => fixture?.close());

test("production Access rejects missing and wrong JWTs, and writes reject a foreign Origin", async () => {
	await api("/api/v1/mailboxes", 403, { authHeaders: {} });
	await api("/api/v1/mailboxes", 403, { authHeaders: { "cf-access-jwt-assertion": fixture.token("wrong") } });
	assert.equal((await api("/api/v1/mailboxes", 200)).length, 2);
	await api(first + "/folders", 403, post({ name: "blocked" }, { Origin: "https://example.net", Connection: "close" }));
});

test("inbound uses envelope, resolves aliases, deduplicates retries and isolates MIME and attachments", async () => {
	const raw = mime({ to: "other@example.net, two@example.com" });
	await receive(raw, "alias@example.com");
	await receive(raw, one);
	await receive(raw, two);
	await api("/__receive", 422, { method: "POST", body: raw, headers: { "x-fixture-recipient": "unconfigured@example.com" } });
	const inbox = await api(first + "/emails?folder=inbox", 200);
	const otherInbox = await api(second + "/emails?folder=inbox", 200);
	assert.equal(inbox.totalCount, 1);
	assert.equal(otherInbox.totalCount, 1);
	const id = inbox.emails[0].id;
	const otherId = otherInbox.emails[0].id;
	const email = await api(first + "/emails/" + id, 200);
	assert.match(email.raw_headers, /X-Fixture-Folded: first\r\n\tsecond/);
	assert.equal(email.has_original, 1);
	const original = await fixture.request(first + "/emails/" + id + "/original.eml");
	assert.equal(original.status, 200);
	assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw);
	const attachmentId = email.attachments[0].id;
	const download = await fixture.request(first + "/emails/" + id + "/attachments/" + attachmentId);
	assert.equal(await download.text(), "fixture bytes");
	assert.equal(download.headers.get("x-content-type-options"), "nosniff");
	await api(second + "/emails/" + id, 404);
	await api(second + "/emails/" + id + "/original.eml", 404);
	await api(first + "/emails/" + otherId + "/attachments/" + attachmentId, 404);
	await api(first + "/drafts", 409, post({ draft_id: id, body: "should not replace an inbox message" }));
	await api(first + "/emails/" + id, 200);
	await api(first + "/emails/" + id, 204, { method: "DELETE" });
	await eventually(async () => !(await fixture.bucket.head("messages/" + id + "/original.eml")) &&
		!(await fixture.bucket.head("attachments/" + id + "/" + attachmentId + "/example.txt")));
	assert.ok(await fixture.bucket.head("messages/" + otherId + "/original.eml"));
	const blindCopy = Buffer.from(mime({ id: "blind@example.net", subject: "BCC-only", attachment: false })
		.toString().replace(/^To:[^\r\n]*\r\n/m, ""));
	await receive(blindCopy, one);
	const blindInbox = await api(first + "/emails?folder=inbox", 200);
	assert.equal(blindInbox.emails[0].subject, "BCC-only");
	assert.equal(blindInbox.emails[0].recipient, one);
});

test("draft revision detects stale writers and R2 failure preserves previous draft and attachments", async () => {
	const id = "draft-atomic";
	const url = first + "/drafts";
	await api(url, 400, post({ draft_id: "invalid/key", body: "bad ID" }));
	const payload = { draft_id: id, revision: 0, body: "keeper", attachments: [file("kept.txt")] };
	assert.equal((await api(url, 201, post(payload))).revision, 1);
	const results = await Promise.all([
		fixture.request(url, post({ draft_id: id, revision: 1, body: "writer one" })),
		fixture.request(url, post({ draft_id: id, revision: 1, body: "writer two" })),
	]);
	assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
	const before = await api(first + "/emails/" + id, 200);
	const prefix = "attachments/" + id + "/";
	assert.equal((await fixture.bucket.list({ prefix })).objects.length, 1);
	await api(url, 500, post({
		draft_id: id, revision: 2, body: "must not win", attachments: [file("stage.txt"), file("broken.txt")],
	}, { "x-fixture-r2": "fail" }));
	const after = await api(first + "/emails/" + id, 200);
	assert.equal(after.body, before.body);
	assert.equal(after.draft_revision, 2);
	assert.deepEqual(after.attachments, before.attachments);
	await eventually(async () => (await fixture.bucket.list({ prefix })).objects.length === 1);
});

test("replaying a saved write can recover after losing the response", async () => {
	const id = "draft-replay";
	const draft = { draft_id: id, revision: 0, write_id: crypto.randomUUID(), body: "recoverable", attachments: [file("replay.txt")] };
	await api(first + "/drafts", 201, post(draft));
	const before = await api(first + "/emails/" + id, 200);
	const replay = await api(first + "/drafts", 201, post(draft));
	assert.equal(replay.revision, 1);
	const after = await api(first + "/emails/" + id, 200);
	assert.deepEqual(after.attachments, before.attachments);
});

test("send waits for acceptance, takes draft attachments, and blocks concurrent autosave and duplicate requests", async () => {
	const id = "draft-send";
	await api(first + "/drafts", 201, post({ draft_id: id, revision: 0, body: "send body", attachments: [file("outgoing.txt")] }));
	const email = { to: "recipient@example.net", from: one, subject: "Gate", text: "send body", draft_id: id, draft_revision: 1, request_id: id };
	const pending = fixture.request(first + "/emails", post(email, sending(id, "hold")));
	try {
		await eventually(async () => (await fixture.bucket.list({ prefix: "fixture/" + id + "/" })).objects.length === 1);
		assert.equal((await api(first + "/emails?folder=sent", 200)).totalCount, 0);
		await api(first + "/emails/" + id, 200);
		await api(first + "/drafts", 409, post({ draft_id: id, revision: 1, body: "concurrent" }));
		const duplicate = await api(first + "/emails", 502, post(email, sending(id, "accept")));
		assert.equal(duplicate.status, "uncertain");
	} finally {
		await fixture.bucket.put("fixture/release-" + id, "1");
	}
	const response = await pending;
	assert.equal(response.status, 202, await response.clone().text());
	const sent = await response.json();
	const saved = await api(first + "/emails/" + sent.id, 200);
	assert.equal(saved.message_id, "fixture-" + id + "@example.net");
	assert.equal(saved.attachments[0].filename, "outgoing.txt");
	await api(first + "/emails/" + id, 404);
	assert.equal((await api(first + "/emails", 202, post(email, sending(id, "accept")))).id, sent.id);
	assert.equal((await fixture.bucket.list({ prefix: "fixture/" + id + "/" })).objects.length, 1);
});

test("explicit rejection allows a retry; uncertain result retains draft and never resubmits", async () => {
	for (const [mode, status, classified] of [["reject", 422, "rejected"], ["unknown", 502, "uncertain"]]) {
		const id = "draft-" + mode;
		await api(first + "/drafts", 201, post({ draft_id: id, revision: 0, body: mode }));
		const email = { to: ["a@example.net"], from: one, subject: mode, text: mode, draft_id: id, draft_revision: 1, request_id: id };
		assert.equal((await api(first + "/emails", status, post(email, sending(id, mode)))).status, classified);
		await api(first + "/emails/" + id, 200);
		await api(first + "/emails", mode === "reject" ? 202 : 502, post(email, sending(id, "accept")));
		assert.equal((await fixture.bucket.list({ prefix: "fixture/" + id + "/" })).objects.length, mode === "reject" ? 2 : 1);
	}
});

test("a local simulator response without a receipt does not record a send", async () => {
	const id = "draft-no-receipt";
	await api(first + "/drafts", 201, post({ draft_id: id, revision: 0, body: "local mail" }));
	const payload = { from: one, to: "recipient@example.net", subject: "No receipt", text: "local mail", draft_id: id, draft_revision: 1, request_id: id };
	assert.equal((await api(first + "/emails", 502, post(payload, sending(id, "no-receipt")))).status, "uncertain");
	await api(first + "/emails/" + id, 200);
	const sent = await api(first + "/emails?folder=sent", 200);
	assert.ok(sent.emails.every((email) => email.subject !== "No receipt"));
});

test("excess recipients or files never reach the provider", async () => {
	const payload = { from: one, to: "a@example.net", subject: "Over the limit", text: "fixture" };
	const headers = sending("over-limit", "accept");
	await api(first + "/emails", 400, post({ ...payload, bcc: Array.from({ length: 50 }, (_, i) => `user${i}@example.net`) }, headers));
	await api(first + "/emails", 400, post({ ...payload, attachments: Array.from({ length: 33 }, (_, i) => file(`file${i}.txt`)) }, headers));
	assert.equal((await fixture.bucket.list({ prefix: "fixture/over-limit/" })).objects.length, 0);
});

test("imports an EML into the selected mailbox; threads by referenced IDs and applies bulk actions to the visible conversation", async () => {
	const rootRaw = mime({ to: two, id: "thread-root@example.net", subject: "Thread root" });
	const imported = await api(first + "/import", 201, { method: "POST", body: rootRaw, headers: { "Content-Type": "message/rfc822" } });
	const root = await api(first + "/emails/" + imported.id, 200);
	assert.equal(root.recipient, two);
	await receive(mime({ id: "thread-reply@example.net", subject: "Re: Thread root", references: "thread-root@example.net", attachment: false }), one);
	const thread = await api(first + "/threads/" + root.thread_id, 200);
	assert.equal(thread.length, 2);
	const selection = { ids: [root.id], folder: "inbox", threaded: true };
	for (const [action, field, expected] of [["read", "read", true], ["unread", "read", false], ["star", "starred", true]]) {
		assert.equal((await api(first + "/bulk", 200, post({ ...selection, action }))).affected, 2);
		const messages = await api(first + "/threads/" + root.thread_id, 200);
		assert.ok(messages.every((message) => message[field] === expected));
	}
	assert.equal((await api(first + "/emails?folder=~starred&threaded=1", 200)).totalCount, 1);
	await api(first + "/bulk", 200, post({ ...selection, folder: "~starred", action: "unstar" }));
	assert.equal((await api(first + "/emails?folder=~starred&threaded=1", 200)).totalCount, 0);
	await api(first + "/bulk", 200, post({ ...selection, action: "move", folderId: "archive" }));
	await api(first + "/bulk", 200, post({ ...selection, folder: "archive", action: "delete" }));
	assert.equal((await api(first + "/emails?folder=trash", 200)).totalCount, 2);
	await api(first + "/bulk", 200, post({ ...selection, folder: "trash", action: "delete" }));
	assert.equal((await api(first + "/emails?folder=trash", 200)).totalCount, 0);
	await api(first + "/import", 400, { method: "POST", body: "not an email" });
});

test("replies preserve threading headers, forwards keep their own thread, and both carry attachments", async () => {
	const original = await api(first + "/import", 201, { method: "POST", body: mime({ id: "anchor@example.net", subject: "Anchor" }) });
	const props = { from: one, to: "sender@example.net", text: "fixture", attachments: [file("attached.txt")] };
	const reply = await api(first + "/emails/" + original.id + "/reply", 202, post({ ...props, subject: "Re: Anchor" }, sending("reply", "accept")));
	const forward = await api(first + "/emails/" + original.id + "/forward", 202, post({ ...props, subject: "Fwd: Anchor" }, sending("forward", "accept")));
	const anchor = await api(first + "/emails/" + original.id, 200);
	const replies = await api(first + "/threads/" + anchor.thread_id, 200);
	assert.deepEqual(replies.map((message) => message.id), [original.id, reply.id]);
	for (const [label, id] of [["reply", reply.id], ["forward", forward.id]]) {
		const stored = await api(first + "/emails/" + id, 200);
		assert.equal(stored.attachments[0].filename, "attached.txt");
		const [failureCase] = (await fixture.bucket.list({ prefix: "fixture/" + label + "/" })).objects;
		const submitted = await (await fixture.bucket.get(failureCase.key)).json();
		assert.equal(submitted.attachments[0].filename, "attached.txt");
		assert.equal(submitted.headers?.["In-Reply-To"], label === "reply" ? "<anchor@example.net>" : undefined);
	}
});

test("deleting a mailbox clears its R2 objects and reopening does not expose the removed messages", async () => {
	const address = "disposable@example.com";
	const url = mailboxUrl(address);
	await api("/api/v1/mailboxes", 201, post({ email: address, name: "Disposable" }));
	const incoming = await api(url + "/import", 201, { method: "POST", body: mime() });
	await api(url, 204, { method: "DELETE" });
	await api(url + "/emails/" + incoming.id, 404);
	await eventually(async () => !(await fixture.bucket.head("messages/" + incoming.id + "/original.eml")));
	await api("/api/v1/mailboxes", 201, post({ email: address, name: "Recreated" }));
	assert.equal((await api(url + "/emails?folder=inbox", 200)).totalCount, 0);
});
