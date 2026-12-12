import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;
const options = { skip: !playwright || !executablePath, timeout: 150_000 };
const one = "one@example.com", two = "two@example.com";
const api = mailboxUrl(one), admin = "/api/v1/administration";

async function fixture(t) {
	const app = await startWorker({ explicitOwners: true });
	t.after(() => app.close());
	const { chromium } = await import(pathToFileURL(playwright));
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const context = await browser.newContext({ extraHTTPHeaders: app.auth, viewport: { width: 1280, height: 820 } });
	const user = await (await app.request("/api/v1/session")).json();
	const write = async (url, method, json, status) => {
		const response = await app.request(url, { method, json });
		assert.equal(response.status, status, await response.clone().text());
		return response;
	};
	await write("/api/v1/mailboxes", "POST", { email: one, name: "One", ownerId: user.id }, 201);
	return { context, app, user, write };
}

async function deliver(app, recipient, subject, id) {
	assert.equal((await app.request("/__receive", { method: "POST", headers: { "x-fixture-recipient": recipient },
		body: mime({ id, to: recipient, subject, attachment: false }) })).status, 204);
}

test("the settings gear uses the common center; replying selects the identity for the original envelope", options, async (t) => {
	const { context, app, write } = await fixture(t);
	const alias = "desk@example.com";
	const identityId = randomUUID();
	await write(admin + "/mailboxes/" + encodeURIComponent(one) + "/aliases", "PUT", { address: alias, active: true }, 204);
	await write(api + "/identities/" + identityId, "PUT", { email: alias, name: "Desk", replyTo: "", active: true, default: false,
		signature: { enabled: true, html: "<p>Desk signature</p>" } }, 204);
	const details = await (await app.request(api)).json();
	await write(api, "PUT", { revision: details.settings_revision, settings: { ...details.settings, signature: { enabled: true, html: "<p>Primary signature</p>" } } }, 200);
	await deliver(app, alias, "Reply by envelope", "from-alias@example.net");
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	await page.goto(app.origin + "/mailbox/" + one + "/emails/inbox");
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("heading", { name: "Mailbox settings" }).waitFor();
	assert.ok(new URL(page.url()).pathname === "/settings");
	assert.equal(await page.getByLabel("Mailbox", { exact: true }).inputValue(), one);
	await page.getByRole("link", { name: "Administration", exact: true }).click();
	await page.getByRole("button", { name: "Domains", exact: true }).click();
	await page.getByText("example.com", { exact: true }).waitFor();
	await page.getByRole("link", { name: "General", exact: true }).click();
	await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption("light");
	const screenshots = process.env.AGENTLESS_UI_SCREENSHOTS;
	if (screenshots) await page.screenshot({ path: screenshots + "/v105-settings-light-desktop.png" });
	await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption("dark");
	if (screenshots) await page.screenshot({ path: screenshots + "/v105-settings-dark-desktop.png" });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("link", { name: "Administration", exact: true }).click();
	await page.getByRole("navigation", { name: "Administration" }).getByRole("button", { name: "Mailboxes", exact: true }).click();
	await page.getByLabel("Manage mailbox").selectOption(one);
	await page.getByRole("heading", { name: "Permissions", exact: true }).waitFor();
	assert.equal(await page.evaluate(() => document.body.scrollWidth), 390);
	if (screenshots) await page.screenshot({ path: screenshots + "/v105-settings-dark-mobile.png" });
	await page.getByRole("link", { name: "General", exact: true }).click();
	await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption("light");
	if (screenshots) await page.screenshot({ path: screenshots + "/v105-settings-light-mobile.png" });

	await page.setViewportSize({ width: 1280, height: 820 });
	await page.goto(app.origin + "/inboxes");
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("heading", { name: "Preferences", exact: true }).waitFor();
	assert.equal(new URL(page.url()).pathname, "/settings");
	await page.goto(app.origin + "/mailbox/" + one + "/emails/inbox");
	await page.getByText("Reply by envelope", { exact: true }).first().click();
	await page.getByText("Delivered to " + alias, { exact: true }).waitFor();
	await page.getByRole("button", { name: "Reply", exact: true }).click();
	const identity = page.getByRole("combobox", { name: "Sending identity", exact: true });
	await identity.waitFor();
	assert.equal(await identity.inputValue(), identityId);
	const editor = page.locator(".tiptap");
	await editor.getByText("Desk signature", { exact: true }).waitFor();
	await editor.locator("p").first().click();
	await page.keyboard.type("Written in the reply");
	const fileInput = page.locator('input[type="file"][multiple]').first();
	await fileInput.setInputFiles({ name: "identity.txt", mimeType: "text/plain", buffer: Buffer.from("retained") });
	await identity.selectOption("primary");
	await page.getByText("identity.txt", { exact: true }).first().waitFor();
	await editor.getByText("Primary signature", { exact: true }).waitFor();
	assert.match(await editor.innerText(), /Written in the reply/);
	assert.doesNotMatch(await editor.innerText(), /Desk signature/);
	await editor.locator("[data-mail-signature] p").selectText();
	await page.keyboard.press("Control+b");
	await identity.selectOption(identityId);
	await editor.getByText("Desk signature", { exact: true }).waitFor();
	assert.equal(await editor.locator("strong").innerText(), "Primary signature");
	await page.getByText("identity.txt", { exact: true }).first().waitFor();
});

