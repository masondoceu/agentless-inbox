import { Button } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import { notificationPermission, unlockMailSound } from "~/components/MailActivityMonitor";
import { pollIntervals, setPreference, usePreferences } from "~/hooks/usePreferences";
import { useMailboxes } from "~/queries/mailboxes";
import { redirect } from "react-router";

const selectStyle = "rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 text-sm";

function Toggle({ children, checked, onChange, disabled }: {
	children: React.ReactNode; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean;
}) {
	return <label className="flex items-center gap-2 text-sm">
		<input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
		{children}
	</label>;
}

export function loader() { return redirect("/settings"); }

export default function PreferencesRoute() { return null; }

import { userStorageKey } from "~/lib/session";
import { undoSeconds } from "~/components/TimePicker";

export function PreferencesSettings() {
	const [undo,setUndo]=useState<number | null>(null);
	useEffect(()=>setUndo(undoSeconds()||0),[]);
	const prefs = usePreferences();
	const { data: mailboxes = [] } = useMailboxes();
	const [permission, setPermission] = useState<ReturnType<typeof notificationPermission> | null>(null);
	useEffect(() => {
		const sync = () => setPermission(notificationPermission());
		sync();
		window.addEventListener("focus", sync);
		return () => window.removeEventListener("focus", sync);
	}, []);
	async function toggleDesktop(enabled: boolean) {
		if (!enabled) { setPreference("desktop", false); return; }
		let result: ReturnType<typeof notificationPermission> = notificationPermission();
		if (result === "default") {
			try { result = await Notification.requestPermission(); } catch { result = "unavailable"; }
		}
		setPermission(result);
		setPreference("desktop", result === "granted");
	}
	const sheet = "space-y-3 rounded-lg border border-kumo-line bg-kumo-base p-4 sm:p-5";
	return <div className="space-y-5">
				<h1 className="text-lg font-semibold">Preferences</h1>
				<section className={sheet}>
					<h2 className="text-sm font-medium">Appearance</h2>
					<label className="flex items-center justify-between gap-2 text-sm">Theme
						<select className={selectStyle} value={prefs.theme} onChange={(event) => setPreference("theme", event.target.value as typeof prefs.theme)}>
							<option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
						</select>
					</label>
					<label className="flex items-center justify-between gap-2 text-sm">List density
						<select className={selectStyle} value={prefs.density} onChange={(event) => setPreference("density", event.target.value as typeof prefs.density)}>
							<option value="comfortable">Comfortable</option><option value="default">Default</option><option value="compact">Compact</option>
						</select>
					</label>
					<Toggle checked={prefs.snippets} onChange={(value) => setPreference("snippets", value)}>Message snippets</Toggle>
					<Toggle checked={prefs.indicators} onChange={(value) => setPreference("indicators", value)}>Unread count in title and icon</Toggle>
					<Button size="sm" variant="secondary" onClick={() => setPreference("listRatio", null)} disabled={prefs.listRatio === null}>Reset reading pane</Button>
				</section>
				<section className={sheet}>
					<h2 className="text-sm font-medium">Updates</h2>
					<Toggle checked={prefs.autoRefresh} onChange={(value) => setPreference("autoRefresh", value)}>Automatic updates</Toggle>
					<label className="flex items-center justify-between gap-2 text-sm">Refresh interval
						<select className={selectStyle} disabled={!prefs.autoRefresh} value={prefs.interval}
							onChange={(event) => setPreference("interval", Number(event.target.value) as typeof prefs.interval)}>
							{pollIntervals.map((seconds) => <option key={seconds} value={seconds}>{seconds} seconds</option>)}
						</select>
					</label>
				</section>
				<section className={sheet}>
					<h2 className="text-sm font-medium">Notifications</h2>
					<Toggle checked={permission === "granted" && prefs.desktop} onChange={toggleDesktop}
						disabled={!permission || permission === "unavailable" || permission === "denied"}>Desktop notifications</Toggle>
					{permission === "denied" && <p role="status" className="text-sm text-kumo-subtle">Blocked by the browser</p>}
					{permission === "unavailable" && <p role="status" className="text-sm text-kumo-subtle">Desktop notifications unavailable</p>}
					<Toggle checked={prefs.sound} onChange={(value) => { if (value) unlockMailSound(); setPreference("sound", value); }}>Sound</Toggle>
					<Toggle checked={prefs.previews} onChange={(value) => setPreference("previews", value)}>Subject and message preview</Toggle>
					{mailboxes.length > 0 && <fieldset className="space-y-2 border-t border-kumo-line pt-2">
						<legend className="text-sm font-medium">Mailboxes</legend>
						{mailboxes.map(({ id, email }) => <Toggle key={id} checked={!prefs.muted.includes(id)}
							onChange={(value) => setPreference("muted", value ? prefs.muted.filter((item) => item !== id) : [...prefs.muted, id])}>
							<span className="break-all">{email}</span>
						</Toggle>)}
					</fieldset>}
				</section>
				<section className={sheet}>
					<h2 className="text-sm font-medium">Keyboard</h2>
					<Toggle checked={prefs.shortcuts} onChange={(value) => setPreference("shortcuts", value)}>Single-key shortcuts</Toggle>
					<details className="text-sm">
						<summary className="cursor-pointer">Keyboard shortcuts</summary>
						<dl className="mt-2 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
							{[["Compose", "C"], ["Reply", "R"], ["Reply all", "A"], ["Forward", "F"], ["Archive", "E"],
								["Next / previous message", "J / K"], ["Select message", "X"], ["Star", "S"], ["Search", "/"],
								["Move to Trash", "Delete"], ["Close", "Esc"], ["Send", "Ctrl / ⌘ + Enter"]].map(([label, key]) =>
								<div key={key} className="contents"><dt>{label}</dt><dd><kbd className="text-kumo-subtle">{key}</kbd></dd></div>)}
						</dl>
					</details>
				</section>
		<section className={sheet}>
					<h2 className="text-sm font-medium">Compose and reply</h2>
					<label className="flex items-center justify-between gap-2 text-sm">Undo Send
						<select className={selectStyle} disabled={undo===null} value={undo??0} onChange={e=>{
							localStorage.setItem(userStorageKey("undo-send"),e.target.value);
							setUndo(Number(e.target.value));
						}}>{[0,5,10,20,30].map(n=><option key={n} value={n}>{n?n+" seconds":"Off"}</option>)}</select>
					</label>
				</section>
	</div>;
}
