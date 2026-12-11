import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { transform } from "esbuild";
import { Miniflare } from "miniflare";
import { mailboxUrl, startWorker } from "./worker-fixture.mjs";

for (const [version, revisions] of [["v100", 8], ["v101-indev.1", 9], ["v102-indev.1", 10]]) {
test("upgrades a persisted " + version + " mailbox, preserving legacy messages and attachments", async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), "agentless-migration-"));
	t.after(async () => {
		if (path.dirname(directory) === path.resolve(os.tmpdir()) && path.basename(directory).startsWith("agentless-migration-")) {
			await rm(directory, { recursive: true, force: true });
		}
	});
	const source = await readFile(new URL("../workers/durableObject/migrations.ts", import.meta.url), "utf8");
	const { code } = await transform(source, { loader: "ts", format: "esm" });
	const seed = new Miniflare({
		name: "agentless-fixture",
		modules: true,
		script: `
import { DurableObject } from "cloudflare:workers";
${code}
export class MailboxDO extends DurableObject {
	seed() {
		applyMigrations(this.ctx.storage.sql, mailboxMigrations.slice(0, ${revisions}), this.ctx.storage);
		this.ctx.storage.sql.exec("INSERT INTO emails (id, folder_id, sender, recipient, subject, date, body, thread_id) VALUES ('legacy', 'inbox', 'sender@example.net', 'legacy@example.com', 'From v100', '2026-04-17T00:00:00Z', '<p>Legacy body</p>', 'legacy')");
		if (${revisions} >= 9) {
			this.ctx.storage.sql.exec("INSERT INTO emails (id, folder_id, subject, body, draft_revision) VALUES ('draft-v101', 'draft', 'Saved draft', 'Still present', 3)");
		}
		if (${revisions} >= 10) {
			this.ctx.storage.sql.exec("INSERT INTO contacts VALUES ('contact', 'Old Contact', '', '', '', '2026-12-01', '2026-12-01', 'old contact', '')");
			this.ctx.storage.sql.exec("INSERT INTO contact_addresses VALUES ('legacy-contact@example.net', 'contact', 0)");
		}
		this.ctx.storage.sql.exec("INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('legacy-attachment', 'legacy', 'legacy.txt', 'text/plain', 11)");
	}
}
export default { fetch() { return new Response(null, { status: 204 }); } };
`,
		compatibilityDate: "2025-11-28",
		durableObjects: { MAILBOX: { className: "MailboxDO", useSQLite: true } },
		r2Buckets: ["BUCKET"],
		durableObjectsPersist: path.join(directory, "sqlite"),
		r2Persist: path.join(directory, "r2"),
	});
	const mailbox = "legacy@example.com";
	try {
		const namespace = await seed.getDurableObjectNamespace("MAILBOX");
		await namespace.get(namespace.idFromName(mailbox)).seed();
		const bucket = await seed.getR2Bucket("BUCKET");
		await bucket.put("mailboxes/" + mailbox + ".json", JSON.stringify({ fromName: "Legacy" }));
		await bucket.put("attachments/legacy/legacy-attachment/legacy.txt", "legacy data");
	} finally {
		await seed.dispose();
	}
	const fixture = await startWorker({ legacyDirectory: directory });
	try {
		const url = mailboxUrl(mailbox) + "/emails/legacy";
		const response = await fixture.request(url);
		assert.equal(response.status, 200, await response.clone().text());
		const stored = await response.json();
		assert.equal(stored.subject, "From v100");
		assert.equal(stored.body, "<p>Legacy body</p>");
		assert.equal(stored.has_original, 0);
		assert.equal((await fixture.request(url + "/original.eml")).status, 404);
		assert.equal(await (await fixture.request(url + "/attachments/legacy-attachment")).text(), "legacy data");
		if (revisions >= 9) {
			const draft = await (await fixture.request(mailboxUrl(mailbox) + "/emails/draft-v101")).json();
			assert.equal(draft.draft_revision, 3);
			assert.equal(draft.body, "Still present");
			const contacts = await (await fixture.request(mailboxUrl(mailbox) + "/contacts")).json();
			assert.deepEqual(contacts.contacts.flatMap(({ emails }) => emails), revisions === 10 ? ["legacy-contact@example.net"] : []);
			const created = await fixture.request(mailboxUrl(mailbox) + "/contacts", {
				method: "POST", json: { name: "New contact", emails: ["legacy@example.net"] },
			});
			assert.equal(created.status, 201);
		}
		const activity = await (await fixture.request("/api/v1/mail-activity")).json();
		assert.deepEqual(activity, [{ mailboxId: mailbox, received: 0, revision: 0, unread: 1 }]);
	} finally {
		await fixture.close();
	}
});
}