test("changing the authenticated principal in an open tab discards cached mail and scopes draft storage", options, async (t) => {
	const { context, app, user, write } = await fixture(t);
	const different = { "cf-access-jwt-assertion": app.token(undefined, undefined,
		{ sub: "different", email: "different@example.net" }) };
	const pending = await (await app.request("/api/v1/session", { authHeaders: different })).json();
	await write(admin + "/users/" + pending.id, "PUT", { status: "active", admin: false, revision: pending.revision }, 204);
	await write("/api/v1/mailboxes", "POST", { email: two, name: "Two", ownerId: pending.id }, 201);
	await deliver(app, one, "Only for account one", "only-one@example.net");
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	await page.goto(app.origin + "/mailbox/" + one + "/emails/inbox");
	await page.getByText("Only for account one", { exact: true }).first().waitFor();
	await page.getByRole("complementary").getByRole("button", { name: "Compose", exact: true }).click();
	await page.locator(".tiptap").fill("Draft from account one");
	const namespace = "agentless-compose:" + user.id;
	await page.waitForFunction(async (database) => (await indexedDB.databases()).some(({ name }) => name === database), namespace);
	await context.setExtraHTTPHeaders(different);
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await page.getByRole("heading", { name: "Mailboxes", exact: true }).waitFor();
	assert.equal(new URL(page.url()).pathname, "/");
	assert.equal(await page.getByText(one, { exact: true }).count(), 0);
	assert.equal(await page.getByText("Only for account one", { exact: true }).count(), 0);
	assert.equal(await page.locator(".tiptap").count(), 0);
	await page.goto(app.origin + "/mailbox/" + two + "/emails/inbox");
	await page.getByRole("complementary").getByRole("button", { name: "Compose", exact: true }).click();
	assert.doesNotMatch(await page.locator(".tiptap").innerText(), /Draft from account one/);
	await page.locator(".tiptap").fill("Draft from account two");
	await page.waitForFunction(async (database) => (await indexedDB.databases()).some(({ name }) => name === database),
		"agentless-compose:" + pending.id);
	const grants = admin + "/mailboxes/" + encodeURIComponent(two) + "/permissions";
	const initial = await (await app.request(grants)).json();
	await write(grants, "PUT", { userId: user.id, role: "owner", revision: initial.revision }, 204);
	const next = await (await app.request(grants)).json();
	await write(grants, "PUT", { userId: pending.id, role: null, revision: next.revision }, 204);
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await page.getByText("This item could not be found.", { exact: true }).waitFor();
	assert.equal(await page.locator(".tiptap").count(), 0);
});

