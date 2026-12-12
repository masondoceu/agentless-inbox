import { Component, type ReactNode } from "react";
import { ApiError } from "~/services/api";
import { appName, diagnosticId, recoveryStyles, revision } from "shared/recovery";

export function requestProblem(error: unknown, fallback = "Something went wrong.") {
	if (error instanceof ApiError) {
		if (error.body.code === "access_session_expired") return "Your session expired.";
		if (error.status === 401 || error.body.code === "access_session_required") return "Sign in to continue.";
		if (error.status === 403) return "Access denied.";
		if (error.status === 404) return "This item could not be found.";
		if (error.status === 409) return error.message;
		if (error.status === 400 || error.status === 413 || error.status === 422) return error.message;
		if (error.status === 429) return "Too many requests. Wait a moment and try again.";
		if (error.status >= 500) return "The service is temporarily unavailable.";
	}
	if (typeof navigator !== "undefined" && !navigator.onLine) return "You’re offline.";
	return fallback;
}

export function RequestProblem({ error, fallback, onRetry, onClose }: {
	error: unknown; fallback?: string; onRetry?: () => void; onClose?: () => void;
}) {
	const status = error instanceof ApiError ? error.status : 0;
	const auth = error instanceof ApiError && (status === 401 || String(error.body.code).startsWith("access_session_"));
	return <div className="p-4 text-sm text-kumo-default" role="alert">
		<p>{requestProblem(error, fallback)}</p>
		<div className="mt-3 flex flex-wrap gap-3">
			{auth && <a className="text-kumo-link underline" href="">Reload</a>}
			{status === 403 && !auth && <a className="text-kumo-link underline" href="/">Go to mailboxes</a>}
			{onRetry && (!status || status >= 500 || status === 429) && <button className="text-kumo-link underline" type="button" onClick={onRetry}>Retry</button>}
			{onClose && <button className="text-kumo-link underline" type="button" onClick={onClose}>Close</button>}
		</div>
		{error instanceof ApiError && error.diagnosticId && <small className="mt-2 block text-kumo-subtle">{error.diagnosticId}</small>}
	</div>;
}

export function FatalRecovery({ title = "The application could not start", id, error, sourceUrl, hidden = false, bootstrap = false }: {
	title?: string; id?: string; error?: unknown; sourceUrl?: string | null; hidden?: boolean; bootstrap?: boolean;
}) {
	const details = import.meta.env.DEV && error instanceof Error ? error.stack || error.message : undefined;
	return <main className="qod-recovery" hidden={hidden} id={bootstrap ? "bootstrap-recovery" : undefined}>
		<style>{recoveryStyles}</style>
		<section>
			<strong>{appName}</strong>
			<h1>{title}</h1>
			<nav><a href="">Reload</a><a href="/">Go to mailboxes</a></nav>
			{sourceUrl && <a href={sourceUrl} rel="noreferrer">Corresponding source</a>}
			<small>{revision}{id && ` - ${id}`}<span id={bootstrap ? "bootstrap-diagnostic" : undefined} /></small>
			{details && <details><summary>Technical details</summary><pre>{details}</pre>
				<button type="button" onClick={() => void navigator.clipboard?.writeText(details).catch(() => {})}>Copy</button>
			</details>}
		</section>
	</main>;
}

export class ViewBoundary extends Component<{ resetKey?: string; fallback: string; children: ReactNode }, { failure?: string }> {
	state: { failure?: string } = {};

	static getDerivedStateFromError() {
		return { failure: diagnosticId(undefined) };
	}

	componentDidUpdate(previous: Readonly<{ resetKey?: string }>) {
		if (this.state.failure && previous.resetKey !== this.props.resetKey) this.setState({ failure: undefined });
	}

	render() {
		if (!this.state.failure) return this.props.children;
		return <RequestProblem error={new ApiError(0, {}, this.state.failure)} fallback={this.props.fallback}
			onRetry={() => this.setState({ failure: undefined })} />;
	}
}
