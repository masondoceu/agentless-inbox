import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mailboxUrl, startWorker, mime } from "./worker-fixture.mjs";

const box = "one@example.com",
	path = mailboxUrl(box);
const eq = (field, value) => ({ field, value, op: "eq" });
const rule = (actions, conditions = [eq("domain", "example.net")]) => ({
	id: crypto.randomUUID(),
	name: "Mail",
	enabled: true,
	stop: false,
	any: false,
	revision: 0,
	created: 0,
	updated: 0,
	conditions,
	actions,
});
const config = (...rules) => ({ revision: 0, rules, blocked: [], safe: [], vacation: null });
const forward = { type: "forward", identity: "primary", to: "copy@example.net" };
const vacation = {
	enabled: true,
	identity: "primary",
	subject: "Away",
	body: "On leave",
	days: 7,
	start: null,
	end: null,
};
async function setup(t, automation = false) {
	const app = await startWorker({ automation });
	t.after(() => app.close());
	assert.equal(
		(await app.request("/api/v1/mailboxes", { method: "POST", json: { email: box, name: "One" } })).status,
		201,
	);
	async function call(url, method = "GET", json, status = 200) {
		const res = await app.request(path + url, { method, json });
		assert.equal(res.status, status, await res.clone().text());
		return status === 204 ? null : res.json();
	}
	async function receive(body, to = box, mode = "ok", from = "sender@example.net") {
		const res = await app.request("/__receive", {
			method: "POST",
			body,
			headers: {
				"x-fixture-recipient": to,
				"x-fixture-send": mode,
				"x-fixture-attempt": "post",
				"x-fixture-from": from,
			},
		});
		assert.equal(res.status, 204, await res.text());
	}
	return {
		app,
		call,
		receive,
		save: (c, status) => call("/postmaster", "PUT", c, status),
		list: async (folder) => (await call("/emails?folder=" + folder)).emails,
		calls: async () =>
			Promise.all(
				(await app.bucket.list({ prefix: "fixture/post/" })).objects.map(async (o) =>
					(await app.bucket.get(o.key)).json(),
				),
			),
	};
}

test("uncertain copies remain reserved after deletion, restart and identical redelivery", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "postmaster-"));
	const open = () => startWorker({ automation: true, legacyDirectory: directory });
	let app = await open();
	t.after(async () => {
		await app.close();
		if (dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
	});
	const deliver = () => app.request("/__receive", {
		method: "POST", body: mime(),
		headers: { "x-fixture-from": "sender@example.net", "x-fixture-recipient": box,
			"x-fixture-send": "unknown", "x-fixture-attempt": "reserved" },
	});
	assert.equal((await app.request("/api/v1/mailboxes", { method: "POST", json: { name: "One", email: box } })).status, 201);
	const rules = config(rule([forward]));
	assert.equal((await app.request(path + "/postmaster", { method: "PUT", json: rules })).status, 200);
	assert.equal((await deliver()).status, 204);
	const [message] = (await (await app.request(path + "/emails?folder=inbox")).json()).emails;
	for (const folder of ["inbox", "trash"]) {
		const result = await app.request(path + "/bulk", { method: "POST", json: {
			folder, ids: [message.id], threaded: false, action: "delete",
		} });
		assert.equal(result.status, 200);
	}
	await app.close();
	app = await open();
	assert.equal((await deliver()).status, 204);
	assert.equal((await app.bucket.list({prefix: "fixture/reserved/"})).objects.length, 1);
	const runs = await (await app.request(path + "/postmaster/runs")).json();
	assert.equal(runs[0].result, "skipped: duplicate");
	assert.equal(runs[1].result, "uncertain");
	const older = await (await app.request(path + "/postmaster/runs?before=" + runs[0].id)).json();
	assert.deepEqual(older, runs.slice(1));
});

