import { create } from "zustand";
import { useSyncExternalStore } from "react";

export const preferenceKey = "agentless-preferences";
export const defaultListWidth = 380;
export const pollIntervals = [15, 30, 60, 120] as const;

type Preferences = {
	theme: "light" | "dark" | "system";
	density: "comfortable" | "default" | "compact";
	snippets: boolean;
	indicators: boolean;
	autoRefresh: boolean;
	interval: typeof pollIntervals[number];
	desktop: boolean;
	sound: boolean;
	previews: boolean;
	shortcuts: boolean;
	muted: string[];
	listRatio: number | null;
};

const defaults: Preferences = {
	theme: "system", density: "default", snippets: true, indicators: true,
	autoRefresh: true, interval: 30, desktop: false, sound: false, previews: false,
	shortcuts: true, muted: [], listRatio: null,
};

function readPreferences(): Preferences {
	try {
		const saved = JSON.parse(localStorage.getItem(preferenceKey) || "{}") as Partial<Preferences>;
		const result = { ...defaults };
		for (const key of ["snippets", "indicators", "autoRefresh", "desktop", "sound", "previews", "shortcuts"] as const) {
			if (typeof saved[key] === "boolean") result[key] = saved[key];
		}
		if (saved.theme === "light" || saved.theme === "dark") result.theme = saved.theme;
		if (saved.density === "compact" || saved.density === "comfortable") result.density = saved.density;
		if (saved.interval && pollIntervals.includes(saved.interval)) result.interval = saved.interval;
		if (Array.isArray(saved.muted)) result.muted = saved.muted.filter((id) => typeof id === "string");
		if (typeof saved.listRatio === "number" && saved.listRatio > 0 && saved.listRatio < 1) result.listRatio = saved.listRatio;
		return result;
	} catch {
		return defaults;
	}
}

export const usePreferences = create<Preferences>(() => defaults);

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]) {
	usePreferences.setState({ [key]: value } as Pick<Preferences, K>);
	try { localStorage.setItem(preferenceKey, JSON.stringify(usePreferences.getState())); } catch { /* session only */ }
}

export function syncPreferences() {
	usePreferences.setState(readPreferences());
}

export const systemThemeQuery = "(prefers-color-scheme: dark)";

function watchSystemTheme(listener: () => void) {
	const media = matchMedia(systemThemeQuery);
	media.addEventListener("change", listener);
	return () => media.removeEventListener("change", listener);
}

export function useResolvedTheme() {
	const theme = usePreferences((prefs) => prefs.theme);
	const systemDark = useSyncExternalStore(watchSystemTheme, () => matchMedia(systemThemeQuery).matches, () => false);
	return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

export const initialAppearance = `(() => {
	let prefs = {};
	try { prefs = JSON.parse(localStorage.getItem(${JSON.stringify(preferenceKey)}) || "{}") || {}; } catch {}
	const root = document.documentElement;
	root.dataset.mode = prefs.theme === "dark" || prefs.theme !== "light" && matchMedia(${JSON.stringify(systemThemeQuery)}).matches ? "dark" : "light";
	root.dataset.density = prefs.density === "compact" || prefs.density === "comfortable" ? prefs.density : "default";
	root.dataset.snippets = String(prefs.snippets !== false);
})()`;
