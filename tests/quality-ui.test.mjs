import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { imageFixtureBytes, mailboxUrl, mime, startImageFixture, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;
const options = { skip: !playwright || !executablePath, timeout: 150000 };

async function browserFixture(t) {
	const app = await startWorker();
	t.after(() => app.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const mailbox = "one@example.com", api = mailboxUrl(mailbox), route = app.origin + "/mailbox/" + mailbox;
	const context = await browser.newContext({ extraHTTPHeaders: app.auth, viewport: { width: 1280, height: 800 } });
	await app.request("/api/v1/mailboxes", { method: "POST", json: { email: mailbox, name: "One" } });
	async function receive(raw, subject) {
		assert.equal((await app.request("/__receive", { method: "POST", body: raw, headers: { "x-fixture-recipient": mailbox } })).status, 204);
		return (await (await app.request(api + "/emails?folder=inbox")).json()).emails.find((item) => item.subject === subject);
	}
	return { app, context, route, api, receive };
}

test("recovers a failed bootstrap and isolates query, route and reading errors", options, async (t) => {
	const { app, context, route, api, receive } = await browserFixture(t);
	const item = await receive(mime({ subject: "Open despite errors", html: "<p>Visible body</p>", attachment: false }), "Open despite errors");
	const fatal = await context.newPage();
	fatal.setDefaultTimeout(25000);
	await fatal.route(/\/assets\/entry\.client-.*\.js$/, (request) => request.abort());
	await fatal.goto(app.origin + "/");
	const fallback = fatal.locator("#bootstrap-recovery");
	await fallback.getByRole("heading", { name: "The application could not start" }).waitFor();
	assert.equal(await fallback.getByRole("link", { name: "Go to mailboxes" }).getAttribute("href"), "/");
	assert.doesNotMatch(await fallback.innerText(), /TypeError|fixture|cookie|token/i);
	await fatal.unroute(/\/assets\/entry\.client-.*\.js$/);
	await fallback.getByRole("link", { name: "Reload" }).click();
	await fatal.getByRole("heading", { name: "Mailboxes", exact: true }).waitFor();
	await fallback.waitFor({ state: "hidden" });

	const page = await context.newPage();
	page.setDefaultTimeout(22000);
	const detail = url => url.pathname === api + "/emails/" + item.id || url.pathname === decodeURIComponent(api) + "/emails/" + item.id;
	const bad = /\/emails\//;
	await page.route(bad, (request) => detail(new URL(request.request().url())) ? request.fulfill({
		status: 200, contentType: "text/html", body: "<p>Unexpected proxy response</p>",
	}) : request.continue());
	await page.goto(route + "/emails/inbox");
	await page.getByText("Open despite errors", { exact: true }).first().click();
	await page.getByText("Could not load this message.", { exact: true }).waitFor();
	assert.equal(await page.getByRole("link", { name: "Contacts", exact: true }).isVisible(), true);
	await page.unroute(bad);
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await page.frameLocator("iframe").getByText("Visible body", { exact: true }).waitFor();

	await page.route(/\/contacts\?/, (request) => request.fulfill({
		status: 200, json: { total: 1, contacts: [{ id: "fixture", name: { wrong: true }, emails: ["contact@example.net"] }] },
	}));
	await page.getByRole("link", { name: "Contacts", exact: true }).click();
	await page.getByText("This view could not be displayed.").waitFor();
	await page.getByRole("link", { name: /^Inbox(?:\s|$)/ }).click();
	await page.getByText("Open despite errors", { exact: true }).waitFor();
	const shots = process.env.AGENTLESS_UI_SCREENSHOTS;
	if (shots) {
		await fatal.emulateMedia({ colorScheme: "dark" });
		await fatal.setViewportSize({ width: 390, height: 844 });
		await fatal.route(/\/assets\/entry\.client-.*\.js$/, (request) => request.abort());
		await fatal.reload();
		await fallback.waitFor();
		await fatal.screenshot({ path: shots + "/v104-recovery-dark-mobile.png" });
	}
});

test("newsletter stays visible across iframe replacement, resize, theme and image consent", options, async (t) => {
	const { context, route, receive } = await browserFixture(t);
	const external = await startImageFixture(t);
	const paragraph = "A long article with normal words and enough content to wrap at several different widths. ".repeat(30);
	const html = '<!doctype html><html><head><title>Newsletter</title><style>p{margin:4px}</style></head><body><table width="720"><tr><td style="color:#15447a"><h1>Newsletter headline</h1><img alt="CID graphic" src="cid:logo@example.net"><img alt="External graphic" src="' + external.url + '"><p>' + paragraph + '</p><p>Article ending</p></td></tr></table></body></html>';
	const raw = Buffer.from([
		"From: Newsletter <news@example.net>", "To: one@example.com", "Subject: Newsletter",
		"Message-ID: <newsletter@example.net>", "MIME-Version: 1.0", 'Content-Type: multipart/related; boundary="qod-article"',
		"", "--qod-article", "Content-Type: text/html; charset=utf-8", "", html, "--qod-article",
		"Content-Type: image/png", "Content-ID: <logo@example.net>", 'Content-Disposition: inline; filename="logo.png"',
		"Content-Transfer-Encoding: base64", "", imageFixtureBytes.toString("base64"), "--qod-article--", "",
	].join("\r\n"));
	await receive(raw, "Newsletter");
	await receive(mime({ id: "second@example.net", subject: "Other message", attachment: false }), "Other message");
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	await page.goto(route + "/emails/inbox");
	const frame = page.locator('iframe[title="Email content"]');
	const article = page.frameLocator('iframe[title="Email content"]');
	const visible = async () => {
		const title = article.getByRole("heading", { name: "Newsletter headline" });
		await title.scrollIntoViewIfNeeded();
		const bounds = await title.boundingBox();
		const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x: bounds.x + 3, y: bounds.y + 3 });
		assert.equal(hit, "IFRAME");
	};
	const open = (subject) => page.getByText(subject, { exact: true }).first().click();
	await open("Newsletter");
	await visible();
	assert.equal(external.count, 0);
	assert.match(await frame.getAttribute("sandbox"), /^allow-scripts allow-popups$/);
	assert.match(await frame.getAttribute("srcdoc"), /script-src 'nonce-/);
	const cid = article.locator('img[alt="CID graphic"][src^="blob:"]');
	assert.equal(await cid.evaluate(async (img) => { await img.decode(); return img.naturalWidth; }), 1);
	await page.waitForFunction(() => document.querySelector("iframe")?.getBoundingClientRect().height > 146);
	await frame.evaluate((iframe) => {
		window.oldFrame = iframe.contentWindow;
		window.oldId = iframe.srcdoc.match(/script nonce="([^"]+)"/)[1];
	});
	await page.getByRole("button", { name: "Load external images" }).click();
	const remote = article.locator('img[alt="External graphic"][src]');
	assert.equal(await remote.evaluate(async (img) => { await img.decode(); return img.naturalWidth; }), 1);
	await visible();
	assert.equal(external.count, 1);
	await page.waitForFunction(() => document.querySelector("iframe")?.getBoundingClientRect().height > 146);
	const before = (await frame.boundingBox()).height;
	await frame.evaluate((iframe) => {
		const id = iframe.srcdoc.match(/script nonce="([^"]+)"/)[1];
		for (const [source, origin, token, height] of [
			[window.oldFrame, "null", id, 1],
			[iframe.contentWindow, "null", window.oldId, 1],
			[iframe.contentWindow, location.origin, id, 1],
			[iframe.contentWindow, "null", id, -1],
		]) window.dispatchEvent(new MessageEvent("message", { source, origin, data: { kind: "mail-height", id: token, height } }));
	});
	assert.equal((await frame.boundingBox()).height, before);
	const divider = page.getByRole("separator", { name: "Resize reading pane" });
	await divider.press("End");
	await page.waitForFunction((prior) => document.querySelector("iframe")?.getBoundingClientRect().height > prior, before);
	await open("Other message");
	await open("Newsletter");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 390, height: 844 });
	await visible();
	assert.equal(external.count, 1);
	await article.getByText("Article ending", { exact: true }).scrollIntoViewIfNeeded();
});

