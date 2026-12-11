import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./keys";

export function refreshMailActivity(client: QueryClient) {
	const queryKey = queryKeys.activity;
	const pending = client.getQueryCache().find({ queryKey });
	const running = pending?.state.fetchStatus === "fetching" ? pending.promise : undefined;
	const refresh = () => client.invalidateQueries({ queryKey }, { cancelRefetch: false });
	if (running) void running.then(refresh, refresh);
	else void refresh();
}
