import { createRequire } from "node:module";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Miniflare } from "miniflare";

const { MockAgent } = createRequire(createRequire(import.meta.url).resolve("miniflare"))("undici");
const build = fileURLToPath(new URL("../build/", import.meta.url));

export async function startWorker({ legacyDirectory } = {}) {
	const directory = path.join(build, "server");
	const { main, vars, compatibility_date, compatibility_flags } = JSON.parse(readFileSync(path.join(directory, "wrangler.json"), "utf8"));
	const files = readdirSync(directory, { recursive: true }).filter((file) => /\.m?js$/.test(file));
	const audience = "agentless-test";
	const issuer = "https://access.example.test";
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const mock = new MockAgent();
	mock.disableNetConnect();
	mock.get(issuer).intercept({ path: "/cdn-cgi/access/certs" }).reply(200, {
		keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "fixture" }],
	}, { headers: { "Content-Type": "application/json" } }).persist();
	const token = (aud = audience) => {
		const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const claims = encode({ alg: "RS256", kid: "fixture" }) + "." +
			encode({ aud, iss: issuer, exp: Math.floor(Date.now() / 1000) + 600 });
		return claims + "." + sign("RSA-SHA256", Buffer.from(claims), privateKey).toString("base64url");
	};
	const wrapper = `
import worker from ${JSON.stringify("./" + main.replace(/^\.\//, ""))};
export { MailboxDO } from ${JSON.stringify("./" + main.replace(/^\.\//, ""))};
export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname === "/__receive") {
			const bytes = await request.arrayBuffer();
			let rejected;
			await worker.email({
				to: request.headers.get("x-fixture-recipient") || "",
				raw: new Blob([bytes]).stream(),
				rawSize: bytes.byteLength,
				setReject(message) { rejected = message; },
			}, env);
			return rejected ? new Response(rejected, { status: 422 }) : new Response(null, { status: 204 });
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
	const worker = new Miniflare({
		name: "agentless-fixture", host: "127.0.0.1", port: 0,
		modulesRoot: directory,
		modules: [
			{ type: "ESModule", path: path.join(directory, "fixture.mjs"), contents: wrapper },
			...files.map((file) => ({ type: "ESModule", path: path.join(directory, file), contents: readFileSync(path.join(directory, file), "utf8") })),
		],
		compatibilityDate: compatibility_date, compatibilityFlags: compatibility_flags,
		bindings: { ...vars, POLICY_AUD: audience, TEAM_DOMAIN: issuer, EMAIL_ALIASES: { "alias@example.com": "one@example.com" } },
		durableObjects: { MAILBOX: { className: "MailboxDO", useSQLite: true } },
		r2Buckets: ["BUCKET"], email: { send_email: [{ name: "EMAIL" }] },
		assets: { directory: path.join(build, "client"), routerConfig: { has_user_worker: true } },
		fetchMock: mock,
		...(legacyDirectory ? {
			durableObjectsPersist: path.join(legacyDirectory, "sqlite"),
			r2Persist: path.join(legacyDirectory, "r2"),
		} : {}),
	});
	const origin = (await worker.ready).origin;
	const namespace = await worker.getDurableObjectNamespace("MAILBOX");
	const auth = { "cf-access-jwt-assertion": token() };
	return {
		origin, auth, token, bucket: await worker.getR2Bucket("BUCKET"),
		mailbox(address) { return namespace.get(namespace.idFromName(address)); },
		request(url, { authHeaders = auth, json, body, headers, method = "GET" } = {}) {
			return fetch(origin + url, {
				method, headers: { ...authHeaders, ...headers, ...(json === undefined ? {} : { "Content-Type": "application/json" }) },
				body: json === undefined ? body : JSON.stringify(json),
			});
		},
		async close() {
			await worker.dispose();
			await mock.close();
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