test("folders retain IDs, linked rules and original MIME across alias delivery, renames and moves", async (t) => {
	const { app, call, receive, save, list } = await setup(t);
	const { id } = await call("/folders", "POST", { name: "Viagens" }, 201);
	await call("/folders", "POST", { name: "viagens" }, 409);
	await call("/folders/spam", "PUT", { name: "Gone" }, 409);
	const first = rule(
		[{ type: "move", folder: id }, { type: "star" }],
		[
			eq("envelopeTo", "alias@example.com"),
			eq("envelopeFrom", "bounce@example.org"),
			eq("filename", "example.txt"),
			eq("mime", "text/plain"),
			{ field: "size", op: "gt", value: "5" },
			{ field: "attachments", op: "exists" },
			{ field: "header", header: "X-Fixture-Folded", op: "contains", value: "second" },
			eq("body", "Example body"),
		],
	);
	first.stop = true;
	const c = await save(config(first, rule([{ type: "trash" }])));
	assert.equal(c.rules[0].revision, 1);
	await call("/folders/" + id, "PUT", { name: "Viajar" });
	await call("/folders/" + id, "DELETE", undefined, 409);
	const bytes = mime({ to: "blind@example.org" });
	await receive(bytes, "alias@example.com", "ok", "bounce@example.org");
	const [m] = await list(id);
	assert.ok(m?.starred);
	assert.equal((await call("/folders")).find((f) => f.id === id).unreadCount, 1);
	assert.equal((await list("inbox")).length, 0);
	const original = await app.request(path + "/emails/" + m.id + "/original.eml");
	assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
	await save({ ...config(), revision: c.revision });
	await call("/folders/" + id, "DELETE", undefined, 409);
	await call("/bulk", "POST", { ids: [m.id], folder: id, threaded: true, action: "move", folderId: "spam" });
	assert.equal((await list("spam"))[0].id, m.id);
	await call("/folders/" + id, "DELETE", undefined, 204);
});

test("manual preview and keyset batches never dispatch, disabled rules and conflicts", async (t) => {
	const { call, receive, save, list, calls } = await setup(t, true);
	for (let i = 0; i < 12; i++) await receive(mime({ id: i + "@example.net", attachment: false }));
	const r = rule([forward, { type: "archive" }], [eq("subject", "missing"), eq("domain", "EXAMPLE.net")]);
	r.any = true;
	const stale = config({ ...rule([{ type: "trash" }]), enabled: false }, r);
	const results = await Promise.all(
		[stale, stale].map(async (c) => call("/postmaster", "PUT", c).catch((err) => err)),
	);
	assert.equal(results.filter((x) => x.revision === 1).length, 1);
	await save(stale, 409);
	const run = (preview, after = 0) =>
		call("/postmaster/run", "POST", { folder: "inbox", preview, after, revision: 1 });
	const preview = await run(true);
	assert.equal(preview.rows.length, 10);
	assert.equal((await list("inbox")).length, 12);
	assert.equal((await call("/postmaster/runs")).length, 1);
	const batch = await run(false);
	assert.equal((await run(false, batch.next)).rows.length, 2);
	assert.equal((await list("archive")).length, 12);
	assert.equal((await calls()).length, 0);
});

test("external effects require policy and valid operators, folders and active identities", async (t) => {
	const { save } = await setup(t);
	await save(config(rule([forward])), 400);
	await save(config(rule([{ type: "move", folder: "foreign" }])), 409);
	await save(config(rule([{ type: "read" }], [{ field: "size", op: "contains", value: "abc" }])), 400);
	await save(config(rule([{ type: "delete" }])), 400);
});

test("delivery reserves copies before submission, distinguishes uncertain and rejected, suppresses loops", async (t) => {
	const { receive, save, calls, call, list } = await setup(t, true);
	await save(config(rule([forward, forward])));
	const bytes = mime();
	await Promise.all([receive(bytes, box, "unknown"), receive(bytes, box, "unknown")]);
	await receive(mime({ id: "second@example.net" }), box, "reject");
	await receive("Auto-Submitted: auto-generated\r\n" + mime({ id: "loop@example.net" }));
	const sent = await calls();
	assert.equal(sent.length, 2);
	assert.equal(sent[0].from.email, box);
	assert.equal(sent[0].headers["Auto-Submitted"], "auto-generated");
	assert.equal(sent[0].attachments[0].filename, "example.txt");
	const runs = await call("/postmaster/runs");
	assert.ok(runs.some((x) => x.result === "uncertain"));
	assert.ok(runs.some((x) => x.result === "rejected"));
	assert.equal((await list("inbox")).length, 3);
});

