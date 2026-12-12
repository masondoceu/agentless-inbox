import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const build = fileURLToPath(new URL("../build/", import.meta.url));

export const imageFixtureBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

export async function startImageFixture(t) {
	let count = 0;
	const server = createServer((request, response) => {
		if (request.url !== "/pixel.png") { response.writeHead(404).end(); return; }
		count++;
		response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" }).end(imageFixtureBytes);
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { url: `http://127.0.0.1:${server.address().port}/pixel.png`, get count() { return count; } };
}

export async function startWorker({ missingAccess = false, automation = false, legacyDirectory, explicitOwners = false, bootstrapSubject = "fixture-admin", sourceUrl = "https://sources.example.test/inbox.tar.gz" } = {}) {
	const directory = path.join(build, "server");
	const { main, vars, compatibility_date, compatibility_flags } = JSON.parse(readFileSync(path.join(directory, "wrangler.json"), "utf8"));
	const files = readdirSync(directory, { recursive: true }).filter((file) => /\.m?js$/.test(file));
	const audience = "agentless-test";
	const issuer = "https://access.example.test";
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "fixture" }] };
	const token = (aud = audience, expiresIn = 600, claimsFixture = {}) => {
		const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const claims = encode({ alg: "RS256", kid: "fixture" }) + "." +
			encode({ aud, iss: issuer, exp: Math.floor(Date.now() / 1000) + expiresIn, type: "app", sub: "fixture-admin",
				email: "operator@example.net", ...claimsFixture });
		return claims + "." + sign("RSA-SHA256", Buffer.from(claims), privateKey).toString("base64url");
	};
	const wrapper = `
import worker, { MailboxDO as BaseMailbox, IdentityDO as BaseIdentity } from ${JSON.stringify("./" + main.replace(/^\.\//, ""))};
export class IdentityDO extends BaseIdentity {
	constructor(ctx, env) {
		const bucket = new Proxy(env.BUCKET, { get(target, key) {
			if (key === "head") return async (name) => {
				if (name === "mailboxes/alias@example.com.json" && await target.head("fixture/deny-legacy-alias-head")) {
					throw new Error("Fixture R2 unavailable during alias import");
				}
				return target.head(name);
			};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		} });
		super(ctx, { ...env, BUCKET: bucket });
	}
}
export class MailboxDO extends BaseMailbox {
	reserveSend(plan) {
		return super.reserveSend(typeof plan==="string"?{requestId:plan,user:"fixture",selected:"primary",data:{subject:"Fixture"}}:plan);
	}
	async tick(){
		this.ctx.storage.sql.exec("UPDATE outbox SET due=? WHERE due IS NOT NULL",Date.now()-10);
		this.ctx.storage.sql.exec("UPDATE emails SET wake_at=? WHERE wake_at IS NOT NULL",Date.now()-10);
		await super.alarm();
	}
	jobs(){return this.ctx.storage.sql.exec("SELECT state,attempts,receipt,due FROM outbox ORDER BY rowid").toArray();}
	seedUsage(count, age=0) {
		for(let i=0;i<count;i++) this.ctx.storage.sql.exec("INSERT INTO send_attempts (id,started_at,active) VALUES(?,?,0)",crypto.randomUUID(),Date.now()-age);
	}
	effectRows(){return this.ctx.storage.sql.exec("SELECT token,provider_id,result FROM rule_effects").toArray();}
	damageRules() { this.ctx.storage.sql.exec("INSERT OR REPLACE INTO postmaster VALUES(1, 'invalid')"); }
	constructor(ctx, env) {
		const bucket = new Proxy(env.BUCKET, { get(target, key) {
			if (key === "delete") return async (names) => {
				if (typeof names === "string" && names.startsWith("mailboxes/") && await target.head("fixture/deny-mailbox-delete")) {
					throw new Error("Fixture registry delete unavailable");
				}
				return target.delete(names);
			};
			if (key === "get") return async (name,options) => {
				if(name.endsWith("/body") && await target.head("fixture/pause-body")){
					await target.put("fixture/reading-body","yes");
					const until=Date.now()+15000;
					while(await target.head("fixture/pause-body") && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,25));
				}
				if (name.endsWith("/body") && await target.head("fixture/deny-body-read")) throw new Error("Fixture body unavailable");
				return target.get(name,options);
			};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		} });
		super(ctx, { ...env, BUCKET: bucket,EMAIL:{async send(message){
			await env.BUCKET.put("calls/"+crypto.randomUUID(),JSON.stringify(message));
			const mode=await (await env.BUCKET.get("fixture/alarm-mode"))?.text();
			if(mode==="hold"){
				const deadline=Date.now()+20000;
				while(!await env.BUCKET.head("fixture/go") && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,50));
			}
			if(mode==="lost") throw new Error("Lost");
			if(mode==="rate") throw Object.assign(new Error("Busy"),{code:"E_RATE_LIMIT_EXCEEDED"});
			if(mode==="reject") throw Object.assign(new Error("Denied"),{code:"E_RECIPIENT_PLAN_RESTRICTED"});
			return {messageId:"accepted@example.net"};
		}} });
	}
}
export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (request.headers.has("x-fixture-delay-read")) {
			const bucket = env.BUCKET;
			env = { ...env, BUCKET: new Proxy(bucket, { get(target, key) {
				if (key === "get") return async (name) => {
					const value = await target.get(name);
					await target.put("fixture/reading", "yes");
					for (let n = 0; n < 200 && !await target.head("fixture/continue"); n++) await new Promise(resolve => setTimeout(resolve, 10));
					return value;
				};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			} }) };
		}
		const mode = request.headers.get("x-fixture-send");
		const unavailable = request.headers.get("x-fixture-unavailable-mailbox");
		if (unavailable) {
			const namespace = env.MAILBOX;
			const id = namespace.idFromName(unavailable).toString();
			env = { ...env, MAILBOX: {
				idFromName: (name) => namespace.idFromName(name),
				get: (key) => key.toString() === id ? { async applyBulk() { throw new Error("Mailbox fixture unavailable"); } } : namespace.get(key),
			} };
		}
		if (mode) {
			const binding = env.EMAIL;
			env = { ...env, EMAIL: { async send(message) {
				if (mode === "simulate") {
					const result = await binding.send(message);
					return result || { messageId: crypto.randomUUID() + "@simulator.example.test" };
				}
				if (mode === "no-receipt") return undefined;
				const tag = request.headers.get("x-fixture-attempt") || "unnamed";
				await env.BUCKET.put("fixture/" + tag + "/" + crypto.randomUUID(), JSON.stringify(message));
				if (mode === "hold") {
					while (!(await env.BUCKET.head("fixture/release-" + tag))) await new Promise(resolve => setTimeout(resolve, 20));
				}
				if (mode === "reject") throw Object.assign(new Error("Denied"), { code: "E_RECIPIENT_PLAN_RESTRICTED" });
				if (mode === "unknown") throw new Error("Connection lost");
				return { messageId: "fixture-" + tag + "@example.net" };
			} } };
		}
		if (url.pathname === "/__receive") {
			const bytes = await request.arrayBuffer();
			const deferred = [];
			let rejected;
			await worker.email({
				from: request.headers.get("x-fixture-from") || "",
				to: request.headers.get("x-fixture-recipient") || "",
				raw: new Blob([bytes]).stream(),
				rawSize: bytes.byteLength,
				setReject(message) { rejected = message; },
			}, env, {waitUntil(task) { deferred.push(task); }});
			await Promise.all(deferred);
			return rejected ? new Response(rejected, { status: 422 }) : new Response(null, { status: 204 });
		}
		if (request.headers.get("x-fixture-r2") === "fail") {
			const bucket = env.BUCKET;
			let writes = 0;
			env = { ...env, BUCKET: new Proxy(bucket, { get(target, key) {
				if (key === "put") return async (...args) => {
					if (args[0].startsWith("attachments/") && ++writes === 2) throw new Error("Fixture write failure");
					return target.put(...args);
				};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			} }) };
		}
		return worker.fetch(request, env, ctx);
	},
};`;
	const worker = new Miniflare(convertV4MiniflareOptions({
		name: "agentless-fixture", host: "127.0.0.1", port: 0,
		unsafeLocalExplorer: false,
		telemetry: { enabled: false },
		modulesRoot: directory,
		modules: [
			{ type: "ESModule", path: path.join(directory, "fixture.mjs"), contents: wrapper },
			...files.map((file) => ({ type: "ESModule", path: path.join(directory, file), contents: readFileSync(path.join(directory, file), "utf8") })),
		],
		compatibilityDate: compatibility_date, compatibilityFlags: compatibility_flags,
		bindings: { ...vars, ...(automation ? {AUTO_REPLIES:"true",FORWARD_RECIPIENTS:"copy@example.net"}:{}), SOURCE_URL: sourceUrl, POLICY_AUD: missingAccess ? "" : audience, TEAM_DOMAIN: missingAccess ? "" : issuer, ...(missingAccess ? {LOCAL_AUTH:"1"} : {}), BOOTSTRAP_ADMIN_SUB: bootstrapSubject,
			EMAIL_ALIASES: { "alias@example.com": "one@example.com" } },
		durableObjects: { MAILBOX: { className: "MailboxDO", useSQLite: true }, IDENTITY: { className: "IdentityDO", useSQLite: true } },
		r2Buckets: ["BUCKET"], email: { send_email: [{ name: "EMAIL" }] },
		assets: { directory: path.join(build, "client"), routerConfig: { has_user_worker: true } },
		outboundService: (request) => request.url === issuer + "/cdn-cgi/access/certs"
			? Response.json(jwks) : new Response("External requests blocked in the fixture", { status: 502 }),
		...(legacyDirectory ? { resourcePersistencePath: legacyDirectory } : {}),
	}));
	const origin = (await worker.ready).origin;
	const namespace = await worker.getDurableObjectNamespace("MAILBOX");
	const auth = { "cf-access-jwt-assertion": token() };
	return {
		origin, auth, token, bucket: await worker.getR2Bucket("BUCKET"),
		mailbox(address) { return namespace.get(namespace.idFromName(address)); },
		async request(url, { authHeaders = auth, json, body, headers, method = "GET" } = {}) {
			if (!explicitOwners && url === "/api/v1/mailboxes" && method === "POST" && json && !("ownerId" in json)) {
				const response = await fetch(origin + "/api/v1/session", { headers: authHeaders });
				if (response.ok) json = { ...json, ownerId: (await response.json()).id };
			}
			return fetch(origin + url, {
				method, headers: { ...authHeaders, ...headers, ...(json === undefined ? {} : { "Content-Type": "application/json" }) },
				body: json === undefined ? body : JSON.stringify(json),
			});
		},
		async close() {
			await worker.dispose();
		},
	};
}

export const mailboxUrl = (address) => "/api/v1/mailboxes/" + encodeURIComponent(address);
export const file = (filename, text = "attachment bytes") => ({
	filename, content: Buffer.from(text).toString("base64"), type: "text/plain", disposition: "attachment",
});

export function mime({ to = "one@example.com", id = "first@example.net", subject = "Example", references, attachment = true, html = "<p>Example body</p>" } = {}) {
	const lines = [
		"From: Sender <sender@example.net>", "To: " + to, "Subject: " + subject, "Message-ID: <" + id + ">",
		...(references ? ["In-Reply-To: <" + references + ">", "References: <" + references + ">"] : []),
		"X-Fixture-Folded: first", "\tsecond", "MIME-Version: 1.0",
	];
	if (attachment) lines.push('Content-Type: multipart/mixed; boundary="fixture-boundary"', "", "--fixture-boundary");
	lines.push("Content-Type: text/html; charset=utf-8", "", html);
	if (attachment) lines.push("--fixture-boundary", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="example.txt"',
		"Content-Transfer-Encoding: base64", "", Buffer.from("fixture bytes").toString("base64"), "--fixture-boundary--");
	return Buffer.from([...lines, ""].join("\r\n"));
}
