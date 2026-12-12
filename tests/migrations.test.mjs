import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { transform } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { mailboxUrl, startWorker } from "./worker-fixture.mjs";

for (const [version, revisions] of [["v100", 8], ["v101-indev.1", 9], ["v102-indev.1", 10], ["v103-indev.1", 11], ["v104-indev.1", 12], ["v105-indev.2", 13], ["v106-indev.1", 14], ["v106-indev.2", 15]]) {
test("upgrades a persisted " + version + " mailbox, preserving legacy messages and attachments", async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), "agentless-migration-"));
	t.after(async () => {
		if (path.dirname(directory) === path.resolve(os.tmpdir()) && path.basename(directory).startsWith("agentless-migration-")) {
			await rm(directory, { recursive: true, force: true });
		}
	});
	const source = await readFile(new URL("../workers/durableObject/migrations.ts", import.meta.url), "utf8");
	const { code } = await transform(source, { loader: "ts", format: "esm" });
	const seed = new Miniflare(convertV4MiniflareOptions({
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
		if (${revisions} >= 11) {
			this.ctx.storage.sql.exec("INSERT INTO emails (id, folder_id, subject, ingest_key, body) VALUES ('arrival', 'inbox', 'Pending arrival', 'legacy-ingest-key', '<p>Arrival</p>')");
		}
		if (${revisions} >= 12) {
			this.ctx.storage.sql.exec("UPDATE emails SET has_original = 1 WHERE id = 'arrival'");
			this.ctx.storage.sql.exec("INSERT INTO send_attempts (id, draft_id, started_at, active) VALUES ('uncertain-v104', 'draft-v101', ?, 0)", Date.now());
		}
		if (${revisions} === 15) {
			this.ctx.storage.sql.exec("INSERT INTO rule_effects VALUES('old','legacy-token',?,NULL,'accepted','receipt')",Date.now());
		}
		if (${revisions} === 14) {
			this.ctx.storage.sql.exec("INSERT INTO rule_effects VALUES('old','legacy-token',?,NULL,'uncertain')",Date.now());
			this.ctx.storage.sql.exec("INSERT INTO rule_runs(at,source,rule,revision,message,action,result,diagnostic) VALUES(?,'smtp','legacy',1,'arrival','forward','uncertain','legacy-token')",Date.now());
		}
		this.ctx.storage.sql.exec("INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('legacy-attachment', 'legacy', 'legacy.txt', 'text/plain', 11)");
	}
}
export default { fetch() { return new Response(null, { status: 204 }); } };
`,
		compatibilityDate: "2025-11-28",
		durableObjects: { MAILBOX: { className: "MailboxDO", useSQLite: true } },
		r2Buckets: ["BUCKET"],
		resourcePersistencePath: directory,
		unsafeLocalExplorer: false,
		telemetry: { enabled: false },
	}));
	const mailbox = "legacy@example.com";
	try {
		const namespace = await seed.getDurableObjectNamespace("MAILBOX");
		await namespace.get(namespace.idFromName(mailbox)).seed();
		const bucket = await seed.getR2Bucket("BUCKET");
		await bucket.put("mailboxes/" + mailbox + ".json", JSON.stringify({ fromName: "Legacy", signature: { enabled: true, text: "Legacy signature" } }));
		await bucket.put("attachments/legacy/legacy-attachment/legacy.txt", "legacy data");
		if (revisions >= 12) await bucket.put("messages/arrival/original.eml", "Subject: Pending arrival\r\n\r\nArrival");
	} finally {
		await seed.dispose();
	}
	const fixture = await startWorker({ legacyDirectory: directory });
	try {
		const url = mailboxUrl(mailbox) + "/emails/legacy";
		assert.equal((await fixture.request(url)).status, 404);
		const user = await (await fixture.request("/api/v1/session")).json();
		const grants = "/api/v1/administration/mailboxes/" + encodeURIComponent(mailbox) + "/permissions";
		const permissions = await (await fixture.request(grants)).json();
		assert.equal((await fixture.request(grants, { method: "PUT",
			json: { userId: user.id, role: "owner", revision: permissions.revision } })).status, 204);
		const settings = await (await fixture.request(mailboxUrl(mailbox))).json();
		assert.equal(settings.settings.signature.text, "Legacy signature");
		const response = await fixture.request(url);
		assert.equal(response.status, 200, await response.clone().text());
		const stored = await response.json();
		assert.equal(stored.subject, "From v100");
		assert.equal(stored.body, "<p>Legacy body</p>");
		assert.equal(stored.has_original, 0);
		assert.equal((await fixture.request(url + "/original.eml")).status, 404);
		assert.equal(await (await fixture.request(url + "/attachments/legacy-attachment")).text(), "legacy data");
		if (revisions >= 12) {
			const original = await fixture.request(mailboxUrl(mailbox) + "/emails/arrival/original.eml");
			assert.equal(await original.text(), "Subject: Pending arrival\r\n\r\nArrival");
			const attempt = await fixture.request(mailboxUrl(mailbox) + "/emails", {
				method: "POST", json: { from: mailbox, to: "recipient@example.net", subject: "Retry", draft_id: "draft-v101", draft_revision: 3 },
			});
			assert.equal(attempt.status, 502);
			assert.equal((await attempt.json()).status, "uncertain");
		}
		if (revisions >= 9) {
			const draft = await (await fixture.request(mailboxUrl(mailbox) + "/emails/draft-v101")).json();
			assert.equal(draft.draft_revision, 3);
			assert.equal(draft.body, "Still present");
			const contacts = await (await fixture.request(mailboxUrl(mailbox) + "/contacts")).json();
			assert.deepEqual(contacts.contacts.flatMap(({ emails }) => emails), revisions >= 10 ? ["legacy-contact@example.net"] : []);
			const created = await fixture.request(mailboxUrl(mailbox) + "/contacts", {
				method: "POST", json: { name: "New contact", emails: ["legacy@example.net"] },
			});
			assert.equal(created.status, 201);
		}
		if(revisions===12) {
			const rules=["ne","missing","excludes"].map(op=>({
				id:crypto.randomUUID(),name:op,revision:0,created:0,updated:0,any:false,stop:false,enabled:true,
				conditions:[{field:"envelopeTo",op,value:"test"}],actions:[{type:"trash"}]
			}));
			const uri=mailboxUrl(mailbox)+"/postmaster";
			const saved=await fixture.request(uri,{method:"PUT",json:{revision:0,rules,blocked:[],safe:[],vacation:null}});
			assert.equal(saved.status,200);
			const checked=await fixture.request(uri+"/run",{method:"POST",json:{ids:["legacy"],revision:1,preview:false}});
			assert.deepEqual((await checked.json()).rows[0].actions,Array(3).fill("evaluate - inconclusive"));
		}
		if (revisions >= 13) {
			const saved = await fixture.request(mailboxUrl(mailbox)+"/postmaster",{method:"PUT",
				json:{revision:0, safe:[], blocked:["example.net"], rules:[], vacation:null}});
			assert.equal(saved.status,200);
		}
		const activity = await (await fixture.request("/api/v1/mail-activity")).json();
		assert.deepEqual(activity, [{
			mailboxId: mailbox, received: revisions >= 11 ? 1 : 0,
			revision: revisions >= 12 ? 4 : revisions === 11 ? 3 : 0, unread: revisions >= 11 ? 2 : 1,
		}]);
	} finally {
		await fixture.close();
	}
	if (revisions >= 12) {
		const reopened = await startWorker({ legacyDirectory: directory, bootstrapSubject: "new-visitor" });
		try {
			const visitor = { "cf-access-jwt-assertion": reopened.token(undefined, undefined, { sub: "new-visitor" }) };
			const blocked = await (await reopened.request("/api/v1/session", { authHeaders: visitor })).json();
			assert.equal(blocked.admin, false);
			assert.equal(blocked.status, "pending");
			assert.equal((await reopened.request(mailboxUrl(mailbox), { authHeaders: visitor })).status, 403);
			if (revisions >= 13) {
				const restored = await (await reopened.request(mailboxUrl(mailbox)+"/postmaster")).json();
				assert.deepEqual(restored.config.blocked,["example.net"]);
				assert.equal(restored.config.revision,1);
			}
			if(revisions===15){
				assert.equal((await reopened.mailbox(mailbox).effectRows())[0].provider_id,"receipt");
				assert.deepEqual(await reopened.mailbox(mailbox).listOutbox(),[]);
			}
			if(revisions===14){
				const rows=await reopened.mailbox(mailbox).effectRows();
				assert.equal(rows[0].provider_id,null);
				assert.equal(rows[0].result,"uncertain");
				const runs=await (await reopened.request(mailboxUrl(mailbox)+"/postmaster/runs")).json();
				assert.equal(runs.find(row=>row.diagnostic==="legacy-token").provider_id,null);
			}
			const thread = await (await reopened.request(mailboxUrl(mailbox) + "/threads/legacy")).json();
			assert.deepEqual(thread.map(item => item.id), ["legacy"]);
			const box = await (await reopened.request(mailboxUrl(mailbox))).json();
			assert.equal(box.role, "owner");
			assert.equal(box.settings.signature.text, "Legacy signature");
			const audit = await (await reopened.request("/api/v1/administration/audit")).json();
			assert.equal(audit.entries.filter(e => e.operation === "instance.bootstrap").length, 1);
			const receipt = await reopened.request(mailboxUrl(mailbox) + "/emails", {
				method: "POST", json: { from: mailbox, to: "recipient@example.net", subject: "Retry", draft_id: "draft-v101", draft_revision: 3 },
			});
			assert.equal((await receipt.json()).status, "uncertain");
		} finally {
			await reopened.close();
		}
	}
});
}
