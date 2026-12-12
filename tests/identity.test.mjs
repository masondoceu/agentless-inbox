import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { imageFixtureBytes, mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const root = "/api/v1";
const admin = root + "/administration";
const shared = "shared@example.com", other = "other@example.com";
const alias = "support@example.com";
const path = mailboxUrl(shared);
const management = path.replace("/v1/", "/v1/administration/");
const api = async (app, url, status, options) => {
	const response = await app.request(url, options);
	assert.equal(response.status, status, url + " " + await response.clone().text());
	return response;
};
const json = (method, json, authHeaders, headers) => ({ method, json, authHeaders, headers });
const session = async (app, authHeaders) => (await api(app, root + "/session", 200, { authHeaders })).json();

function authFor(app, sub, email = sub + "@example.net") {
	return { "cf-access-jwt-assertion": app.token(undefined, undefined, { sub, email }) };
}

async function activate(app, sub) {
	const auth = authFor(app, sub);
	const user = await session(app, auth);
	assert.equal(user.status, "pending");
	await api(app, admin + "/users/" + user.id, 204, json("PUT", { status: "active", admin: false, revision: user.revision }));
	return { auth, user: await session(app, auth) };
}

async function grant(app, mailbox, target, role, { auth, administrative = true, status = 204 } = {}) {
	const box = mailboxUrl(mailbox);
	const url = (administrative ? box.replace("/v1/", "/v1/administration/") : box) + "/permissions";
	const { revision } = await (await api(app, url, 200, { authHeaders: auth })).json();
	return api(app, url, status, json("PUT", { userId: target.id, role, revision }, auth));
}

const arrive = (app, envelope, body, status = 204) => api(app, "/__receive", status, {
	method: "POST", body, headers: { "x-fixture-recipient": envelope },
});

test("a validated principal needs internal approval and bootstrap is bound to the configured subject", async (t) => {
	const app = await startWorker({ explicitOwners: true, bootstrapSubject: "fixture-admin" });
	t.after(() => app.close());
	const first = authFor(app, "first-visitor", "operator@example.net");
	const unknown = await session(app, first);
	assert.equal(unknown.status, "pending");
	assert.equal(unknown.admin, false);
	await api(app, root + "/mailboxes", 403, { authHeaders: first });
	await api(app, admin + "/users", 403, { authHeaders: first });
	await api(app, root + "/session", 403, { authHeaders: authFor(app, "") });
	await api(app, root + "/session", 403, { authHeaders: { "cf-access-jwt-assertion": app.token(undefined, undefined, { type: "org" }) } });
	await api(app, root + "/session", 403, { authHeaders: { "cf-access-jwt-assertion": app.token(undefined, undefined, { iss: "https://other.example.test" }) } });
	const owner = await session(app);
	assert.equal(owner.status, "active");
	assert.equal(owner.admin, true);
	assert.notEqual(owner.id, unknown.id);
	const changedMail = await session(app, authFor(app, "fixture-admin", "renamed@example.net"));
	assert.equal(changedMail.id, owner.id);
	assert.equal(changedMail.email, "renamed@example.net");
	await api(app, admin + "/users/" + owner.id, 409, json("PUT", { status: "disabled", admin: false, revision: owner.revision }));
	const audit = await (await api(app, admin + "/audit", 200)).json();
	assert.equal(audit.entries.filter(({ operation }) => operation === "instance.bootstrap").length, 1);
	assert.ok(audit.entries.some(({ result }) => result === "last-admin"));
});

test("mailbox authorization applies to shared state, direct reads, aggregate reads, grants and revocation", async (t) => {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const owner = await activate(app, "owner"), reader = await activate(app, "reader"), member = await activate(app, "member");
	const outsider = await activate(app, "outsider");
	const supervisor = await session(app);
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	await api(app, root + "/mailboxes", 201, json("POST", { email: other, name: "Other", ownerId: outsider.user.id }));
	const raw = Buffer.from(mime({ to: shared, subject: "Confidential shared", html: '<p>Shared body</p><img src="cid:logo@example.net">' })
		.toString().replace("--fixture-boundary--", [
			"--fixture-boundary", "Content-Type: image/png", "Content-ID: <logo@example.net>",
			'Content-Disposition: inline; filename="logo.png"', "Content-Transfer-Encoding: base64", "",
			imageFixtureBytes.toString("base64"), "--fixture-boundary--",
		].join("\r\n")));
	await arrive(app, shared, raw);
	await arrive(app, other, mime({ to: other, subject: "Other mailbox" }));
	await api(app, path, 404);
	assert.deepEqual(await (await api(app, root + "/mailboxes", 200)).json(), []);
	assert.equal((await (await api(app, admin + "/mailboxes", 200)).json()).length, 2);
	await grant(app, shared, owner.user, "owner");
	await grant(app, shared, reader.user, "reader", { auth: owner.auth, administrative: false });
	await grant(app, shared, member.user, "member", { auth: owner.auth, administrative: false });
	await api(app, path + "/permissions", 404, { authHeaders: member.auth });
	await api(app, path + "/postmaster", 404);
	await api(app, path + "/postmaster", 200, {authHeaders:owner.auth});
	for (const participant of [member, reader]) {
		await api(app, path + "/folders", 200, {authHeaders:participant.auth});
		await api(app, path + "/folders", 403, json("POST",{name:"Denied"},participant.auth));
		await api(app, path + "/postmaster", 403, {authHeaders:participant.auth});
		await api(app, path + "/postmaster/runs", 403, {authHeaders:participant.auth});
		await api(app, path + "/postmaster", 403, json("PUT",{},participant.auth));
		await api(app, path + "/postmaster/run", 403, json("POST",{},participant.auth));
	}
	await api(app, path + "/permissions", 403, json("PUT", { userId: member.user.id, role: "owner", revision: 0 }, member.auth));
	await api(app, admin + "/audit", 403, { authHeaders: member.auth });
	await api(app, admin + "/users/" + member.user.id, 403,
		json("PUT", { status: "active", admin: true, revision: member.user.revision }, member.auth));
	const read = { authHeaders: reader.auth };
	const listing = await (await api(app, path + "/emails?folder=inbox", 200, read)).json();
	const message = path + "/emails/" + listing.emails[0].id;
	const stored = await (await api(app, message, 200, read)).json();
	assert.equal(stored.envelope_to, shared);
	assert.equal(Buffer.from(await (await api(app, message + "/original.eml", 200, read)).arrayBuffer()).compare(raw), 0);
	const attachment = message + "/attachments/" + stored.attachments.find(({ filename }) => filename === "example.txt").id;
	assert.equal(await (await api(app, attachment, 200, read)).text(), "fixture bytes");
	const cid = stored.attachments.find(({ content_id }) => content_id === "<logo@example.net>");
	assert.ok(cid);
	const cidPath = message + "/attachments/" + cid.id;
	const cidImage = await api(app, cidPath, 200, read);
	assert.equal(cidImage.headers.get("content-type"), "image/png");
	assert.deepEqual(Buffer.from(await cidImage.arrayBuffer()), imageFixtureBytes);
	await api(app, message, 404, { authHeaders: outsider.auth });
	await api(app, message + "/original.eml", 404, { authHeaders: outsider.auth });
	await api(app, attachment, 404, { authHeaders: outsider.auth });
	await api(app, cidPath, 404, { authHeaders: outsider.auth });
	await api(app, mailboxUrl(other) + message.slice(path.length), 404, { authHeaders: outsider.auth });
	await api(app, mailboxUrl(other) + attachment.slice(path.length), 404, { authHeaders: outsider.auth });
	await api(app, message, 403, json("PUT", { read: true }, reader.auth));
	await api(app, message, 403, { method: "DELETE", authHeaders: reader.auth });
	await api(app, path + "/drafts", 403, json("POST", { body: "Draft" }, reader.auth));
	await api(app, path + "/emails", 403, json("POST", { from: shared, to: "recipient@example.net", subject: "Test", text: "Test" }, reader.auth));
	await api(app, message + "/reply", 403, json("POST", {}, reader.auth));
	await api(app, path, 403, json("PUT", { settings: {} }, member.auth));
	await api(app, path, 403, { method: "DELETE", authHeaders: member.auth });
	await api(app, message, 200, json("PUT", { read: true, starred: true }, member.auth));
	assert.equal((await (await api(app, message, 200, read)).json()).starred, true);
	assert.deepEqual((await (await api(app, root + "/mailboxes", 200, read)).json()).map(({ id }) => id), [shared]);
	const activity = await (await api(app, root + "/mail-activity", 200, read)).json();
	assert.deepEqual(activity.map(({ mailboxId }) => mailboxId), [shared]);
	const inbox = await (await api(app, root + "/inboxes", 200, read)).json();
	const search = await (await api(app, root + "/inboxes?view=search&query=Confidential", 200, read)).json();
	const hidden = await (await api(app, root + "/inboxes?view=search&query=Other", 200, read)).json();
	assert.deepEqual(inbox.emails.map(({ mailboxId }) => mailboxId), [shared]);
	assert.deepEqual(search.emails.map(({ mailboxId }) => mailboxId), [shared]);
	assert.deepEqual(hidden.emails, []);
	const bulk = await (await api(app, root + "/inboxes/bulk", 200, json("POST",
		{ items: [{ mailboxId: shared, id: stored.id }], action: "archive", view: "inbox" }, reader.auth))).json();
	assert.ok(bulk.results[0].error);

	const url = management + "/permissions";
	const current = await (await api(app, url, 200)).json();
	const competing = (role) => app.request(url, json("PUT", { userId: member.user.id, role, revision: current.revision }));
	assert.deepEqual((await Promise.all([competing("reader"), competing("member")])).map(({ status }) => status).sort(), [204, 409]);
	const readerSession = await session(app, reader.auth);
	await grant(app, shared, reader.user, null);
	await api(app, message, 409, { ...read, headers: { "X-Agentless-Session": readerSession.id + "." + readerSession.revision } });
	await api(app, attachment, 404, read);
	assert.deepEqual(await (await api(app, root + "/mail-activity", 200, read)).json(), []);
	assert.deepEqual(await (await api(app, root + "/mailboxes", 200)).json(), []);
	await grant(app, shared, supervisor, "reader");
	await api(app, message, 200);
	const entries = (await (await api(app, admin + "/audit", 200)).json()).entries;
	assert.ok(entries.some(e => e.actor === supervisor.id && e.operation === "mailbox.grant" &&
		e.resource === shared + "/" + supervisor.id && e.result === "reader"));
});

test("aliases route envelope recipients and authorized identity is bound to draft, provider request and Sent", async (t) => {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const owner = await activate(app, "owner");
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared", ownerId: owner.user.id }));
	await api(app, root + "/mailboxes", 201, json("POST", { email: other, name: "Other" }));
	const aliases = management + "/aliases";
	await api(app, aliases, 400, json("PUT", { address: "outside@example.net", active: true }));
	await api(app, aliases, 409, json("PUT", { address: other, active: true }));
	await api(app, aliases, 403, json("PUT", { address: alias, active: true }, owner.auth));
	await api(app, aliases, 204, json("PUT", { address: " Support@Example.com ", active: true }));
	await api(app, root + "/mailboxes", 409, json("POST", { email: alias, name: "Conflicting" }));
	const blind = Buffer.from(mime({ to: "public@example.net", id: "blind@example.net", subject: "Via alias" }).toString()
		.replace(/^To:[^\r\n]*\r\n/m, ""));
	await arrive(app, alias, blind);
	const state = { authHeaders: owner.auth };
	const listing = await (await api(app, path + "/emails?folder=inbox", 200, state)).json();
	const message = path + "/emails/" + listing.emails[0].id;
	assert.equal((await (await api(app, message, 200, state)).json()).envelope_to, alias);
	assert.deepEqual(Buffer.from(await (await api(app, message + "/original.eml", 200, state)).arrayBuffer()), blind);
	const target = path + "/identities/" + randomUUID();
	const identityId = target.split("/").at(-1);
	const identity = { email: alias, name: "Support", replyTo: "desk@example.net", signature: { enabled: true, text: "Support team" }, active: true, default: true };
	const email = { to: "recipient@example.net", from: alias, subject: "Reply", text: "Reply text", identity_id: identityId };
	const provider = { "x-fixture-send": "record", "x-fixture-attempt": "identity" };
	await api(app, message + "/reply", 400, json("POST", email, owner.auth, provider));
	await api(app, target, 400, json("PUT", { ...identity, email: other }, owner.auth));
	await api(app, target, 204, json("PUT", identity, owner.auth));
	await api(app, message + "/reply", 400, json("POST", { ...email, from: other }, owner.auth, provider));
	const create = await (await api(app, path + "/drafts", 201, json("POST", { body: "Reply text", identity_id: identityId }, owner.auth))).json();
	await api(app, message + "/reply", 409, json("POST",
		{ ...email, from: shared, identity_id: "primary", draft_id: create.id, draft_revision: create.revision }, owner.auth, provider));
	const result = await (await api(app, message + "/reply", 202,
		json("POST", { ...email, draft_id: create.id, draft_revision: create.revision }, owner.auth, provider))).json();
	const objects = (await app.bucket.list({ prefix: "fixture/identity/" })).objects;
	assert.equal(objects.length, 1);
	const captured = await (await app.bucket.get(objects[0].key)).json();
	assert.deepEqual(captured.from, { email: alias, name: "Support" });
	assert.equal(captured.replyTo, identity.replyTo);
	const sent = await (await api(app, path + "/emails/" + result.id, 200, state)).json();
	assert.equal(sent.identity_id, identityId);
	assert.match(sent.raw_headers, /Reply-To/);
	await api(app, target, 204, json("PUT", { ...identity, active: false, default: false }, owner.auth));
	await api(app, message + "/reply", 400, json("POST", email, owner.auth, provider));
	await api(app, aliases, 204, json("PUT", { address: alias, active: false, previous: alias }));
	await arrive(app, alias, blind, 422);
	await api(app, aliases, 204, json("PUT", { address: "updated@example.com", active: true, previous: alias }));
	await arrive(app, "updated@example.com", mime({ id: "updated@example.net" }));
	await api(app, aliases + "/updated%40example.com", 204, { method: "DELETE" });
	await arrive(app, "updated@example.com", blind, 422);
	const audit = await (await api(app, admin + "/audit", 200)).json();
	assert.ok(audit.entries.some(({ operation }) => operation === "identity.save"));
	assert.ok(audit.entries.some(({ operation }) => operation === "alias.remove"));
	assert.ok(audit.entries.every(({ request_id }) => /^[\da-f-]{36}$/.test(request_id)));
});

test("legacy alias import retries after a storage failure without assigning historical correspondence", async (t) => {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const mailbox = "one@example.com";
	await app.bucket.put("mailboxes/" + mailbox + ".json", JSON.stringify({ fromName: "Legacy" }));
	await app.bucket.put("fixture/deny-legacy-alias-head", "test");
	const raw = mime({ id: "migration@example.net", subject: "During migration" });
	await arrive(app, "alias@example.com", raw, 500);
	await app.bucket.delete("fixture/deny-legacy-alias-head");
	await arrive(app, "alias@example.com", raw);
	await arrive(app, "alias@example.com", raw);
	await api(app, mailboxUrl(mailbox) + "/emails", 404);
	const operator = await session(app);
	await grant(app, mailbox, operator, "owner");
	const result = await (await api(app, mailboxUrl(mailbox) + "/emails?folder=inbox", 200)).json();
	assert.equal(result.totalCount, 1);
	assert.equal((await (await api(app, mailboxUrl(mailbox) + "/emails/" + result.emails[0].id, 200)).json()).envelope_to, "alias@example.com");
});

test("recreated mailboxes reject completion from an earlier sending reservation", async (t) => {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const owner = await session(app);
	const create = { email: shared, name: "Shared", ownerId: owner.id };
	await api(app, root + "/mailboxes", 201, json("POST", create));
	const storage = app.mailbox(shared);
	const first = await storage.reserveSend("fixture-key", null);
	assert.equal(first.status, "ready");
	await storage.stopSend("fixture-key", first.token);
	await api(app, management, 204, { method: "DELETE" });
	await api(app, root + "/mailboxes", 201, json("POST", create));
	const current = await storage.reserveSend("fixture-key", null);
	assert.equal(current.status, "ready");
	assert.notEqual(first.token, current.token);
	const message = { id: randomUUID(), sender: shared, recipient: "recipient@example.net", subject: "Current",
		body: "Current", date: new Date().toISOString() };
	await assert.rejects(storage.completeSend("fixture-key", first.token, null, undefined, message, []), /reservation/);
	await storage.rejectSend("fixture-key", first.token, []);
	await storage.completeSend("fixture-key", current.token, null, undefined, message, []);
	const sent = await (await api(app, path + "/emails?folder=sent", 200)).json();
	assert.deepEqual(sent.emails.map(({ id }) => id), [message.id]);
});

test("revocation during an R2 read discards the response, and cursors belong to the original session", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const reader = await activate(app, "reader");
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	await grant(app, shared, reader.user, "reader");
	const { start } = await (await api(app, root + "/inboxes", 200)).json();
	const options = { authHeaders: reader.auth };
	await api(app, root + "/inboxes?cursor=" + start, 400, options);
	const delayed = app.request(path, { ...options, headers: { "x-fixture-delay-read": "yes" } });
	for (let n = 0; n < 100 && !await app.bucket.head("fixture/reading"); n++) await new Promise(resolve => setTimeout(resolve, 10));
	assert.ok(await app.bucket.head("fixture/reading"));
	await grant(app, shared, reader.user, null);
	await app.bucket.put("fixture/continue", "yes");
	const response = await delayed;
	assert.equal(response.status, 409);
	assert.equal((await response.json()).code, "session_changed");
	await api(app, path + "/contacts", 404, options);
	await api(app, path + "/recipients?q=a", 404, options);
	await api(app, path + "/threads/123", 404, options);
	await api(app, path + "/arrivals?after=0&through=10", 404, options);
	await api(app, path + "/identities", 404, options);
});

