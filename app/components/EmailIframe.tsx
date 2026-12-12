// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import DOMPurify from "dompurify";
import { useResolvedTheme } from "~/hooks/usePreferences";
import { keepMessageAppearance } from "~/lib/message-appearance";
import api from "~/services/api";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

interface EmailIframeProps {
	body: string;
	inlineImageUrls?: [string, string][];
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
	const inlinePaths = JSON.stringify(inlineImageUrls);
	const [frame, setFrame] = useState<{ id: string; html: string; remote: boolean; images: string[] }>();
	const [loadedFrame, setLoadedFrame] = useState<string>();
	const [measurement, setMeasurement] = useState<{ id: string; height: number }>();
	const theme = useResolvedTheme();
	const sendTheme = useCallback(() => {
		if (frame) iframeRef.current?.contentWindow?.postMessage({ kind: "mail-theme", id: frame.id, theme }, "*");
	}, [frame, theme]);
	useEffect(sendTheme, [sendTheme]);
	useEffect(() => {
		if (!frame?.images.length || frame.id !== loadedFrame) return;
		const target = iframeRef.current?.contentWindow;
		if (!target) return;
		const controller = new AbortController();
		async function loadImages(images: string[], id: string) {
			for (let start = 0; start < images.length && !controller.signal.aborted; start += 4) {
				await Promise.all(images.slice(start, start + 4).map(async (path, offset) => {
					const image = await api.getInlineImage(path, controller.signal).catch(() => undefined);
					if (!controller.signal.aborted && image && /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(image.type)) {
						target?.postMessage({ kind: "mail-cid", id, part: start + offset, image }, "*");
					}
				}));
			}
		}
		void loadImages(frame.images, frame.id);
		return () => controller.abort();
	}, [frame, loadedFrame]);

	useEffect(() => {
		if (!frame) return;
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== "null" || event.source !== iframeRef.current?.contentWindow) return;
			const data = event.data;
			if (!data || typeof data !== "object" || data.kind !== "mail-height" || data.id !== frame.id
				|| !Number.isSafeInteger(data.height) || data.height < 1) return;
			const height = Math.min(16000, Math.max(64, data.height));
			setMeasurement((old) => old?.id === frame.id && old.height === height ? old : { id: frame.id, height });
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frame]);

	useLayoutEffect(() => {
		const clean = DOMPurify.sanitize(body, {
			USE_PROFILES: { html: true },
			FORBID_TAGS: ["style", "form", "input", "button", "iframe", "video", "audio", "source", "picture", "embed", "object", "link", "meta", "base"],
			FORBID_ATTR: ["srcset", "background", "poster", "srcdoc", "ping", "formaction", "data-inline-part"],
			RETURN_DOM: true,
			WHOLE_DOCUMENT: true,
		});
		const content = (clean as HTMLElement).querySelector("body");
		if (!content) return;
		let authoredColors = keepMessageAppearance(content);
		for (const element of content.querySelectorAll("[style], [color], [bgcolor], [text]")) {
			authoredColors = keepMessageAppearance(element) || authoredColors;
		}
		const allowed = new Map<string, string>(JSON.parse(inlinePaths));
		const images: string[] = [];
		let remote = false;
		for (const image of content.querySelectorAll("img")) {
			const src = image.getAttribute("src") || "";
			let inline: string | undefined;
			if (/^cid:/i.test(src)) {
				try { inline = allowed.get(decodeURIComponent(src.slice(4)).replace(/^<|>$/g, "").toLowerCase()); }
				catch {}
			}
			if (inline) {
				let part = images.indexOf(inline);
				if (part === -1) part = images.push(inline) - 1;
				image.dataset.inlinePart = String(part);
				image.removeAttribute("src");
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
		const imageSources = ["data:", ...(images.length ? ["blob:"] : []),
			...(allowedBody === body ? ["https:", "http:"] : [])].join(" ");

		const padding = inThread ? "0" : "24px";
		const initialMode = !authoredColors && document.documentElement.dataset.mode === "dark" ? "dark" : "light";
		const id = crypto.randomUUID();
		const script = `<script nonce="${id}">
			const root = document.getElementById("message-body");
			const report = () => {
				const height = Math.ceil(root.getBoundingClientRect().height);
				if (root.offsetWidth && height > 0) parent.postMessage({ kind: "mail-height", id: "${id}", height }, ${JSON.stringify(location.origin)});
			};
			new ResizeObserver(report).observe(root);
			addEventListener("load", report, { once: true });
			addEventListener("resize", report);
			requestAnimationFrame(report);
			addEventListener("message", (event) => {
				if (event.source !== parent || event.origin !== ${JSON.stringify(location.origin)}) return;
				const data = event.data;
				if (data?.id !== "${id}") return;
				if (data.kind === "mail-cid" && Number.isSafeInteger(data.part) && data.part >= 0 && data.part < ${images.length} && data.image instanceof Blob) {
					const url = URL.createObjectURL(data.image);
					for (const image of root.querySelectorAll('img[data-inline-part="' + data.part + '"]')) image.src = url;
				}
				${authoredColors ? "" : `if (data.kind === "mail-theme" && (data.theme === "dark" || data.theme === "light")) {
					document.documentElement.dataset.mode = data.theme;
				}`}
			});
		<\/script>`;
		const html = `<!DOCTYPE html>
<html data-mode="${initialMode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imageSources}; script-src 'nonce-${id}';">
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
	overflow-y: auto;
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
<body>${wrapper.outerHTML}${script}</body>
</html>`;
		setFrame({ id, html, remote, images });
	}, [body, inThread, allowedBody, inlinePaths]);

	return (
		<div>
			{frame?.remote && allowedBody !== body && (
				<div className="px-4 py-2">
					<Button variant="secondary" size="sm" onClick={() => setAllowedBody(body)}>Load external images</Button>
				</div>
			)}
			{frame && <iframe
				key={frame.id}
				srcDoc={frame.html}
				ref={iframeRef}
				className="block w-full border-0"
				onLoad={() => { sendTheme(); setLoadedFrame(frame.id); }}
				style={{ height: measurement?.id === frame.id ? measurement.height : 144 }}
				sandbox="allow-scripts allow-popups"
				title="Email content"
			/>}
		</div>
	);
}