test("reload during submission keeps the draft locked without resending", options, async (t) => {
	const { app, context, route } = await browserFixture(t);
	const page = await context.newPage();
	await page.setExtraHTTPHeaders({ ...app.auth, "x-fixture-send": "hold", "x-fixture-attempt": "reload-send" });
	page.setDefaultTimeout(20000);
	await page.goto(route + "/emails/inbox");
	const sidebar = page.getByRole("complementary");
	await sidebar.getByRole("button", { name: "Compose", exact: true }).click();
	await page.getByRole("combobox", { name: "To", exact: true }).fill("person@example.net");
	await page.getByRole("combobox", { name: "To", exact: true }).press("Enter");
	await page.getByPlaceholder("Email subject").fill("Pending submission");
	await page.locator(".tiptap").fill("Preserve this body.");
	const providerCalls = async () => (await app.bucket.list({ prefix: "fixture/reload-send/" })).objects.length;
	const send = page.getByRole("button", { name: "Send", exact: true });
	await send.click();
	for (let i = 0; !(await providerCalls()) && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(await providerCalls(), 1);
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.locator(".tiptap").getByText("Preserve this body.", { exact: true }).waitFor();
	await page.getByText("Sending could not be confirmed.", { exact: false }).waitFor();
	assert.equal(await send.isDisabled(), true);
	await app.bucket.put("fixture/release-reload-send", "1");
	assert.equal(await providerCalls(), 1);
});

test("separate tabs recover their own edits after losing connectivity and a draft conflict", options, async (t) => {
	const { app, context, route, api } = await browserFixture(t);
	const draft = await (await app.request(api + "/drafts", {
		method: "POST", json: { subject: "Shared draft fixture", body: "<p>Common original</p>" },
	})).json();
	const one = await context.newPage(), two = await context.newPage();
	for (const page of [one, two]) {
		page.setDefaultTimeout(22000);
		await page.goto(route + "/emails/draft");
		await page.getByText("Shared draft fixture", { exact: true }).first().click();
		await page.getByRole("button", { name: "Edit", exact: true }).click();
		await page.locator(".tiptap").getByText("Common original", { exact: true }).waitFor();
	}
	const save = (page) => page.waitForResponse((response) => response.url().endsWith("/drafts") && response.request().method() === "POST");
	const first = save(one);
	await one.locator(".tiptap").fill("Draft from the first tab");
	assert.equal((await first).status(), 201);
	await context.setOffline(true);
	await two.locator(".tiptap").fill("Independent offline edit");
	await two.waitForFunction(() => {
		const key = Object.keys(sessionStorage).find((entry) => entry.startsWith("agentless-compose:one@example.com:"));
		const pointer = key && sessionStorage.getItem(key);
		return pointer?.split("/").length === 2;
	});
	const conflict = save(two);
	await context.setOffline(false);
	assert.equal((await conflict).status(), 409);
	await two.reload();
	await two.locator(".tiptap").getByText("Independent offline edit", { exact: true }).waitFor();
	await one.reload();
	await one.locator(".tiptap").getByText("Draft from the first tab", { exact: true }).waitFor();
	const stored = await (await app.request(api + "/emails/" + draft.id)).json();
	assert.match(stored.body, /Draft from the first tab/);
});