test("primary settings validate the revision and audit the owner without copying the signature", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	const { settings_revision: revision } = await (await api(app, path, 200)).json();
	const settings = { fromName: "Desk", signature: { enabled: true, text: "Private signature" } };
	await api(app, path, 400, json("PUT", { settings }));
	await api(app, path, 400, json("PUT", { settings: { signature: { enabled: true, html: 42 } }, revision }));
	const saved = await api(app, path, 200, json("PUT", { settings, revision }));
	await api(app, path, 409, json("PUT", { settings, revision }));
	const { entries } = await (await api(app, admin + "/audit", 200)).json();
	assert.ok(entries.some(e => e.resource === shared && e.operation === "mailbox.settings" && e.result === "ok"
		&& e.request_id === saved.headers.get("x-request-id")));
	assert.doesNotMatch(JSON.stringify(entries), /Private signature/);
});

test("a shared draft needs the current revision for updates and sending", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const member = await activate(app, "writer");
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	await grant(app, shared, member.user, "member");
	const draft = await (await api(app, path + "/drafts", 201, json("POST", { body: "Original" }))).json();
	await api(app, path + "/drafts", 409, json("POST", { draft_id: draft.id, body: "Stale" }, member.auth));
	await api(app, path + "/emails", 409, json("POST", { draft_id: draft.id, from: shared,
		to: "recipient@example.net", subject: "Old", text: "Old" }, member.auth, { "x-fixture-send": "record" }));
	await api(app, path + "/emails/" + draft.id, 409, { method: "DELETE", authHeaders: member.auth });
	assert.equal((await (await api(app, path + "/emails/" + draft.id, 200)).json()).body, "Original");
	assert.equal((await app.bucket.list({ prefix: "fixture/unnamed/" })).objects.length, 0);
});

