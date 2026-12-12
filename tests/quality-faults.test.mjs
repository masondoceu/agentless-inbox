import assert from "node:assert/strict";
import { test } from "node:test";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

test("a failed registry removal leaves messages, drafts and original MIME intact", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const mailbox = "one@example.com", url = mailboxUrl(mailbox);
	const post = (json) => ({ method: "POST", json });
	await app.request("/api/v1/mailboxes", post({ name: "One", email: mailbox }));
	const raw = mime({ subject: "Keep this message" });
	assert.equal((await app.request("/__receive", { method: "POST", body: raw, headers: { "x-fixture-recipient": mailbox } })).status, 204);
	const [{ id }] = (await (await app.request(url + "/emails?folder=inbox")).json()).emails;
	const draft = await (await app.request(url + "/drafts", post({ subject: "Keep the draft", body: "Draft body" }))).json();
	await app.bucket.put("fixture/deny-mailbox-delete", "1");
	const failure = await app.request(url, { method: "DELETE" });
	assert.equal(failure.status, 500);
	assert.match(failure.headers.get("x-request-id"), /^[\da-f-]{36}$/);
	assert.equal((await failure.json()).error, "Mailbox request failed.");
	assert.equal((await app.request(url)).status, 200);
	assert.equal((await (await app.request(url + "/emails/" + id)).json()).subject, "Keep this message");
	assert.equal((await (await app.request(url + "/emails/" + draft.id)).json()).body, "Draft body");
	assert.deepEqual(Buffer.from(await (await app.request(url + "/emails/" + id + "/original.eml")).arrayBuffer()), raw);
	const saved = await app.request(url + "/drafts", post({ draft_id: draft.id, revision: draft.revision, body: "Draft after removal failed" }));
	assert.equal(saved.status, 201);
	assert.equal((await (await app.request(url + "/emails/" + draft.id)).json()).body, "Draft after removal failed");
	await app.bucket.delete("fixture/deny-mailbox-delete");
	assert.equal((await app.request(url, { method: "DELETE" })).status, 204);
	assert.equal((await app.request("/api/v1/mailboxes", post({ name: "One", email: mailbox }))).status, 201);
	assert.deepEqual((await (await app.request(url + "/emails?folder=inbox")).json()).emails, []);
	assert.equal((await app.request(url + "/emails/" + draft.id)).status, 404);
});

test("Access expiry, payload validation, draft conflicts and missing bodies are distinguishable", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const mailbox = "one@example.com", url = mailboxUrl(mailbox);
	const post = (json) => ({ method: "POST", json });
	await app.request("/api/v1/mailboxes", post({ name: "One", email: mailbox }));
	const expired = await app.request(url, { authHeaders: { "cf-access-jwt-assertion": app.token(undefined, -60) } });
	assert.equal(expired.status, 403);
	assert.equal((await expired.json()).code, "access_session_expired");
	assert.equal(expired.headers.get("cache-control"), "private, no-store");
	assert.equal((await app.request("/api/v1/unknown")).status, 404);
	assert.equal((await app.request(url + "/emails?page=1.5")).status, 400);
	assert.equal((await app.request(url + "/import", { method: "POST", body: Buffer.from("This is a file, not an email") })).status, 400);
	const settings = await (await app.request(url)).json();
	const saveSettings = (fromName) => app.request(url, { method: "PUT", json: {
		settings: { fromName }, revision: settings.settings_revision,
	} });
	assert.equal((await saveSettings("Other tab")).status, 200);
	assert.equal((await saveSettings("Stale tab")).status, 409);
	assert.equal((await (await app.request(url)).json()).settings.fromName, "Other tab");

	const draft = await (await app.request(url + "/drafts", post({ body: "Old draft" }))).json();
	const edit = await (await app.request(url + "/drafts", post({ draft_id: draft.id, revision: draft.revision, body: "Other tab's draft" }))).json();
	assert.equal(edit.revision, draft.revision + 1);
	const discard = await app.request(url + "/emails/" + draft.id + "?revision=" + draft.revision, { method: "DELETE" });
	assert.equal(discard.status, 409);
	assert.equal((await (await app.request(url + "/emails/" + draft.id)).json()).body, "Other tab's draft");
	assert.equal((await app.request(url + "/emails/" + draft.id, { method: "PUT", json: { starred: "yes" } })).status, 400);

	const html = "<p>" + "Long article ".repeat(90000) + "</p>";
	const arrival = await app.request("/__receive", { method: "POST", body: mime({ html, attachment: false }), headers: { "x-fixture-recipient": mailbox } });
	assert.equal(arrival.status, 204);
	const [{ id }] = (await (await app.request(url + "/emails?folder=inbox")).json()).emails;
	await app.bucket.put("fixture/deny-body-read", "1");
	const blocked = await app.request(url + "/emails/" + id);
	assert.equal(blocked.status, 500);
	assert.match(blocked.headers.get("x-request-id"), /^[\da-f-]{36}$/);
	await app.bucket.delete("fixture/deny-body-read");
	assert.equal((await (await app.request(url + "/emails/" + id)).json()).body.trim(), html);
});
