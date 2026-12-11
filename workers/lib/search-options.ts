import type { SearchFilterOptions } from "../durableObject";

export function searchFilters(query: Record<string, string>): SearchFilterOptions {
	const flag = (name: string) => query[name] ? query[name] === "true" || query[name] === "1" : undefined;
	const text = (name: string) => query[name]?.slice(0, 512) || undefined;
	return {
		query: text("query") || "", folder: text("folder"), from: text("from"), to: text("to"),
		subject: text("subject"), date_start: text("date_start"), date_end: text("date_end"),
		is_read: flag("is_read"), is_starred: flag("is_starred"), has_attachment: flag("has_attachment"),
	};
}
