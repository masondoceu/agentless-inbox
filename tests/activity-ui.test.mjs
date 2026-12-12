import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;

test("polling, reconnect, unread indicators and notifications share mailbox activity across tabs", {
	skip: !playwright || !executablePath, timeout: 150_000,
}, async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const boxes = ["one@example.com", "two@example.com"];
	for (const email of boxes) await app.request("/api/v1/mailboxes", { method: "POST", json: { email, name: email } });
	const user = await (await app.request("/api/v1/session")).json();
	const cursorKey = "agentless-arrival-cursors:" + user.id;
	const [one, two] = boxes;
	const path = "/mailbox/" + one + "/emails/inbox";
	const receive = async (box, id, subject, references) => {
		const response = await app.request("/__receive", { method: "POST", headers: { "x-fixture-recipient": box },
			body: mime({ to: box, id: id + "@example.net", subject, references, attachment: false, html: "<p>Body " + id + "</p>" }) });
		assert.equal(response.status, 204, await response.text());
	};
	await receive(one, "existing", "Existing conversation");
	const context = await browser.newContext({ extraHTTPHeaders: app.auth, viewport: { width: 1280, height: 800 } });
	await context.addInitScript(() => {
		if (!localStorage.getItem("agentless-preferences")) localStorage.setItem("agentless-preferences", JSON.stringify({ interval: 15 }));
		window.promptCalls = 0;
		window.delivered = [];
		window.sounds = 0;
		Object.defineProperty(window, "Notification", { configurable: true, value: class {
			static permission = sessionStorage.getItem("fixture-permission") || "default";
			static async requestPermission() {
				window.promptCalls++;
				this.permission = sessionStorage.getItem("fixture-decision") || "granted";
				return this.permission;
			}
			constructor(title, options) { this.title = title; this.options = options; window.delivered.push(this); }
			close() {}
		} });
		Object.defineProperty(window, "AudioContext", { configurable: true, value: class {
			destination = {};
			currentTime = 0;
			state = "suspended";
			async resume() { this.state = "running"; }
			createGain() { return { connect() {}, disconnect() {}, gain: { exponentialRampToValueAtTime() {} } }; }
			createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() { window.sounds++; }, stop() {} }; }
		} });
	});
	const main = await context.newPage();
	const other = await context.newPage();
	for (const page of [main, other]) {
		page.setDefaultTimeout(18_000);
		await page.clock.install();
	}
	const settings = app.origin + "/preferences";
	const ui = (page, title) => page.getByRole("checkbox", { name: title, exact: true });
	const button = (page, name) => page.getByRole("button", { name, exact: true });
	const title = (page, n) => page.waitForFunction((count) => document.title === ((count ? "(" + count + ") " : "") + "Agentless Inbox"), n);
	const waitPoll = (page) => page.waitForResponse((response) => response.url().endsWith("/api/v1/mail-activity") && response.ok());
	const refresh = async (page) => {
		const poll = waitPoll(page);
		await button(page, "Refresh").click();
		await poll;
	};
	const notices = (page) => page.evaluate(() => window.delivered.map(({ title, options }) => ({ title, options })));
	const waitCursor = (page, address, received) => page.waitForFunction(async ({ key, address, received }) => {
		const database = "agentless-mail-activity";
		if (!(await indexedDB.databases()).some(({ name }) => name === database)) return false;
		const db = await new Promise((resolve, reject) => {
			const open = indexedDB.open(database);
			open.onsuccess = () => resolve(open.result);
			open.onerror = () => reject(open.error);
		});
		try {
			const cursors = await new Promise((resolve, reject) => {
				const read = db.transaction("cursors", "readonly").objectStore("cursors").get(key);
				read.onsuccess = () => resolve(read.result || []);
				read.onerror = () => reject(read.error);
			});
			return address ? new Map(cursors).get(address) === received : cursors.length === 2;
		} finally { db.close(); }
	}, { key: cursorKey, address, received });

	await main.goto(settings);
	await title(main, 1);
	await waitCursor(main);
	assert.equal(await main.evaluate(() => window.promptCalls), 0);
	assert.equal((await notices(main)).length, 0);
	await ui(main, "Desktop notifications").check();
	assert.equal(await main.evaluate(() => window.promptCalls), 1);
	await ui(main, "Sound").check();
	await main.evaluate(() => sessionStorage.setItem("fixture-permission", "granted"));
	await main.goto(app.origin + path);
	await main.getByText("Existing conversation", { exact: true }).first().click();
	await title(main, 0);
	await main.frameLocator("iframe").getByText("Body existing", { exact: true }).waitFor();
	await receive(one, "reply", "Re: Existing conversation", "existing@example.net");
	const poll = waitPoll(main);
	await main.bringToFront();
	await main.clock.fastForward(65_000);
	await poll;
	await main.locator("button").filter({ hasText: "Body reply" }).waitFor();
	await main.frameLocator("iframe").getByText("Body existing", { exact: true }).waitFor();
	await title(main, 1);
	await main.waitForFunction(() => document.querySelector("#inbox-icon").href.startsWith("data:image/svg+xml,"));
	await main.waitForFunction(() => window.delivered.length === 1);
	assert.equal(await main.evaluate(() => window.sounds), 1);
	const first = (await notices(main))[0];
	assert.match(first.title, /one@example.com/);
	assert.equal(first.options.body, undefined);
	await other.addInitScript(() => sessionStorage.setItem("fixture-permission", "granted"));
	await other.goto(app.origin + "/inboxes");
	await other.evaluate(() => { Notification.permission = "granted"; });
	await other.getByRole("heading", { name: "All Inboxes", exact: true }).waitFor();
	await other.getByText("Re: Existing conversation", { exact: true }).waitFor();
	await Promise.all([refresh(main), refresh(other)]);
	assert.equal((await notices(main)).length + (await notices(other)).length, 1);
	await other.getByText("Re: Existing conversation", { exact: true }).waitFor();

	await main.getByRole("complementary").getByRole("button", { name: "Compose", exact: true }).click();
	const editor = main.locator(".tiptap[contenteditable=true]");
	await editor.fill("Composition survives");
	await context.setOffline(true);
	await receive(two, "offline", "Arrived offline");
	await main.clock.fastForward(65_000);
	assert.equal(await editor.innerText(), "Composition survives");
	assert.equal((await notices(main)).length + (await notices(other)).length, 1);
	const reconnected = waitPoll(main);
	await context.setOffline(false);
	await reconnected;
	await title(main, 2);
	assert.equal(await editor.innerText(), "Composition survives");
	await other.getByText("Arrived offline", { exact: true }).waitFor();
	await waitCursor(main, two, 1);
	await Promise.any([main, other].map((page) => page.waitForFunction(
		(address) => window.delivered.some(({ title }) => title.includes(address)), two,
	)));
	const delivered = (await notices(main)).concat(await notices(other));
	assert.equal(delivered.length, 2);
	assert.equal(new Set(delivered.map(({ options }) => options.tag)).size, 2);

	await other.reload();
	await title(other, 2);
	assert.equal((await notices(other)).length, 0);
	await other.goto(settings);
	await ui(other, two).uncheck();
	await ui(other, "Subject and message preview").check();
	await ui(other, "Unread count in title and icon").uncheck();
	await title(main, 0);
	assert.match(await other.locator("#inbox-icon").getAttribute("href"), /^\/favicon.svg$/);
	await other.goto(app.origin + "/inboxes");
	await receive(two, "muted", "Muted mailbox");
	await refresh(other);
	await other.getByText("Muted mailbox", { exact: true }).waitFor();
	assert.equal((await notices(other)).length, 0);
	await receive(one, "preview", "Allowed preview");
	await refresh(other);
	await other.waitForFunction(() => window.delivered.length === 1);
	const preview = (await notices(other))[0];
	assert.match(preview.options.body, /Allowed preview\nBody preview/);
	await other.evaluate(() => window.delivered[0].onclick());
	await other.waitForURL("**/mailbox/one%40example.com/emails/inbox");
	await other.frameLocator("iframe").getByText("Body preview", { exact: true }).waitFor();
});

test("does not request notifications on load or when the browser lacks support", {
	skip: !playwright || !executablePath, timeout: 80_000,
}, async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	for (const unavailable of [true, false]) {
		const page = await browser.newPage({ extraHTTPHeaders: app.auth });
		await page.addInitScript((absent) => {
			window.promptCalls = 0;
			Object.defineProperty(window, "Notification", { configurable: true, value: absent ? undefined : class {
				static permission = "default";
				static async requestPermission() { window.promptCalls++; this.permission = "denied"; return "denied"; }
			} });
		}, unavailable);
		await page.goto(app.origin + "/preferences");
		const toggle = page.getByRole("checkbox", { name: "Desktop notifications", exact: true });
		await toggle.waitFor();
		assert.equal(await page.evaluate(() => window.promptCalls), 0);
		if (!unavailable) await toggle.click();
		await page.getByRole("status").getByText(unavailable ? "Desktop notifications unavailable" : "Blocked by the browser").waitFor();
		assert.equal(await toggle.isDisabled(), true);
		assert.equal(await toggle.isChecked(), false);
		assert.equal(await page.evaluate(() => window.promptCalls), unavailable ? 0 : 1);
	}
});
