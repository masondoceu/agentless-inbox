import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { MailActivity } from "shared/mail-activity";
import { getSnippetText } from "~/lib/utils";
import { queryKeys } from "~/queries/keys";
import api from "~/services/api";
import { preferenceKey, syncPreferences, systemThemeQuery, usePreferences } from "~/hooks/usePreferences";
import { useUIStore } from "~/hooks/useUIStore";

const receiptKey = "agentless-arrival-cursors";
let audio: AudioContext | undefined;

export function unlockMailSound() {
	try {
		audio ??= new AudioContext();
		void audio.resume().catch(() => {});
	} catch {}
}

function playMailSound() {
	if (audio?.state !== "running") return;
	const note = audio.createOscillator();
	const volume = audio.createGain();
	note.type = "sine";
	note.frequency.value = 660;
	volume.gain.value = 0.06;
	volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.24);
	note.connect(volume);
	volume.connect(audio.destination);
	note.start();
	note.stop(audio.currentTime + 0.24);
	note.onended = () => { note.disconnect(); volume.disconnect(); };
}

export function notificationPermission() {
	return typeof Notification === "function" && navigator.locks ? Notification.permission : "unavailable";
}

function notify(state: MailActivity[], openMessage: (box: string, message: string) => void) {
	const process = async () => {
		const cursors = new Map<string, number>(JSON.parse(localStorage.getItem(receiptKey) || "[]"));
		const store = () => localStorage.setItem(receiptKey, JSON.stringify([...cursors]));
		for (const box of state) {
			const before = cursors.get(box.mailboxId);
			if (before !== undefined && before >= box.received) continue;
			const prefs = usePreferences.getState();
			const desktop = prefs.desktop && notificationPermission() === "granted";
			const sound = prefs.sound && audio?.state === "running";
			if (before === undefined || prefs.muted.includes(box.mailboxId) || (!desktop && !sound)) {
				cursors.set(box.mailboxId, box.received);
				store();
				continue;
			}

			const messages = await api.mailArrivals(box.mailboxId, before, box.received, prefs.previews);
			cursors.set(box.mailboxId, box.received);
			store();
			if (!messages.length) continue;
			const current = usePreferences.getState();
			if (current.muted.includes(box.mailboxId)) continue;
			if (sound && current.sound) {
				try { playMailSound(); } catch {}
			}
			if (!desktop || !current.desktop) continue;
			for (const message of messages.slice(0, 3)) {
				try {
					const title = state.length > 1 ? "New mail · " + box.mailboxId : "New mail";
					const notification = new Notification(title, {
						tag: JSON.stringify([box.mailboxId, message.id]), silent: true, icon: "/favicon.svg",
						...(prefs.previews && current.previews ? { body: [message.subject, getSnippetText(message.snippet, 120)].filter(Boolean).join("\n") } : {}),
					});
					notification.onclick = () => { notification.close(); openMessage(box.mailboxId, message.id); };
				} catch {}
			}
		}
	};
	if (navigator.locks) void navigator.locks.request(receiptKey, process).catch(() => {});
}

function updateIndicators(total: number) {
	const appName = "Agentless Inbox";
	const title = document.querySelector("title[data-inbox-title]");
	if (title) title.textContent = total ? `(${total}) ${appName}` : appName;
	const icon = document.querySelector<HTMLLinkElement>("#inbox-icon");
	if (!icon) return;
	const plain = document.querySelector<HTMLLinkElement>("#inbox-icon-fallback");
	icon.href = total ? "data:image/svg+xml," + encodeURIComponent(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="2" y="7" width="26" height="20" rx="4" fill="#374151"/><path d="m4 10 11 9 11-9" fill="none" stroke="#fff" stroke-width="2"/><rect x="10" y="0" width="22" height="15" rx="6" fill="#165dff"/><text x="21" y="11" text-anchor="middle" fill="white" font-size="10" font-family="sans-serif">${total > 99 ? "99+" : total}</text></svg>`,
	) : "/favicon.svg";
	if (plain) plain.rel = total ? "" : "icon";
}

export default function MailActivityMonitor() {
	const qc = useQueryClient();
	const navigate = useNavigate();
	const { theme, density, snippets, autoRefresh, interval, indicators, sound } = usePreferences();
	const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
	const previous = useRef<MailActivity[] | undefined>(undefined);
	const query = useQuery({
		queryKey: queryKeys.activity,
		queryFn: ({ signal }) => api.mailActivity(signal),
		refetchInterval: autoRefresh ? interval * 1000 * (visible ? 1 : 4) : false,
		refetchIntervalInBackground: true,
		refetchOnWindowFocus: autoRefresh ? "always" : false,
		refetchOnReconnect: autoRefresh ? "always" : false,
	});
	const { data, dataUpdatedAt, refetch } = query;

	useEffect(() => {
		syncPreferences();
		const sync = (event: StorageEvent) => { if (!event.key || event.key === preferenceKey) syncPreferences(); };
		const onVisibility = () => setVisible(!document.hidden);
		window.addEventListener("storage", sync);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("storage", sync);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, []);
	useEffect(() => {
		if (!autoRefresh) return;
		const onFocus = () => { if (!document.hidden) void refetch({ cancelRefetch: false }); };
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [autoRefresh, refetch]);

	useEffect(() => {
		const media = matchMedia(systemThemeQuery);
		const apply = () => {
			const selected = usePreferences.getState().theme;
			document.documentElement.dataset.mode = selected === "system" ? (media.matches ? "dark" : "light") : selected;
		};
		apply();
		if (theme !== "system") return;
		media.addEventListener("change", apply);
		return () => media.removeEventListener("change", apply);
	}, [theme]);
	useEffect(() => {
		const appearance = usePreferences.getState();
		document.documentElement.dataset.density = appearance.density;
		document.documentElement.dataset.snippets = String(appearance.snippets);
	}, [density, snippets]);

	useEffect(() => {
		if (!sound) return;
		window.addEventListener("pointerdown", unlockMailSound, { once: true });
		window.addEventListener("keydown", unlockMailSound, { once: true });
		return () => {
			window.removeEventListener("pointerdown", unlockMailSound);
			window.removeEventListener("keydown", unlockMailSound);
		};
	}, [sound]);

	useEffect(() => {
		if (!data) return;
		if (previous.current) {
			const old = new Map(previous.current.map((box) => [box.mailboxId, box.revision]));
			const changed = new Set(data.filter((box) => old.get(box.mailboxId) !== box.revision).map((box) => box.mailboxId));
			const directoryChanged = old.size !== data.length || data.some((box) => !old.has(box.mailboxId));
			if (changed.size || directoryChanged) {
				void qc.invalidateQueries({ predicate: ({ queryKey: [family, mailbox] }) =>
					family === "inboxes" || directoryChanged && family === "mailboxes"
					|| typeof mailbox === "string" && changed.has(mailbox)
					&& ["emails", "folders", "search"].includes(String(family)),
				}, { cancelRefetch: false });
			}
		}
		previous.current = data;
		notify(data, (box, id) => {
			const path = `/mailbox/${encodeURIComponent(box)}/emails/inbox?message=${encodeURIComponent(id)}`;
			const state = useUIStore.getState();
			if (state.isComposing || state.isComposeModalOpen) window.open(path, "_blank", "noopener");
			else { window.focus(); void navigate(path); }
		});
	}, [data, dataUpdatedAt, navigate, qc]);

	useEffect(() => { updateIndicators(indicators ? data?.reduce((total, box) => total + box.unread, 0) || 0 : 0); }, [data, indicators]);

	return null;
}