test("settings keep unsaved edits, avoid mailbox fallback and separate reader controls and source links", options, async (t) => {
	const { context, app, user, write } = await fixture(t);
	await write("/api/v1/mailboxes", "POST", { email: two, name: "Two", ownerId: user.id }, 201);
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	await page.goto(app.origin + "/settings?section=mailboxes&mailbox=unknown@example.com");
	const select = page.getByLabel("Mailbox", { exact: true });
	await select.waitFor();
	assert.equal(await select.inputValue(), "");
	assert.equal(await page.getByRole("button", { name: "Save Changes" }).count(), 0);
	await select.selectOption(one);
	const name = page.getByLabel("Display Name", { exact: true });
	await page.waitForFunction(() => document.querySelector('input[value="One"]'));
	await name.fill("Unsaved");
	const about = page.getByRole("link", { name: "About", exact: true });
	await about.focus();
	const dialog = page.waitForEvent("dialog").then(event => event.dismiss());
	await page.keyboard.press("Enter");
	await dialog;
	assert.equal(await name.inputValue(), "Unsaved");
	page.once("dialog", (dialog) => dialog.accept());
	await select.selectOption(two);
	await page.waitForFunction(() => document.querySelector('input[value="Two"]'));
	await about.click();
	const source = page.getByRole("link", { name: "Corresponding source", exact: true });
	assert.equal(await source.getAttribute("href"), "https://sources.example.test/inbox.tar.gz");
	const legal = await page.getByRole("link", { name: "AGPL-3.0-only" }).getAttribute("href");
	const notices = await (await app.request(legal)).text();
	assert.match(notices, /GNU AFFERO GENERAL PUBLIC LICENSE/);
	assert.match(notices, /Cloudflare, Inc/);
	assert.match(notices, /@cloudflare\/kumo /);
	const reader = { "cf-access-jwt-assertion": app.token(undefined, undefined, { sub: "reader", email: "reader@example.net" }) };
	const pending = await (await app.request("/api/v1/session", { authHeaders: reader })).json();
	await write(admin + "/users/" + pending.id, "PUT", { status: "active", admin: false, revision: pending.revision }, 204);
	const path = admin + "/mailboxes/" + encodeURIComponent(one) + "/permissions";
	const { revision } = await (await app.request(path)).json();
	await write(path, "PUT", { userId: pending.id, role: "reader", revision }, 204);
	await context.setExtraHTTPHeaders(reader);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(app.origin + "/mailbox/" + one + "/settings");
	await page.getByRole("heading", { name: "Account", exact: true }).waitFor();
	assert.equal(new URL(page.url()).pathname, "/settings");
	assert.equal(await select.locator("option").count(), 1);
	assert.equal(await page.getByRole("link", { name: "Administration" }).count(), 0);
	assert.equal(await page.getByRole("button", { name: "Save Changes" }).count(), 0);
	assert.equal(await page.locator(".tiptap").count(), 0);
	assert.equal(await page.evaluate(() => document.body.scrollWidth), 390);
});

