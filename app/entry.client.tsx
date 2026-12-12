import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";
import { diagnosticId, recoveryDocument, recoveryStyles } from "shared/recovery";

function recover() {
	const id = diagnosticId(undefined);
	const ready = document.getElementById("bootstrap-recovery");
	if (ready) {
		const label = document.getElementById("bootstrap-diagnostic");
		if (label) label.textContent = " · " + id;
		ready.hidden = false;
		document.body.dataset.appFailed = "true";
		return;
	}

	const parsed = new DOMParser().parseFromString(recoveryDocument(id), "text/html");
	const body = document.body || document.documentElement.appendChild(document.createElement("body"));
	const style = document.createElement("style");
	style.textContent = recoveryStyles;
	body.replaceChildren(style, ...Array.from(parsed.body.childNodes));
}

startTransition(() => {
	try {
		hydrateRoot(document, <StrictMode><HydratedRouter /></StrictMode>, { onUncaughtError: recover });
	} catch {
		recover();
	}
});
