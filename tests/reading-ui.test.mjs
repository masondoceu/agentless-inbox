import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;

test("shows the selected draft after the conversation loads and after editing", {
	skip: !playwright || !executablePath, timeout: 120_000,
}, async (t) => {
	const fixture = await startWorker();
	t.after(() => fixture.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const mailbox = "one@example.com", api = mailboxUrl(mailbox);
	const post = (json) => ({ method: "POST", json });
	await fixture.request("/api/v1/mailboxes", post({ name: "One", email: mailbox }));
	await fixture.request("/__receive", {
		method: "POST", headers: { "x-fixture-recipient": mailbox },
		body: mime({ subject: "Parent message", html: "<p>Original body</p>", attachment: false }),
	});
	const parent = (await (await fixture.request(api + "/emails?folder=inbox")).json()).emails[0];
	const body = '<p>A draft in <strong>bold</strong></p><div data-mail-signature><p>Draft signature</p></div>';
	const response = await fixture.request(api + "/drafts", post({
		to: "recipient@example.net", subject: "Regression draft", body,
		in_reply_to: parent.id, thread_id: parent.thread_id, compose_mode: "reply",
	}));
	assert.equal(response.status, 201);
	const { id } = await response.json();
	assert.equal((await (await fixture.request(api + "/emails/" + id)).json()).body, body);

	const page = await browser.newPage({ extraHTTPHeaders: fixture.auth, viewport: { width: 1280, height: 800 } });
	page.setDefaultTimeout(10_000);
	await page.goto(fixture.origin + "/mailbox/" + mailbox + "/emails/draft");
	const thread = page.waitForResponse((res) => res.url().includes("/threads/") && res.ok());
	await page.getByText("Regression draft", { exact: true }).first().click();
	await thread;
	await page.getByRole("button", { name: /Original body/ }).waitFor();
	const frame = page.frameLocator('iframe[title="Email content"]').first();
	async function visibleText(target) {
		await target.scrollIntoViewIfNeeded();
		const box = await target.boundingBox();
		const area = await page.locator('iframe[title="Email content"]').first().boundingBox();
		assert.ok(box && area && box.width > 0 && box.height > 0);
		assert.ok(box.y >= area.y && box.y + box.height <= area.y + area.height + 1);
		assert.ok(box.x < 1280 && box.y < 800 && box.x + box.width > 0 && box.y + box.height > 0);
		const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
		assert.equal(hit, "IFRAME");
	}
	await visibleText(frame.getByText("bold", { exact: true }));
	await visibleText(frame.getByText("Draft signature", { exact: true }));
	await page.getByRole("button", { name: "Edit", exact: true }).first().click();
	await page.locator(".tiptap").getByText("Draft signature", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Close compose", exact: true }).click();
	await page.locator(".tiptap").waitFor({ state: "hidden" });
	await visibleText(frame.getByText("Draft signature", { exact: true }));
});

test("renders received, imported, sent and forwarded bodies and preserves authored colors", {
	skip: !playwright || !executablePath, timeout: 120_000,
}, async (t) => {
	const app = await startWorker();
	t.after(() => app.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const mailbox = "one@example.com", uri = mailboxUrl(mailbox), home = app.origin + "/mailbox/" + mailbox;
	const post = (json) => ({ method: "POST", json });
	assert.equal((await app.request("/api/v1/mailboxes", post({ name: "One", email: mailbox }))).status, 201);
	const source = mime({ subject: "Received style", html: '<p style="color:rgb(12, 92, 160); background-image:url(https://images.example.test/never)" onclick="alert(0)">Authored body</p>', attachment: false });
	assert.equal((await app.request("/__receive", {
		method: "POST", headers: { "x-fixture-recipient": mailbox }, body: source,
	})).status, 204);
	const received = (await (await app.request(uri + "/emails?folder=inbox")).json()).emails[0];
	const imported = await app.request(uri + "/import", {
		method: "POST", body: mime({ id: "imported@example.net", subject: "Imported style", html: "<p>Imported body</p>", attachment: false }),
	});
	assert.ok(imported.ok, await imported.text());
	for (const [route, subject, text] of [
		[uri + "/emails", "Sent fixture", "Sent body"],
		[uri + "/emails/" + received.id + "/forward", "Forwarded fixture", "Forwarded body"],
	]) {
		const response = await app.request(route, {
			...post({ from: mailbox, to: ["recipient@example.net"], subject, html: "<p>" + text + "</p>", text }),
			headers: { "x-fixture-send": "accept", "x-fixture-attempt": subject },
		});
		assert.equal(response.status, 202, await response.text());
	}
	const page = await browser.newPage({ colorScheme: "light", viewport: { width: 1280, height: 800 }, extraHTTPHeaders: app.auth });
	const external = [];
	page.on("request", (request) => { if (request.url().includes("images.example.test")) external.push(request.url()); });
	const shots = process.env.AGENTLESS_UI_SCREENSHOTS;
	const capture = (name) => shots ? page.screenshot({ path: shots + "/v103-" + name + ".png" }) : Promise.resolve();
	await page.addInitScript(() => {
		if (!localStorage.getItem("agentless-preferences")) localStorage.setItem("agentless-preferences", JSON.stringify({ theme: "dark" }));
	});
	await page.goto(home + "/emails/inbox");
	await page.waitForFunction(() => document.documentElement.dataset.mode === "dark");
	const iframe = page.locator('iframe[title="Email content"]');
	const frame = page.frameLocator('iframe[title="Email content"]');
	async function read(subject, body) {
		await page.getByText(subject, { exact: true }).first().click();
		const text = frame.getByText(body, { exact: true });
		await text.scrollIntoViewIfNeeded();
		await page.waitForFunction(() => document.querySelector("iframe")?.getBoundingClientRect().height > 20);
		const [outer, inner] = await Promise.all([iframe.boundingBox(), text.boundingBox()]);
		assert.ok(inner && outer && inner.height > 0 && inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height + 1);
		const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x: inner.x + inner.width / 2, y: inner.y + inner.height / 2 });
		assert.equal(hit, "IFRAME");
		return text;
	}
	const authored = await read("Received style", "Authored body");
	assert.equal(await authored.evaluate((node) => getComputedStyle(node).color), "rgb(12, 92, 160)");
	assert.equal(await authored.evaluate((node) => getComputedStyle(node).backgroundImage), "none");
	assert.equal(await authored.getAttribute("onclick"), null);
	assert.deepEqual(external, []);
	await read("Imported style", "Imported body");
	await frame.locator("html[data-mode=dark]").waitFor({ state: "attached" });
	assert.equal(await frame.locator("body").evaluate((node) => getComputedStyle(node).backgroundColor), "rgb(24, 24, 27)");
	await capture("reading-dark");
	await page.getByRole("link", { name: "Sent", exact: true }).click();
	await read("Sent fixture", "Sent body");
	await read("Forwarded fixture", "Forwarded body");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().right <= 1);
	await capture("reading-dark-mobile");
	assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 390);
	assert.equal(await page.getByRole("separator", { name: "Resize reading pane" }).isVisible(), false);
});
