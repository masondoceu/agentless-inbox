import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { usePreferences } from "./usePreferences";
import { useUIStore } from "./useUIStore";

type Actions = Record<string, (() => void) | undefined>;

export function useMailShortcuts(actions: Actions, duringCompose = false) {
	const current = useRef(actions);
	current.current = actions;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
			const target = event.target;
			if (target instanceof HTMLElement) {
				const interactive = target.closest("input,textarea,select,button,a,summary,[contenteditable]:not([contenteditable='false']),[role=combobox],[role=menu],[role=listbox],[role=separator],[role=button]");
				if (interactive && !interactive.hasAttribute("data-mail-row")) return;
			}
			if (document.querySelector("[role=dialog]:not([data-ending-style]),[role=menu]:not([data-ending-style]),[role=listbox]:not([data-ending-style])")) return;
			const ui = useUIStore.getState();
			if (ui.isComposeModalOpen || ui.isComposing && !duringCompose) return;
			const key = event.key.toLowerCase();
			if (key !== "escape" && !usePreferences.getState().shortcuts) return;
			const run = current.current[key];
			if (!run) return;
			event.preventDefault();
			run();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [duringCompose]);
}

export function useMessageNavigation<T>(rows: T[], selected: string | null | undefined, keyFor: (row: T) => string,
	open: (row: T) => void, toggle: (id: string) => void) {
	const index = rows.findIndex((row) => keyFor(row) === selected);
	function step(delta: number) {
		const row = rows[index < 0 ? (delta > 0 ? 0 : rows.length - 1) : index + delta];
		if (!row) return;
		open(row);
		const node = document.querySelector(`[data-mail-row="${CSS.escape(keyFor(row))}"]`);
		node?.scrollIntoView({ block: "nearest" });
	}
	useMailShortcuts({ j: () => step(1), k: () => step(-1), x: index >= 0 && selected ? () => toggle(selected) : undefined });
}

export function sendWithKeyboard(event: ReactKeyboardEvent<HTMLFormElement>) {
	if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || event.altKey || event.shiftKey
		|| event.ctrlKey === event.metaKey || event.key !== "Enter") return;
	const form = event.currentTarget;
	if (!form.contains(event.target as Node)) return;
	const send = form.querySelector<HTMLButtonElement>('button[type="submit"]:not(:disabled)');
	event.preventDefault();
	event.stopPropagation();
	if (send) form.requestSubmit(send);
}