test("a provider receipt cannot be replayed for another actor or identity", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const member = await activate(app, "writer");
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	await grant(app, shared, member.user, "member");
	const provider = { "x-fixture-send": "record", "x-fixture-attempt": "receipt" };
	const email = { request_id: randomUUID(), from: shared, to: "recipient@example.net", subject: "Original", text: "Text" };
	const post = (data, actor, status) => api(app, path + "/emails", status, json("POST", data, actor, provider));
	const result = await (await post(email, undefined, 202)).json();
	assert.deepEqual(await (await post(email, undefined, 202)).json(), result);
	await post(email, member.auth, 409);
	const id = randomUUID();
	await api(app, management + "/aliases", 204, json("PUT", { address: alias, active: true }));
	await api(app, path + "/identities/" + id, 204, json("PUT", { email: alias, name: "Desk", replyTo: "", signature: { enabled: false }, active: true, default: false }));
	await post({ ...email, identity_id: id, from: alias }, undefined, 409);
	assert.equal((await app.bucket.list({ prefix: "fixture/receipt/" })).objects.length, 1);
});

test("reallocating an alias does not restore a former sending authorization", async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	await api(app, root + "/mailboxes", 201, json("POST", { email: shared, name: "Shared" }));
	const url = management + "/aliases";
	const id = randomUUID();
	const identity = { email: alias, name: "Desk", replyTo: "", signature: { enabled: false }, active: true, default: true };
	await api(app, url, 204, json("PUT", { address: alias, active: true }));
	await api(app, path + "/identities/" + id, 204, json("PUT", identity));
	await api(app, url + "/" + encodeURIComponent(alias), 204, { method: "DELETE" });
	await api(app, url, 204, json("PUT", { address: alias, active: true }));
	const list = await (await api(app, path + "/identities", 200)).json();
	assert.equal(list.find((i) => i.id === id)?.active, false);
	assert.equal(list.find((i) => i.default)?.id, "primary");
	await api(app, path + "/emails", 400, json("POST", { from: alias, identity_id: id,
		to: "recipient@example.net", subject: "Old", text: "Old" }, undefined, { "x-fixture-send": "record" }));
	const audit = await (await api(app, admin + "/audit", 200)).json();
	assert.ok(audit.entries.some((e) => e.operation === "identity.disable" && e.resource === shared + "/" + id));
});

