export const bootstrapGuard = `(() => {
	const root = document.documentElement;
	const show = () => {
		if (root.dataset.appReady || document.body?.dataset.appFailed || document.querySelector(".qod-recovery:not([hidden])")) return;
		const recovery = document.getElementById("bootstrap-recovery");
		if (!recovery) { document.addEventListener("DOMContentLoaded", show, { once: true }); return; }
		document.body.dataset.appFailed = "true";
		recovery.hidden = false;
	};
	window.addEventListener("error", (event) => {
		if (event.target instanceof HTMLScriptElement || event instanceof ErrorEvent) show();
	}, true);
	window.addEventListener("unhandledrejection", show);
	setTimeout(show, 15000);
})()`;
