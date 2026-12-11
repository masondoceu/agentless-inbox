// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import DOMPurify from "dompurify";
import { useResolvedTheme } from "~/hooks/usePreferences";
import { keepMessageAppearance } from "~/lib/message-appearance";
import { useCallback, useEffect, useRef, useState } from "react";

interface EmailIframeProps {
	body: string;
	inlineImageUrls?: string[];
	/** Thread messages are already padded by the conversation */
	inThread?: boolean;
}

/**
 * Renders email HTML inside a sandboxed iframe.
 *
 * Security model:
 * - DOMPurify sanitises the HTML before injection.
 * - The iframe sandbox does NOT include `allow-same-origin`, so even if
 *   DOMPurify has a bypass the attacker's code runs in an opaque origin
 *   with no access to the parent page's cookies, DOM, or API.
 * - Because the iframe is cross-origin we cannot read `contentDocument`
 *   for auto-sizing. Instead, the injected HTML includes a tiny inline
 *   script that posts its body height to the parent via `postMessage`.
 *   The `allow-scripts` flag is required for this, but scripts inside
 *   the opaque-origin sandbox cannot access anything useful.
 * - A strict CSP meta tag blocks external resource loads inside the
 *   iframe as a defense-in-depth layer.
 */
export default function EmailIframe({ body, inThread, inlineImageUrls = [] }: EmailIframeProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [allowedBody, setAllowedBody] = useState<string>();
	const [hasExternal, setHasExternal] = useState(false);
	const inlinePaths = inlineImageUrls.join("\n");
	const [height, setHeight] = useState(100);
	const theme = useResolvedTheme();
	const sendTheme = useCallback(() => {
		iframeRef.current?.contentWindow?.postMessage({ __emailTheme: theme }, "*");
	}, [theme]);
	useEffect(sendTheme, [sendTheme]);

	// Listen for height reports from the sandboxed iframe
	const handleMessage = useCallback(
		(event: MessageEvent) => {
			// Only accept messages from our own iframe
			if (event.source !== iframeRef.current?.contentWindow) return;
			if (
				event.data &&
				typeof event.data === "object" &&
				event.data.__emailIframeHeight &&
				typeof event.data.height === "number" &&
				Number.isFinite(event.data.height) &&
				event.data.height > 0
			) {
				setHeight(event.data.height);
			}
		},
		[],
	);

	useEffect(() => {
		window.addEventListener("message", handleMessage);
		return () => window.removeEventListener("message", handleMessage);
	}, [handleMessage]);

	useEffect(() => {
		const iframe = iframeRef.current;
		if (!iframe) return;

		const clean = DOMPurify.sanitize(body, {
			USE_PROFILES: { html: true },
			FORBID_TAGS: ["style", "form", "input", "button", "iframe", "video", "audio", "source", "picture", "embed", "object", "link", "meta", "base"],
			FORBID_ATTR: ["srcset", "background", "poster", "srcdoc", "ping", "formaction"],
			RETURN_DOM: true,
			WHOLE_DOCUMENT: true,
		});
		const content = (clean as HTMLElement).querySelector("body");
		if (!content) return;
		let authoredColors = keepMessageAppearance(content);
		for (const element of content.querySelectorAll("[style], [color], [bgcolor], [text]")) {
			authoredColors = keepMessageAppearance(element) || authoredColors;
		}
		const allowed = new Set(inlinePaths.split("\n").filter(Boolean));
		let remote = false;
		for (const image of content.querySelectorAll("img")) {
			const src = image.getAttribute("src") || "";
			if (allowed.has(src)) {
				image.src = new URL(src, window.location.origin).href;
				continue;
			}
			if (/^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,/i.test(src)) continue;
			if (/^(https?:)?\/\//i.test(src)) {
				try {
					const url = new URL(src, window.location.href);
					if (url.origin !== window.location.origin && !url.username && !url.password) {
						remote = true;
						if (allowedBody === body) {
							image.src = url.href;
							continue;
						}
					}
				} catch {
					image.removeAttribute("src");
				}
			}
			image.removeAttribute("src");
		}
		for (const link of content.querySelectorAll("a")) {
			const href = link.getAttribute("href") || "";
			if (!/^(https?:\/\/|mailto:)/i.test(href)) link.removeAttribute("href");
			link.target = "_blank";
			link.rel = "noopener noreferrer";
		}
		setHasExternal(remote);
		const wrapper = content.ownerDocument.createElement("main");
		wrapper.id = "message-body";
		for (const name of ["style", "bgcolor", "text"]) {
			const value = content.getAttribute(name);
			if (value && (name === "style" || CSS.supports("color", value) && !/var\s*\(/i.test(value))) {
				if (name === "style") wrapper.setAttribute("style", value);
				else wrapper.style.setProperty(name === "bgcolor" ? "background-color" : "color", value);
			}
		}
		while (content.firstChild) wrapper.appendChild(content.firstChild);
		const imageSources = ["data:", ...(allowed.size ? [window.location.origin] : []),
			...(allowedBody === body ? ["https:", "http:"] : [])].join(" ");

		const padding = inThread ? "0" : "24px";
		const initialMode = !authoredColors && document.documentElement.dataset.mode === "dark" ? "dark" : "light";
		const heightScript = `<script>
			const body = document.getElementById("message-body");
			new ResizeObserver(() => {
				const height = Math.ceil(body.getBoundingClientRect().height);
				parent.postMessage({ __emailIframeHeight: true, height: Math.max(1, height) }, "*");
			}).observe(body);
			${authoredColors ? "" : `addEventListener("message", (event) => {
				const mode = event.data?.__emailTheme;
				if (event.source === parent && (mode === "dark" || mode === "light")) {
					document.documentElement.dataset.mode = mode;
				}
			});`}
		<\/script>`;
		// Use srcdoc so the iframe is truly sandboxed (no same-origin access).
		// We can't use doc.write() because that requires allow-same-origin.
		iframe.srcdoc = `<!DOCTYPE html>
<html data-mode="${initialMode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imageSources}; script-src 'unsafe-inline';">
<style>
* { box-sizing: border-box; }
html {
	background: var(--message-background);
	color-scheme: light;
	--message-background: #ffffff;
	--message-text: #1a1a1a;
	--message-link: #2563eb;
	--message-quote: #6b7280;
	--message-code: #f3f4f6;
}
body {
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
	font-size: 14px;
	line-height: 1.6;
	color: var(--message-text);
	background: var(--message-background);
	padding: 0;
	margin: 0;
	word-wrap: break-word;
	overflow-wrap: break-word;
	overflow: hidden;
}
#message-body { display: flow-root; overflow-x: auto; padding: ${padding}; }
a { color: var(--message-link); }
img { max-width: 100%; height: auto; }
blockquote {
	border-left: 3px solid #d1d5db;
	padding-left: 1em;
	margin-left: 0;
	color: var(--message-quote);
}
pre {
	background: var(--message-code);
	padding: 12px;
	border-radius: 6px;
	overflow-x: auto;
	font-size: 13px;
}
table { border-collapse: collapse; max-width: 100%; }
td, th { padding: 4px 8px; }
p { margin: 4px 0; }
h1, h2, h3 { margin: 8px 0 4px; }
ul, ol { padding-left: 20px; margin: 4px 0; }
${authoredColors ? "" : `html[data-mode="dark"] {
		color-scheme: dark;
		--message-background: #18181b;
		--message-text: #f4f4f5;
		--message-link: #93c5fd;
		--message-quote: #a1a1aa;
		--message-code: #27272a;
}`}
</style>
<meta name="referrer" content="no-referrer">
</head>
<body>${wrapper.outerHTML}${heightScript}</body>
</html>`;
	}, [body, inThread, allowedBody, inlinePaths]);

	return (
		<div>
			{hasExternal && allowedBody !== body && (
				<div className="px-4 py-2">
					<Button variant="secondary" size="sm" onClick={() => setAllowedBody(body)}>Load external images</Button>
				</div>
			)}
			<iframe
				ref={iframeRef}
				className="block w-full border-0"
				onLoad={sendTheme}
				style={{ height }}
				sandbox="allow-scripts allow-popups"
				title="Email content"
			/>
		</div>
	);
}
