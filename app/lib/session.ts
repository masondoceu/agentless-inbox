import { useRouteLoaderData } from "react-router";
import { sessionKey, type Session } from "shared/identity";

let current: Session | undefined;
let invalid = false;
const controller = new AbortController();

export function useSession() {
	return useRouteLoaderData<{ session: Session }>("root")?.session;
}

export function bindSession(session: Session) {
	if (typeof window === "undefined") return;
	if (current && sessionKey(current) !== sessionKey(session)) {
		invalidateSession(true, current.id !== session.id);
		return;
	}
	current = session;
}

export function browserSession() { return current; }
export function sessionSignal() { return controller.signal; }
export function sessionInvalid() { return invalid; }

export function invalidateSession(reload: boolean, changedUser = false) {
	if (invalid || typeof window === "undefined") return;
	invalid = true;
	controller.abort();
	window.dispatchEvent(new Event("agentless-session-invalid"));
	if (changedUser) window.location.replace("/");
	else if (reload) window.location.reload();
}

export function userStorageKey(key: string) {
	return `${key}:${current?.id || "unavailable"}`;
}
