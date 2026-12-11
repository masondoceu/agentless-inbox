import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;
test("browser composes, autosaves, recovers, imports, manages and safely renders email", {
	skip: !playwright || !executablePath, timeout: 80_000,
}, async (t) => {
	const { chromium } = await import(pathToFileURL(playwright));
	const fixture = await startWorker();
	t.after(() => fixture.close());
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const context = await browser.newContext({
		viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { ...fixture.auth, "x-fixture-send": "simulate" },
	});
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const box = "one@example.com";
	const uri = mailboxUrl(box);
	const home = fixture.origin + "/mailbox/" + box;
	for (const email of [box, "two@example.com"]) {
		assert.equal((await fixture.request("/api/v1/mailboxes", { method: "POST", json: { email, name: email } })).status, 201);
	}
	const click = (name) => page.getByRole("button", { name, exact: true }).click();
	const compose = () => page.getByRole("complementary").getByRole("button", { name: "Compose", exact: true }).click();
	const editor = () => page.locator(".tiptap[contenteditable=true]:visible");
	const capture = process.env.AGENTLESS_UI_SCREENSHOTS;
	const screenshot = (name) => capture ? page.screenshot({ path: capture + "/" + name + ".png" }) : Promise.resolve();
	await page.goto(home + "/settings");
	await page.getByRole("checkbox", { name: "Enable signature" }).check();
	await editor().fill("Signature fixture");
	const savingSettings = page.waitForResponse((r) => r.url().endsWith(box) && r.request().method() === "PUT");
	await click("Save Changes");
	assert.equal((await savingSettings).status(), 200);
	await page.getByText(new RegExp((await import("../package.json", { with: { type: "json" } })).default.version.replace(/^0\.0\./, "v").replaceAll(".", "\\."))).waitFor();
	await screenshot("settings");
	await page.getByRole("link", { name: "Inbox", exact: true }).click();
	await page.waitForURL(home + "/emails/inbox");
	await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();

	await compose();
	await page.getByPlaceholder("recipient@example.com").fill("recipient@example.net");
	await page.getByPlaceholder("Email subject").fill("Recovered draft fixture");
	assert.match(await editor().textContent(), /Signature fixture/);
	await editor().fill("Draft body before reload");
	await page.locator('input[type="file"]:not([accept])').setInputFiles({ name: "picker.txt", mimeType: "text/plain", buffer: Buffer.from("picker") });
	const drop = await page.evaluateHandle(() => {
		const transfer = new DataTransfer();
		transfer.items.add(new File(["drop"], "drop.txt", { type: "text/plain" }));
		return transfer;
	});
	await editor().dispatchEvent("drop", { dataTransfer: drop });
	await page.getByText("drop.txt", { exact: true }).waitFor();
	await click("Remove picker.txt");
	assert.equal(await page.getByPlaceholder("Email subject").inputValue(), "Recovered draft fixture");
	const save = await page.waitForResponse((r) => r.url().endsWith("/drafts") && r.request().method() === "POST");
	assert.equal(save.status(), 201, await save.text());
	assert.equal(save.request().postDataJSON().subject, "Recovered draft fixture");
	const draft = await save.json();
	await screenshot("compose");
	await page.reload();
	await page.getByRole("heading", { name: "Edit Draft" }).waitFor();
	assert.equal(await page.getByPlaceholder("Email subject").inputValue(), "Recovered draft fixture");
	await page.getByText("drop.txt", { exact: true }).waitFor();
	assert.match(await editor().textContent(), /Draft body before reload/);
	const accepted = page.waitForResponse((r) => r.url().endsWith("/emails") && r.request().method() === "POST");
	await click("Send");
	const response = await accepted;
	assert.equal(response.status(), 202, await response.text());
	const sent = await response.json();
	assert.equal((await fixture.request(uri + "/emails/" + draft.id)).status, 404);
	const delivery = await (await fixture.request(uri + "/emails/" + sent.id)).json();
	assert.deepEqual(delivery.attachments.map((file) => file.filename), ["drop.txt"]);

	let imageRequests = 0;
	await context.route("https://images.example.net/pixel.png", async (route) => {
		imageRequests++;
		await route.fulfill({ contentType: "image/png", body: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRfkAAAAASUVORK5CYII=", "base64",
		) });
	});
	const raw = mime({
		subject: "External image fixture", attachment: false,
		html: '<p>Message fixture</p><img src="https://images.example.net/pixel.png" alt="external"><iframe src="https://images.example.net/pixel.png"></iframe>',
	});
	await page.locator('input[type="file"][accept]').setInputFiles({ name: "fixture.eml", mimeType: "message/rfc822", buffer: raw });
	await page.getByText("External image fixture", { exact: true }).first().click();
	const frame = page.frameLocator('iframe[title="Email content"]');
	await frame.getByText("Message fixture").waitFor();
	assert.equal(imageRequests, 0);
	assert.equal(await frame.locator("iframe").count(), 0);
	assert.equal(await frame.locator("img").getAttribute("src"), null);
	await screenshot("message");
	const loaded = page.waitForResponse("https://images.example.net/pixel.png");
	await click("Load external images");
	await loaded;
	assert.equal(imageRequests, 1);

	await click("View source");
	await page.getByText("Original headers", { exact: false }).waitFor();
	const download = page.getByRole("link", { name: "Download .eml" });
	const original = await fixture.request(await download.getAttribute("href"));
	assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw);
	await page.keyboard.press("Escape");
	await page.getByRole("dialog", { name: /Original headers/ }).waitFor({ state: "hidden" });

	await page.getByRole("checkbox", { name: "Select all on this page" }).check();
	await page.getByLabel("Bulk action").selectOption("star");
	await click("Apply");
	await page.getByRole("link", { name: "Starred", exact: true }).click();
	await page.getByText("External image fixture", { exact: true }).first().waitFor();
	await page.getByRole("link", { name: "Inbox", exact: true }).click();
	await page.waitForURL(home + "/emails/inbox");
	await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
	await compose();
	await page.getByPlaceholder("Email subject").fill("Mailbox switch fixture");
	await editor().fill("Stays with the original mailbox");
	assert.equal(await page.getByPlaceholder("Email subject").inputValue(), "Mailbox switch fixture");
	const switchedDraft = page.waitForResponse((r) => r.url().endsWith("/drafts") && r.request().method() === "POST");
	await click("Mailboxes");
	const switched = await switchedDraft;
	assert.equal(switched.status(), 201);
	assert.equal(switched.request().postDataJSON().subject, "Mailbox switch fixture");
	await page.getByRole("link").filter({ hasText: "two@example.com" }).first().click();
	await page.waitForURL("**/mailbox/two@example.com/emails/inbox");
	assert.equal((await (await fixture.request(mailboxUrl("two@example.com") + "/emails?folder=draft")).json()).totalCount, 0);
	const ownDrafts = await (await fixture.request(uri + "/emails?folder=draft")).json();
	assert.deepEqual(ownDrafts.emails.map((email) => email.subject), ["Mailbox switch fixture"]);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().right <= 1);
	await click("Toggle sidebar");
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().left >= -1);
	await page.getByRole("button", { name: "Close sidebar", exact: true }).click({ position: { x: 370, y: 150 } });
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().right <= 1);
	assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 390);
	await screenshot("mobile");
	assert.deepEqual(errors, []);
});