test("a delayed thread refresh cannot change the shared draft approved for sending", options, async (t) => {
	const { app, context, write } = await fixture(t);
	const content = { subject: "Shared draft", body: "<p>Original</p>", to: "first@example.net" };
	const draft = await (await write(api + "/drafts", "POST", content, 201)).json();
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	await page.setExtraHTTPHeaders({ ...app.auth, "x-fixture-send": "record", "x-fixture-attempt": "stale" });
	await write(api + "/emails/" + draft.id, "PUT", { read: true }, 200);
	const gate = Promise.withResolvers();
	await page.route("**/threads/*", async route => { await gate.promise; await route.continue(); });
	await page.goto(app.origin + "/mailbox/" + one + "/emails/draft");
	await page.getByText(content.subject, { exact: true }).first().click();
	await page.frameLocator('iframe[title="Email content"]').first().getByText("Original").waitFor();
	await write(api + "/drafts", "POST", { ...content, draft_id: draft.id, revision: draft.revision,
		body: "<p>Updated</p>", to: "second@example.net" }, 201);
	gate.resolve();
	await page.frameLocator('iframe[title="Email content"]').first().getByText("Updated").waitFor();
	await page.getByRole("button", { name: "Send", exact: true }).first().click();
	await page.getByText(/This draft changed|Email accepted for sending/).first().waitFor();
	assert.equal((await app.bucket.list({ prefix: "fixture/stale/" })).objects.length, 0);
	const saved = await (await app.request(api + "/emails/" + draft.id)).json();
	assert.equal(saved.recipient, "second@example.net");
	assert.equal(saved.body, "<p>Updated</p>");
});

test("owner creates a folder and a rule, previews and applies it on desktop and mobile",options,async t=>{
	const {app,context}=await fixture(t);
	await deliver(app,one,"Flight receipt","flight@example.net");
	const page=await context.newPage();
	page.setDefaultTimeout(20000);
	const button=name=>page.getByRole("button",{name,exact:true});
	const label=name=>page.getByLabel(name,{exact:true});
	await page.goto(app.origin+"/settings?section=mailboxes&mailbox="+one);
	await label("Folder name").fill("Tickets");
	await button("Create").click();
	await label("Manage folder").locator("option",{hasText:"Tickets"}).waitFor({state:"attached"});
	await button("Add rule").click();
	await label("Rule name").fill("Flights");
	await label("Condition").selectOption("subject");
	await label("Operator").selectOption("contains");
	await label("Condition value").fill("flight");
	await label("Action").selectOption("move");
	await label("Destination").selectOption({label:"Tickets"});
	await button("Add condition").click();
	await button("Remove condition").first().click();
	await label("Condition").selectOption("subject");
	await label("Operator").selectOption("contains");
	await label("Condition value").fill("flight");
	await button("Add action").click();
	await button("Remove action").last().click();
	for (const width of [1280,390]) {
		await page.setViewportSize({width,height:844});
		await page.emulateMedia({colorScheme:width===390?"dark":"light"});
		await label("Rule name").scrollIntoViewIfNeeded();
		assert.ok(await label("Rule name").isVisible());
		assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth && [...document.querySelectorAll("fieldset")].every(f=>f.scrollWidth<=f.clientWidth+1)));
		if(process.env.AGENTLESS_UI_SCREENSHOTS) await page.screenshot({path:process.env.AGENTLESS_UI_SCREENSHOTS+"/rules-"+width+".png"});
	}
	await page.getByPlaceholder("Address or domain").fill("JUNK.example.org");
	await button("Block").click();
	await page.getByText("junk.example.org",{exact:true}).waitFor();
	await button("Save rules").click();
	await button("Preview").click();
	await page.getByText("Flight receipt - Tickets").waitFor();
	page.once("dialog",dialog=>dialog.accept());
	const done=page.waitForResponse(res=>res.url().endsWith("/postmaster/run"));
	await button("Apply batch").click();
	assert.ok((await done).ok());
	await page.getByText("Batch processed",{exact:true}).waitFor();
	await page.getByText("Rule history",{exact:true}).click();
	await page.getByText(/Flights - Tickets - completed/).first().waitFor();
	const folders=await (await app.request(api+"/folders")).json();
	const folder=folders.find(f=>f.name==="Tickets");
	assert.equal(folder.unreadCount,1);
	await page.goto(app.origin+"/mailbox/"+one+"/emails/"+folder.id);
	await page.getByText("Flight receipt",{exact:true}).first().click();
	await page.frameLocator("iframe").first().getByText("Example body").waitFor();
});
