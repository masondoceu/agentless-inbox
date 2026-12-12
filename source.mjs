import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const files = readFileSync("source-files.txt", "utf8").trim().split(/\r?\n/);
for (const file of files) {
	if (
		!/^(?:[\w.-]+\/)*[\w.-]+$/.test(file) ||
		file
			.split("/")
			.some((p) => p.startsWith(".") && ![".dev.vars.example", ".gitignore", ".gitattributes"].includes(p)) ||
		realpathSync(file) !== resolve(file) ||
		!lstatSync(file).isFile()
	)
		throw new Error("Review source-files.txt");
}
const hash = createHash("sha256").update(readFileSync("wrangler.jsonc", "utf8").replaceAll("\r\n", "\n")).digest("hex");
if (hash !== "df8caad23df771578190f4e4105d47586c1e6054338684f26bf1019b1209b1ce")
	throw new Error("Use the reviewed wrangler.jsonc template in the source tree");
const archive = "agentless-inbox-" + JSON.parse(readFileSync("package.json")).version + ".tar.gz";
if (existsSync(archive)) throw new Error("Archive already exists");
execFileSync("tar", ["-czf", archive, ...files], { stdio: "inherit" });
console.log(archive);
