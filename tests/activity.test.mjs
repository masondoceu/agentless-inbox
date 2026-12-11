import assert from "node:assert/strict";
import { test } from "node:test";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

test("mail activity counts only Inbox unread and records SMTP arrivals without exposing previews by default", async (t) => {
	const fixture = await startWorker();
	t.after(() => fixture.close());
	const box = "one@example.com", other = "two@example.com", base = mailboxUrl(box);
	for (const email of [box, other]) {
		const response = await fixture.request("/api/v1/mailboxes", { method: "POST", json: { email, name: email } });
		assert.equal(response.status, 201);
	}
	assert.equal((await fetch(fixture.origin + "/api/v1/mail-activity")).status, 403);
	const snapshot = async () => {
		const response = await fixture.request("/api/v1/mail-activity");
		assert.equal(response.status, 200, await response.clone().text());
		assert.equal(response.headers.get("cache-control"), "private, no-store");
		const results = await response.json();
		assert.equal(results.find(({ mailboxId }) => mailboxId === other).unread, 0);
		return results.find(({ mailboxId }) => mailboxId === box);
	};
	const feed = async (after, through, preview = "no") => {
		const response = await fixture.request(base + "/arrivals?after=" + after + "&through=" + through + "&preview=" + preview);
		assert.equal(response.status, 200, await response.clone().text());
		return response.json();
	};
	const old = await snapshot();
	assert.deepEqual(old, { mailboxId: box, revision: 0, unread: 0, received: 0 });
	const raw = mime({ id: "smtp@example.net", subject: "Private subject", html: "<p>Private preview</p>", attachment: false });
	for (let i = 0; i < 2; i++) assert.equal((await fixture.request("/__receive", {
		method: "POST", headers: { "x-fixture-recipient": box }, body: raw,
	})).status, 204);
	const now = await snapshot();
	assert.equal(now.received, 1);
	assert.equal(now.unread, 1);
	assert.equal(now.revision, 1);
	const [arrival] = await feed(0, 1);
	assert.deepEqual(Object.keys(arrival), ["id"]);
	const [preview] = await feed(0, 1, "yes");
	assert.equal(preview.id, arrival.id);
	assert.equal(preview.subject, "Private subject");
	assert.equal(preview.snippet.trim(), "<p>Private preview</p>");
	assert.deepEqual(await feed(1, 2), []);
	assert.equal((await fixture.request(base + "/arrivals?after=5&through=3")).status, 400);
	assert.deepEqual(await (await fixture.request(mailboxUrl(other) + "/arrivals?after=0&through=10")).json(), []);
	const read = await fixture.request(base + "/emails/" + arrival.id, { method: "PUT", json: { read: true } });
	assert.ok(read.ok, await read.text());
	assert.equal((await snapshot()).unread, 0);
	assert.deepEqual(await feed(0, 1), []);
	const imported = await fixture.request(base + "/import", {
		method: "POST", body: mime({ id: "old@example.net", subject: "Imported", attachment: false }),
	});
	assert.ok(imported.ok, await imported.clone().text());
	const afterImport = await snapshot();
	assert.equal(afterImport.unread, 1);
	assert.equal(afterImport.received, 1);
	assert.ok(afterImport.revision > now.revision);
	const { id } = await imported.json();
	await fixture.request(base + "/emails/" + id + "/move", { method: "POST", json: { folderId: "archive" } });
	const archive = await snapshot();
	assert.equal(archive.unread, 0);
	assert.equal(archive.received, 1);
});
