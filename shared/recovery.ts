import metadata from "../package.json";

export const appName = metadata.cloudflare.label;
export const revision = metadata.version.replace(/^0\.0\./, "v");
export const preferenceKey = "agentless-preferences";
export const systemThemeQuery = "(prefers-color-scheme: dark)";

export const initialAppearance = `(() => {
	let prefs = {};
	try { prefs = JSON.parse(localStorage.getItem(${JSON.stringify(preferenceKey)}) || "{}") || {}; } catch {}
	const root = document.documentElement;
	root.dataset.mode = prefs.theme === "dark" || prefs.theme !== "light" && matchMedia(${JSON.stringify(systemThemeQuery)}).matches ? "dark" : "light";
	root.dataset.density = prefs.density === "compact" || prefs.density === "comfortable" ? prefs.density : "default";
	root.dataset.snippets = String(prefs.snippets !== false);
})()`;

export const recoveryStyles = `
html { color-scheme: light dark; }
html[data-mode=light] { color-scheme: light; }
html[data-mode=dark] { color-scheme: dark; }
.qod-recovery { background: light-dark(#fafafa,#171717); color: light-dark(#1c1c1c,#f5f5f5); display: grid; min-height: 100vh; place-items: center; padding: 1.5rem; box-sizing: border-box; font: 1rem system-ui,sans-serif; }
.qod-recovery[hidden] { display: none; }
.qod-recovery section { width: min(100%,28rem); }
.qod-recovery h1 { font-size: 1.4rem; margin: 1rem 0; }
.qod-recovery a { color: light-dark(#164eca,#9ec5ff); }
.qod-recovery nav { display: flex; flex-wrap: wrap; gap: 1rem; margin-block: 1.25rem; }
.qod-recovery small { overflow-wrap: anywhere; }
.qod-recovery pre { max-height: 30vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
body[data-app-failed] > :not(#bootstrap-recovery) { display: none !important; }
`;

export function diagnosticId(value: unknown) {
	return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value) ? value : crypto.randomUUID();
}

export function recoveryDocument(id: string, kind: "fatal" | "expired" | "signin" | "denied" = "fatal") {
	const title = { fatal: "The application could not start", expired: "Your session expired", signin: "Sign in to continue", denied: "Access denied" }[kind];
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
	<title>${appName}</title><script>${initialAppearance}</script><style>body{margin:0}${recoveryStyles}</style></head>
	<body><main class="qod-recovery"><section><strong>${appName}</strong><h1>${title}</h1>
	<nav>${kind === "denied" ? "" : '<a href="">Reload</a>'}<a href="/">Go to mailboxes</a></nav><small>${revision} - ${diagnosticId(id)}</small></section></main></body></html>`;
}
