import {
	mkdirSync,
	cpSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	symlinkSync,
	unlinkSync,
	realpathSync,
	lstatSync,
	readdirSync,
	rmdirSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { setDefaultResultOrder } from "node:dns";

setDefaultResultOrder("ipv4first");
const dir = mkdtempSync(join(tmpdir(), "inbox-startup-"));
const deps = join(dir, "node_modules");
const vars = join(dir, ".dev.vars");
const vite = resolve("node_modules/vite/bin/vite.js");
const { chromium } = await import(pathToFileURL(process.env.AGENTLESS_PLAYWRIGHT_MODULE));

async function boot(config, expected, interactive = false) {
	if (config) writeFileSync(vars, config);
	const child = spawn(process.execPath, [vite, "--mode", "test", "--host", "127.0.0.1", "--port", "52381"], {
		cwd: dir,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
	});
	const exit = once(child, "exit");
	let log = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (log += chunk));
	try {
		let url;
		for (let i = 0; i < 600 && child.exitCode === null; i++) {
			url = log.replace(/\x1b\[[0-9;]*m/g, "").match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
			if (url) break;
			await delay(200);
		}
		if (!url) throw Error("Dev server did not start: " + log.slice(-900));
		for (const host of ["127.0.0.1", "localhost"]) {
			const base = url.replace("127.0.0.1", host);
			const session = await fetch(base + "api/v1/session");
			const doc = await fetch(base);
			const page = await doc.text();
			console.log(host, session.status, doc.status);
			assert.equal(session.status, expected);
			assert.equal(doc.status, expected);
			if (expected === 500) {
				assert.equal((await session.json()).error, "The service is temporarily unavailable.");
				assert.match(page, /application could not start/i);
				assert.doesNotMatch(page, /TEAM_DOMAIN|POLICY_AUD/);
				assert.ok(log.includes("access-configuration"));
				assert.ok(log.includes("TEAM_DOMAIN"));
			} else assert.equal((await session.json()).admin, true);
		}
		if (!interactive) return;
		const browser = await chromium.launch({ executablePath: process.env.AGENTLESS_BROWSER, headless: true });
		try {
			const tab = await browser.newPage();
			const heading = tab.getByRole("heading", { name: "Mailboxes", exact: true });
			await tab.goto(url, { timeout: 90000 });
			await heading.waitFor({ timeout: 90000 });
			await tab.reload();
			await heading.waitFor();
			const css = join(dir, "app/index.css");
			const original = readFileSync(css, "utf8");
			writeFileSync(css, original + "\n:root { --startup-check: ready; }\n");
			await tab.waitForFunction(
				() => getComputedStyle(document.documentElement).getPropertyValue("--startup-check").trim() === "ready",
			);
			writeFileSync(css, original);
			await tab.waitForFunction(
				() => !getComputedStyle(document.documentElement).getPropertyValue("--startup-check"),
			);
			await heading.waitFor();
			console.log("Edge reload and CSS HMR OK");
		} finally {
			await browser.close();
		}
		if (process.env.FIREFOX) {
			const shot = join(dir, "firefox.png");
			const profile = join(dir, "firefox");
			mkdirSync(profile);
			const ff = spawn(
				process.env.FIREFOX,
				["-headless", "-no-remote", "-profile", profile, "-screenshot", shot, url],
				{ windowsHide: true, stdio: "ignore" },
			);
			const timer = setTimeout(() => ff.kill(), 60000);
			try {
				await once(ff, "exit");
				assert.ok(existsSync(shot));
				cpSync(shot, join(tmpdir(), "post2-firefox.png"));
			} finally {
				clearTimeout(timer);
			}
		}
	} finally {
		if (child.exitCode === null) child.kill();
		await exit;
	}
}
try {
	for (const item of [
		"app",
		"shared",
		"workers",
		"public",
		"package.json",
		"vite.config.ts",
		"react-router.config.ts",
		"tsconfig.json",
		"tsconfig.cloudflare.json",
		"tsconfig.node.json",
		"wrangler.jsonc",
		"LICENSE",
		"NOTICE",
		"LICENSES",
	])
		cpSync(item, join(dir, item), { recursive: true });
	symlinkSync(resolve("node_modules"), deps, "junction");
	const config = join(dir, "vite.config.ts");
	writeFileSync(
		config,
		readFileSync(config, "utf8").replace("  resolve: {", "  cacheDir: '.test-cache',\n  resolve: {"),
	);
	await boot("", 500);
	{
		await boot("TEAM_DOMAIN=http://bad.invalid\nPOLICY_AUD=fixture", 500);
		const local = "LOCAL_AUTH=1\nBOOTSTRAP_ADMIN_SUB=local\n";
		await boot(local, 200, true);
		await boot(local, 200);
	}
} finally {
	if (existsSync(deps)) unlinkSync(deps);
	await delay(1000);
	clean(dir);
}

function clean(root) {
	if (
		dirname(root) !== tmpdir() ||
		!/^inbox-startup-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
		realpathSync(root) !== root
	)
		throw Error("Unexpected fixture directory");
	function remove(path) {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) throw Error("Unexpected link");
		if (stat.isDirectory()) {
			for (const file of readdirSync(path)) remove(join(path, file));
			rmdirSync(path);
		} else unlinkSync(path);
	}
	remove(root);
}