test("concurrent administrator changes retain one active administrator and revocation survives bootstrap", async (t) => {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const owner = await session(app);
	const second = await activate(app, "second");
	const update = (user, adminRole, auth) => app.request(admin + "/users/" + user.id,
		json("PUT", { admin: adminRole, status: "active", revision: user.revision }, auth));
	assert.equal((await update(second.user, true)).status, 204);
	const next = await session(app, second.auth);
	const responses = await Promise.all([update(owner, false), update(next, false, second.auth)]);
	assert.deepEqual(responses.map(r => r.status).sort(), [204, 409]);
	const roles = [await session(app), await session(app, second.auth)];
	assert.equal(roles.filter(s => s.admin).length, 1);
	assert.equal(roles[0].admin, responses[0].status !== 204);
	const revoked = roles[0].admin ? second.auth : app.auth;
	await api(app, admin + "/mailboxes", 403, { authHeaders: revoked });
	await api(app, admin + "/users", 403, { authHeaders: revoked });
	await api(app, admin + "/audit", 403, { authHeaders: revoked });
});

test("the source offer never renders a URL containing operator credentials", async (t) => {
	const app = await startWorker({ sourceUrl: "https://example.test/archive?token=fixture-only-value" });
	t.after(() => app.close());
	const page = await app.request("/settings?section=about");
	assert.equal(page.status, 200);
	assert.doesNotMatch(await page.text(), /fixture-only-value/);
});
