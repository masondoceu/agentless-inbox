import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { file, mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const box = "one@example.com",
	path = mailboxUrl(box);
const future = () => Date.now() + 3600000;
async function setup(t, dir) {
	const app = await startWorker({ legacyDirectory: dir });
	t.after(() => app.close());
	async function call(url, status = 200, json, authHeaders) {
		const response = await app.request(url, { method: json ? "POST" : "GET", json, authHeaders });
		const content = await response.text();
		assert.equal(response.status, status, url + " " + content.slice(0, 180));
		return content && JSON.parse(content);
	}
	if (!dir || !(await app.bucket.head("mailboxes/" + box + ".json")))
		await call("/api/v1/mailboxes", 201, { email: box, name: "One" });
	const stub = app.mailbox(box);
	const calls = async () => (await app.bucket.list({ prefix: "calls/" })).objects;
	async function schedule(options = {}, auth) {
		const id = randomUUID();
		await call(
			path + "/drafts",
			201,
			{
				draft_id: id,
				revision: 0,
				body: "queued",
				subject: "Example",
				to: "a@example.net",
				bcc: options.bcc,
				identity_id: options.identity_id,
				attachments: [file("saved.txt")],
			},
			auth,
		);
		const email = {
			to: "a@example.net",
			from: box,
			subject: "Example",
			text: "queued",
			draft_id: id,
			draft_revision: 1,
			request_id: id,
			send_at: future(),
			...options,
		};
		const queued = await call(path + "/emails", 202, email, auth);
		assert.equal(queued.status, "queued");
		return email;
	}
	return { app, stub, calls, call, schedule };
}
test("queued snapshot survives restart, blocks edits and sends once with attachment and receipt", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "outbox-"));
	const first = await setup({ after() {} }, dir);
	let email;
	try {
		email = await first.schedule({ bcc: "blind@example.net" });
		await first.call(path + "/emails", 202, email);
		await first.call(path + "/drafts", 409, { draft_id: email.draft_id, revision: 1, body: "changed" });
		assert.equal((await first.call(path + "/emails?folder=sent")).totalCount, 0);
	} finally {
		await first.app.close();
	}
	const { app, stub, calls, call } = await setup({ after() {} }, dir);
	try {
		assert.equal((await call(path + "/outbox")).length, 1);
		await stub.tick();
		await stub.tick();
		const sent = await calls();
		assert.equal(sent.length, 1);
		const body = JSON.parse(await (await app.bucket.get(sent[0].key)).text());
		assert.equal(body.attachments[0].filename, "saved.txt");
		assert.deepEqual(body.bcc, ["blind@example.net"]);
		assert.equal((await stub.jobs())[0].receipt, "accepted@example.net");
		assert.equal((await call(path + "/emails?folder=sent")).totalCount, 1);
		await call(path + "/outbox", 409, { id: email.request_id, version: 1, action: "cancel" });
	} finally {
		await app.close();
		await rm(dir, { recursive: true, force: true });
	}
});
test("undo and schedule changes use one revision and invalidate stale commands", async (t) => {
	const { stub, calls, call, schedule } = await setup(t);
	const email = await schedule({ send_at: undefined, undo_seconds: 30 });
	const input = { id: email.request_id, version: 1 };
	await call(path + "/outbox", 200, { ...input, action: "reschedule", at: future() });
	await call(path + "/outbox", 409, { ...input, action: "now" });
	await call(path + "/outbox", 200, { ...input, action: "cancel", version: 2 });
	await call(path + "/emails", 409, email);
	await stub.tick();
	assert.equal((await calls()).length, 0);
	assert.equal((await call(path + "/emails/" + email.draft_id)).draft_revision, 2);
});
test("known throttle backs off, rejection stops, uncertain never repeats", async (t) => {
	const { app, stub, calls, schedule } = await setup(t);
	await schedule();
	await app.bucket.put("fixture/alarm-mode", "rate");
	await stub.tick();
	const first = (await stub.jobs())[0];
	assert.ok(first.due > Date.now() + 40000);
	await app.bucket.put("fixture/alarm-mode", "lost");
	await stub.tick();
	await stub.tick();
	assert.equal((await stub.jobs())[0].state, "uncertain");
	assert.equal((await calls()).length, 2);
	await schedule();
	await app.bucket.put("fixture/alarm-mode", "reject");
	await stub.tick();
	await stub.tick();
	assert.equal((await stub.jobs())[1].state, "failed");
	assert.equal((await calls()).length, 3);
});
test("future reservations do not consume the hourly allowance and are checked at runtime", async (t) => {
	const { stub, calls, schedule } = await setup(t);
	await stub.seedUsage(20);
	await schedule();
	await stub.tick();
	assert.equal((await calls()).length, 0);
	assert.equal((await stub.jobs())[0].state, "failed");
});
test("Snooze preserves unread state and never revives moved messages", async (t) => {
	const { app, stub, call } = await setup(t);
	for (let i = 0; i < 3; i++)
		assert.equal(
			(
				await app.request("/__receive", {
					method: "POST",
					body: mime({ id: "wake" + i + "@example.net", subject: "Wake" + i }),
					headers: { "x-fixture-recipient": box },
				})
			).status,
			204,
		);
	const ids = (await call(path + "/emails?folder=inbox")).emails.map((e) => e.id);
	assert.equal(ids.length, 3);
	await call(path + "/bulk", 200, { ids, folder: "inbox", action: "snooze", wakeAt: future() });
	assert.equal((await call(path + "/emails?folder=inbox")).totalCount, 0);
	assert.equal((await call(path + "/emails?folder=~snoozed")).totalCount, 3);
	await call(path + "/bulk", 200, { ids: [ids[0]], action: "move", folderId: "spam" });
	await call(path + "/bulk", 200, { ids: [ids[1]], action: "delete" });
	await stub.tick();
	await stub.tick();
	const inbox = await call(path + "/emails?folder=inbox");
	assert.equal(inbox.totalCount, 1);
	assert.equal(inbox.emails[0].id, ids[2]);
	assert.ok(!inbox.emails[0].read);
});
test("build and source manifest exclude private workspace artifacts", async () => {
	const files = await readdir(new URL("../build/", import.meta.url), { recursive: true });
	const list = (await readFile(new URL("../source-files.txt", import.meta.url), "utf8")).trim().split(/\r?\n/);
	for (const f of [...files, ...list])
		if (f !== ".dev.vars.example")
			assert.doesNotMatch(
				f,
				/(^|[\\/])(\.dev\.vars|\.env|\.wrangler|node_modules|profiles?)|\.(sqlite|log|eml|pem|key)$/i,
			);
	for (const name of [
		"LICENSE",
		"NOTICE",
		"LICENSES/Apache-2.0.txt",
		".dev.vars.example",
		"workers/durableObject/migrations.ts",
		"package-lock.json",
	])
		assert.ok(list.includes(name));
});
import { pathToFileURL } from "node:url";
test(
	"Edge schedules from compose, edits, undoes across reload and snoozes",
	{ skip: !process.env.AGENTLESS_BROWSER, timeout: 150000 },
	async (t) => {
		const { app, call, calls } = await setup(t);
		const { chromium } = await import(pathToFileURL(process.env.AGENTLESS_PLAYWRIGHT_MODULE));
		const browser = await chromium.launch({
			executablePath: process.env.AGENTLESS_BROWSER,
			ignoreDefaultArgs: ["--hide-scrollbars"],
			args: ["--disable-features=OverlayScrollbar"],
		});
		t.after(() => browser.close());
		const page = await browser.newPage({
			extraHTTPHeaders: app.auth,
			timezoneId: "America/Sao_Paulo",
			viewport: { width: 1280, height: 690 },
		});
		page.setDefaultTimeout(25000);
		const root = app.origin + "/mailbox/" + box;
		const click = (name) => page.getByRole("button", { name, exact: true }).click();
		const shot = async (name) => {
			if (process.env.AGENTLESS_UI_SCREENSHOTS)
				await page.screenshot({ path: process.env.AGENTLESS_UI_SCREENSHOTS + "/" + name + ".png" });
		};
		try {
			await page.goto(app.origin + "/settings");
			await page.getByRole("combobox", { name: "Undo Send" }).selectOption("30");
			const user=(await call("/api/v1/session")).id;
			assert.equal(await page.evaluate(id=>localStorage.getItem("undo-send:"+id),user),"30");
			const widths = [];
			for (const name of ["Mailboxes", "About", "Administration"]) {
				await page.getByRole("link", { name, exact: true }).first().click();
				await page.waitForTimeout(450);
				widths.push(await page.locator(".mx-auto.grid").evaluate((n) => n.parentElement.clientWidth));
			}
			assert.equal(new Set(widths).size, 1);
			await page.goto(root + "/emails/inbox");
			await page.getByRole("complementary").getByRole("button", { name: "Compose", exact: true }).click();
			await page.getByPlaceholder("recipient@example.com").fill("a@example.net");
			await page.getByPlaceholder("Email subject").fill("Timed send");
			await page.locator(".tiptap[contenteditable=true]:visible").fill("Schedule this");
			await click("Send later");
			await page.getByText("America/Sao_Paulo").waitFor();
			await shot("schedule");
			const expected=Math.floor((Date.now()+86400000)/60000)*60000;
			const local=await page.evaluate(at=>{
				const d=new Date(at);
				return new Date(at-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
			},expected);
			await page.locator('input[type="datetime-local"]').fill(local);
			await click("Confirm");
			await page.getByText("Send scheduled", { exact: true }).first().waitFor();
			await page.getByRole("link", { name: "Scheduled", exact: true }).click();
			await page.getByText("Timed send", { exact: true }).waitFor();
			await shot("scheduled");
			assert.equal((await call(path+"/outbox"))[0].due,expected);
			await click("Edit draft");
			await page.getByPlaceholder("Email subject").waitFor();
			const submitted=page.waitForResponse(r=>r.url().endsWith("/emails") && r.request().method()==="POST");
			await click("Send");
			const response=await submitted;
			assert.equal(response.status(),202,await response.text());
			assert.equal((await response.json()).status,"queued");
			await page.getByText("Sending soon",{exact:true}).first().waitFor();
			await page.getByRole("button", { name: "Undo", exact: true }).first().waitFor();
			assert.equal((await call(path+"/outbox"))[0]?.state,"waiting");
			await page.goto(root + "/outbox");
			await page.getByRole("button",{name:"Undo",exact:true}).waitFor();
			await page.reload();
			await page.waitForSelector("html[data-app-ready=true]");
			await click("Undo");
			await page.getByText("No messages").waitFor();
			assert.equal((await calls()).length, 0);
			await page.setViewportSize({ width: 390, height: 844 });
			await page.emulateMedia({ colorScheme: "dark" });
			await app.request("/__receive", {
				method: "POST",
				body: mime({ id: "later@example.net", subject: "Later", attachment: false }),
				headers: { "x-fixture-recipient": box },
			});
			await page.goto(root + "/emails/inbox");
			await page.getByText("Later", { exact: true }).first().click();
			await click("Snooze");
			await shot("snooze");
			await click("Tomorrow 09:00");
			await page.getByRole("button", { name: "Snooze", exact: true }).waitFor({ state: "hidden" });
			await page.goto(root + "/emails/~snoozed");
			await page.getByText("Later", { exact: true }).first().click();
			await page.getByRole("button", { name: "Unsnooze" }).waitFor();
			await shot("snoozed");
			await Promise.all([page.waitForResponse((r) => r.url().endsWith("/move")), click("Unsnooze")]);
			assert.equal((await call(path + "/emails?folder=inbox")).totalCount, 1);
		} catch (e) {
			await shot("error");
			throw e;
		}
	},
);
test("member authorization checked again at execution and owner may cancel but not impersonate", async (t) => {
	const { app, stub, call, calls, schedule } = await setup(t);
	const member = {
		"cf-access-jwt-assertion": app.token(undefined, undefined, { sub: "member", email: "member@example.net" }),
	};
	const user = await call("/api/v1/session", 200, undefined, member);
	const put = async (url, json) => assert.equal((await app.request(url, { method: "PUT", json })).status, 204);
	await put("/api/v1/administration/users/" + user.id, { status: "active", admin: false, revision: user.revision });
	const perms = path.replace("/v1/", "/v1/administration/") + "/permissions";
	const grant = async (role) => put(perms, { userId: user.id, role, revision: (await call(perms)).revision });
	await call(path + "/outbox", 404, undefined, member);
	await grant("member");
	const job = await schedule({}, member);
	const command = { id: job.request_id, action: "now", version: 1 };
	await call(path + "/outbox", 409, command);
	await grant("reader");
	await call(path + "/outbox", 403, command, member);
	await call(path + "/outbox", 403, { ...command, action: "cancel" }, member);
	await stub.tick();
	assert.equal((await calls()).length, 0);
	const [failed] = await call(path + "/outbox");
	assert.equal(failed.state, "failed");
	await call(path + "/outbox", 200, { ...command, version: failed.version, action: "cancel" });
	await grant("member");
	await schedule({}, member);
	await grant(null);
	await stub.tick();
	assert.equal((await calls()).length, 0);
	await call(path + "/outbox", 404, undefined, member);
});
test("disabled alias, draft mismatch and stale schedule never reach provider", async (t) => {
	const { app, stub, call, calls, schedule } = await setup(t);
	const id = randomUUID();
	const address = "team@example.com";
	const put = async (url, json) => assert.equal((await app.request(url, { method: "PUT", json })).status, 204);
	await put(path.replace("/v1/", "/v1/administration/") + "/aliases", { address, active: true });
	const identity = {
		email: address,
		name: "Team",
		replyTo: "",
		signature: { enabled: false },
		active: true,
		default: false,
	};
	await put(path + "/identities/" + id, identity);
	const data = await schedule({ from: address, identity_id: id });
	await call(path + "/emails", 409, { ...data, text: "different" });
	await put(path + "/identities/" + id, { ...identity, active: false });
	await stub.tick();
	assert.equal((await stub.jobs())[0].state, "failed");
	assert.equal((await calls()).length, 0);
});
test("real local alarm coexists with cleanup and cancellation loses once submission starts", async (t) => {
	const { app, stub, call, calls, schedule } = await setup(t);
	await app.bucket.put("fixture/alarm-mode", "hold");
	const job = await schedule();
	await stub.queueObjectCleanup(["fixture/disposable"]);
	await call(path + "/outbox", 200, { id: job.request_id, version: 1, action: "now" });
	try {
		const deadline = Date.now() + 12000;
		while (!(await calls()).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
		assert.equal((await calls()).length, 1);
		const [current] = await call(path + "/outbox");
		assert.equal(current.state, "submitting");
		await call(path + "/outbox", 409, { id: current.id, version: current.version, action: "cancel" });
	} finally {
		await app.bucket.put("fixture/go", "yes");
	}
	const end = Date.now() + 8000;
	while ((await stub.jobs())[0].state !== "accepted" && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	assert.equal((await stub.jobs())[0].state, "accepted");
});
test("expired preparation releases only preflight work, interrupted submission remains uncertain", async (t) => {
	const { stub, calls } = await setup(t);
	const before = await stub.reserveSend("before", null);
	const during = await stub.reserveSend("during", null);
	await stub.beginSubmission("during", during.token);
	await stub.tick();
	assert.equal(await stub.beginSubmission("before", before.token), false);
	assert.deepEqual(
		(await stub.jobs()).map((j) => j.state),
		["failed", "uncertain"],
	);
	await stub.tick();
	assert.equal((await calls()).length, 0);
});

test("mailbox removal clears schedules and does not revive them on recreation",async t=>{
	const {app,stub,schedule,call,calls}=await setup(t);
	await schedule();
	assert.equal((await app.request(path,{method:"DELETE"})).status,204);
	await call("/api/v1/mailboxes",201,{email:box,name:"New"});
	await stub.tick();
	assert.deepEqual(await stub.jobs(),[]);
	assert.equal((await calls()).length,0);
});
