import { create } from "zustand";
import { useSyncExternalStore } from "react";

import { preferenceKey, systemThemeQuery } from "shared/recovery";
import { userStorageKey } from "~/lib/session";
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
		const privatePrefs = JSON.parse(localStorage.getItem(userStorageKey(preferenceKey)) || "{}") as Partial<Preferences>;
		for (const key of ["snippets", "autoRefresh", "shortcuts"] as const) {
			if (typeof saved[key] === "boolean") result[key] = saved[key];
		}
		for (const key of ["indicators", "desktop", "sound", "previews"] as const) {
			if (typeof privatePrefs[key] === "boolean") result[key] = privatePrefs[key];
		}
		if (saved.theme === "light" || saved.theme === "dark") result.theme = saved.theme;
		if (saved.density === "compact" || saved.density === "comfortable") result.density = saved.density;
		if (saved.interval && pollIntervals.includes(saved.interval)) result.interval = saved.interval;
		if (Array.isArray(privatePrefs.muted)) result.muted = privatePrefs.muted.filter((id) => typeof id === "string");
		if (typeof saved.listRatio === "number" && saved.listRatio > 0 && saved.listRatio < 1) result.listRatio = saved.listRatio;
		return result;
	} catch {
		return defaults;
	}
}

export const usePreferences = create<Preferences>(() => defaults);

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]) {
	usePreferences.setState({ [key]: value } as Pick<Preferences, K>);
	try {
		const { desktop, sound, previews, muted, indicators, ...visual } = usePreferences.getState();
		localStorage.setItem(preferenceKey, JSON.stringify(visual));
		localStorage.setItem(userStorageKey(preferenceKey), JSON.stringify({ desktop, sound, previews, muted, indicators }));
	} catch {}
}

export function syncPreferences() {
	usePreferences.setState(readPreferences());
}

export { preferenceKey, systemThemeQuery } from "shared/recovery";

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