test("vacation window, same sender throttle, direct recipients, blocked and safe list precedence", async (t) => {
	const { receive, save, calls, call, list } = await setup(t, true);
	let c = await save({ ...config(), vacation: { ...vacation, start: Date.now() + 86400000 } });
	await receive(mime());
	c = await save({ ...c, vacation: { ...vacation, end: Date.now() - 86400000 } });
	await receive(mime({ id: "past" }));
	c = await save({ ...c, vacation, blocked: ["example.net"] });
	await receive(mime({ id: "filtered" }));
	assert.equal((await list("spam")).length, 1);
	c = await save({ ...c, safe: ["sender@example.net"] });
	for (const h of [
		"Auto-Submitted: auto-replied",
		"List-Id: list",
		"Content-Type: multipart/report",
		"X-Agentless-Loop: 1",
	])
		await receive(h + "\r\n" + mime({ id: h.slice(0, 6) }));
	await receive(mime({ to: "blind@example.org", id: "blind" }));
	await receive(mime({ id: "empty" }), box, "ok", "");
	assert.equal((await calls()).length, 0);
	await receive(mime({ id: "yes" }));
	await receive(mime({ id: "again" }));
	const sent = await calls();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].text, "On leave");
	assert.ok((await call("/postmaster/runs")).some((r) => r.result === "skipped: interval"));
});

test("rule failures preserve the message and exclude external calls", async (t) => {
	const { app, call, receive, list, calls } = await setup(t, true);
	await app.mailbox(box).damageRules();
	const raw = mime();
	await receive(raw);
	const [mail] = await list("inbox");
	assert.deepEqual(
		Buffer.from(await (await app.request(path + "/emails/" + mail.id + "/original.eml")).arrayBuffer()),
		raw,
	);
	assert.equal((await call("/postmaster/runs"))[0].result, "failed");
	assert.equal((await calls()).length, 0);
});

test("alias withdrawal stops automatic replies from a configured sending identity", async (t) => {
	const { app, call, save, receive, calls } = await setup(t, true);
	const identity = crypto.randomUUID();
	const address = "alias@example.com";
	await call("/aliases");
	await call(
		"/identities/" + identity,
		"PUT",
		{ email: address, name: "Support", active: true, replyTo: "", default: false, signature: { enabled: false } },
		204,
	);
	const { enabled, start, end, ...reply } = vacation;
	await save(config(rule([{ type: "reply", ...reply, identity }])));
	const aliasPath = path.replace("/v1/", "/v1/administration/") + "/aliases";
	const res = await app.request(aliasPath, { method: "PUT", json: { address, active: false, previous: address } });
	assert.equal(res.status, 204, await res.text());
	await receive(mime());
	assert.equal((await calls()).length, 0);
	assert.ok((await call("/postmaster/runs")).some((x) => x.result === "skipped: identity"));
});

test("manual selection, multiple rule order, isolated destinations and no revived notifications", async (t) => {
	const { app, call, save, receive, list } = await setup(t);
	const { id } = await call("/folders", "POST", { name: "Projects" }, 201);
	const two = "two@example.com";
	assert.equal(
		(await app.request("/api/v1/mailboxes", { method: "POST", json: { name: "Two", email: two } })).status,
		201,
	);
	const foreign = await app.request(mailboxUrl(two) + "/postmaster", {
		method: "PUT",
		json: config(rule([{ type: "move", folder: id }])),
	});
	assert.equal(foreign.status, 409);
	await save(
		config(rule([{ type: "trash" }, { type: "read" }]), rule([{ type: "move", folder: id }, { type: "unread" }])),
	);
	await receive(mime());
	const [mail] = await list(id);
	assert.ok(!mail.read);
	await call("/bulk", "POST", { ids: [mail.id], threaded: false, action: "move", folderId: "inbox" });
	assert.deepEqual(await call("/arrivals?after=0&through=1"), []);
	await call("/postmaster/run", "POST", { ids: [mail.id], revision: 1, preview: false });
	assert.equal((await list(id))[0].id, mail.id);
});
