import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { mailboxUrl, mime, startWorker } from "./worker-fixture.mjs";

const playwright = process.env.AGENTLESS_PLAYWRIGHT_MODULE;
const executablePath = process.env.AGENTLESS_BROWSER;
test("contacts, recipient keyboard controls and unified sender switching in Chromium", {
	skip: !playwright || !executablePath, timeout: 120_000,
}, async (t) => {
	const { chromium } = await import(pathToFileURL(playwright));
	const app = await startWorker();
	t.after(() => app.close());
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { ...app.auth, "x-fixture-send": "simulate" } });
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const shots = process.env.AGENTLESS_UI_SCREENSHOTS;
	const screenshot = (name) => shots ? page.screenshot({ path: shots + "/v102-" + name + ".png" }) : Promise.resolve();
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));

	const one = "one@example.com", two = "two@example.com";
	const urls = { [one]: mailboxUrl(one), [two]: mailboxUrl(two) };
	const post = (json) => ({ method: "POST", json });
	const button = (name, within = page) => within.getByRole("button", { name, exact: true });
	const combo = (name, within = page) => within.getByRole("combobox", { name, exact: true });
	const visible = (locator) => locator.waitFor({ state: "visible" });
	const compose = () => button("Compose", page.getByRole("complementary")).click();
	const editor = () => page.locator('.tiptap[contenteditable=true]:visible');
	const fixtureContacts = [
		[one, "Alice Contact", "alice@example.net"],
		[one, "Copy Contact", "copy@example.net"],
		[one, "Private Contact", "private@example.net"],
		[two, "Second Contact", "second@example.net"],
	];
	for (const [id, signature] of [[one, "First signature"], [two, "Second signature"]]) {
		assert.equal((await app.request("/api/v1/mailboxes", post({
			email: id, name: id, settings: { signature: { enabled: true, text: signature, html: "<p>" + signature + "</p>" } },
		}))).status, 201);
	}
	for (const [origin, name, email] of fixtureContacts) {
		assert.equal((await app.request(urls[origin] + "/contacts", post({ name, emails: [email] }))).status, 201);
	}
	for (const id of [one, two]) {
		const response = await app.request("/__receive", {
			method: "POST", headers: { "x-fixture-recipient": id },
			body: mime({ to: id, id: "same-reference@example.net", subject: "Message for " + id, attachment: false }),
		});
		assert.equal(response.status, 204);
	}
	function waitPost(part, status = 201) {
		return page.waitForResponse((response) => response.request().method() === "POST" && response.url().includes(part))
			.then(async (response) => { assert.equal(response.status(), status, await response.text()); return response; });
	}
	async function choose(name, field, prefix) {
		const control = combo(field);
		await control.fill(prefix);
		await visible(page.getByRole("option", { name: new RegExp(name) }));
		await control.press("ArrowDown");
		await control.press("Enter");
	}

	await page.goto(app.origin + "/mailbox/" + one + "/emails/inbox");
	await visible(page.getByRole("heading", { name: "Inbox", exact: true }));
	await compose();
	await choose("Alice Contact", "To", "Alice");
	await button("CC / BCC").click();
	await choose("Copy Contact", "Cc", "Copy");
	await choose("Private Contact", "Bcc", "Private");
	await visible(button("Remove private@example.net"));
	await screenshot("recipients");
	await button("Discard").click();
	await editor().waitFor({ state: "hidden" });
	await page.getByRole("link", { name: "Contacts", exact: true }).click();
	await visible(page.getByRole("heading", { name: "Contacts" }));
	await button("New contact").click();
	await page.getByLabel("Name", { exact: true }).fill("Contato Câmara");
	await page.getByLabel("Email addresses").fill("contact@example.net\ncontact-work@example.net");
	const saved = waitPost("/contacts");
	await button("Save contact").click();
	await saved;
	await visible(button("Contato Câmara"));
	await screenshot("contacts");
	await button("Contato Câmara").click();
	await page.getByLabel("Name", { exact: true }).fill("Contato Revisado");
	await button("Save contact").click();
	await visible(button("Contato Revisado"));
	await page.getByRole("checkbox", { name: "Select Contato Revisado" }).check();
	page.once("dialog", (dialog) => dialog.accept());
	await button("Delete selected").click();
	await button("Contato Revisado").waitFor({ state: "hidden" });

	await button("Write to Alice Contact").click();
	await visible(button("Remove alice@example.net"));
	await button("CC / BCC").click();
	await choose("Copy Contact", "Cc", "Copy");
	await choose("Private Contact", "Bcc", "Private");
	await button("Discard").click();
	await button("Remove alice@example.net").waitFor({ state: "hidden" });

	await page.getByRole("link", { name: "All Inboxes", exact: true }).click();
	await visible(page.getByRole("heading", { name: "All Inboxes", exact: true }));
	for (const id of [one, two]) await visible(page.getByText("Message for " + id, { exact: true }));
	await screenshot("inboxes");
	await page.getByText("Message for " + two, { exact: true }).click();
	await button("Add contact").click();
	assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Sender");
	const senderContact = waitPost("/contacts");
	await button("Save contact").click();
	await senderContact;
	await page.getByLabel("Name", { exact: true }).waitFor({ state: "hidden" });
	assert.equal((await (await app.request(urls[two] + "/contacts?q=sender")).json()).total, 1);
	assert.equal((await (await app.request(urls[one] + "/contacts?q=sender")).json()).total, 0);
	await button("Reply").click();
	assert.equal(await combo("From").inputValue(), two);
	await editor().press("Control+Home");
	await page.keyboard.insertText("Reply after switching sender");
	await combo("From").selectOption(one);
	await visible(editor().getByText("First signature"));
	const replyAccepted = waitPost("/mailboxes/one@example.com/emails", 202);
	await button("Send").click();
	const reply = await (await replyAccepted).json();
	const replyEmail = await (await app.request(urls[one] + "/emails/" + reply.id)).json();
	assert.equal(replyEmail.in_reply_to, "same-reference@example.net");
	assert.equal(replyEmail.sender, one);
	await combo("From").waitFor({ state: "hidden" });
	await button("Close").click();
	const search = page.getByLabel("Search emails");
	await search.fill('subject:"Message for"');
	await search.press("Enter");
	await visible(page.getByRole("heading", { name: "Search Results", exact: true }));
	await visible(page.getByText("Message for " + one, { exact: true }));
	await button("Clear search").click();
	await visible(page.getByRole("heading", { name: "All Inboxes", exact: true }));
	await page.getByRole("checkbox", { name: "Select all on this page" }).check();
	await combo("Bulk action").selectOption("read");
	const bulk = waitPost("/inboxes/bulk", 200);
	await button("Apply").click();
	assert.deepEqual((await (await bulk).json()).results.map(({ mailboxId }) => mailboxId).sort(), [one, two]);
	await visible(page.getByText("0 unread", { exact: true }));
	await combo("Bulk action").waitFor({ state: "hidden" });

	await compose();
	await combo("From").selectOption(one);
	await page.getByPlaceholder("Email subject").fill("Transfer fixture");
	await combo("To").focus();
	await combo("To").evaluate((element) => {
		const clipboard = new DataTransfer();
		clipboard.setData("text/plain", '"Júlia, J." <julia@example.net>\nJulia <JULIA@example.net>; other@example.net');
		element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
	});
	await visible(button("Remove julia@example.net"));
	assert.equal(await button("Remove julia@example.net").count(), 1);
	await visible(button("Remove other@example.net"));
	await editor().press("Control+Home");
	await page.keyboard.insertText("Body that moves");
	await page.locator('input[type="file"]:not([accept])').setInputFiles({
		name: "transfer.txt", mimeType: "text/plain", buffer: Buffer.from("transfer bytes"),
	});
	await visible(page.getByText("transfer.txt", { exact: true }));
	const copied = waitPost("/mailboxes/two@example.com/drafts");
	await combo("From").selectOption(two);
	await visible(editor().getByText("Second signature"));
	assert.match(await editor().textContent(), /Body that moves/);
	assert.doesNotMatch(await editor().textContent(), /First signature/);
	assert.equal(await page.getByPlaceholder("Email subject").inputValue(), "Transfer fixture");
	await visible(page.getByText("transfer.txt", { exact: true }));
	const draft = await (await copied).json();
	const source = await (await app.request(urls[one] + "/emails?folder=draft")).json();
	const sourceRow = source.emails.find((email) => email.subject === "Transfer fixture");
	assert.ok(sourceRow);
	assert.notEqual(sourceRow.id, draft.id);
	assert.equal(await combo("From").inputValue(), two);
	await combo("To").fill("Second");
	await visible(page.getByRole("option", { name: /Second Contact/ }));
	await combo("To").press("ArrowDown");
	await combo("To").press("Enter");
	const sent = waitPost("/mailboxes/two@example.com/emails", 202);
	await button("Send").click();
	const { id } = await (await sent).json();
	const sentDetails = await (await app.request(urls[two] + "/emails/" + id)).json();
	assert.equal(sentDetails.sender, two);
	assert.deepEqual(sentDetails.attachments.map(({ filename }) => filename), ["transfer.txt"]);
	assert.match(sentDetails.recipient, /julia@example.net/);
	assert.match(sentDetails.recipient, /second@example.net/);
	assert.equal((await app.request(urls[one] + "/emails/" + sourceRow.id)).status, 200);

	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().right <= 1);
	assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 390);
	await screenshot("mobile");
	await button("Toggle sidebar").click();
	await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().left >= -1);
	await compose();
	await combo("From").selectOption(two);
	await choose("Second Contact", "To", "Second");
	await visible(button("Remove second@example.net"));
	assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 390);
	const mobileDialog = page.getByRole("dialog", { name: "New Message", exact: true });
	const bounds = await mobileDialog.boundingBox();
	assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391, JSON.stringify(bounds));
	await screenshot("mobile-compose");
	await button("Discard").click();
	await mobileDialog.waitFor({ state: "hidden" });
	await page.goto(app.origin + "/mailbox/" + two + "/contacts");
	await visible(page.getByRole("heading", { name: "Contacts", exact: true }));
	await page.getByRole("textbox", { name: "Search contacts" }).fill("Second");
	await visible(button("Second Contact"));
	await button("Second Contact").click();
	const mobileContact = page.getByRole("dialog");
	const contactBounds = await mobileContact.boundingBox();
	assert.ok(contactBounds && contactBounds.x >= 0 && contactBounds.x + contactBounds.width <= 391, JSON.stringify(contactBounds));
	await screenshot("mobile-contact");
	assert.deepEqual(errors, []);
});
