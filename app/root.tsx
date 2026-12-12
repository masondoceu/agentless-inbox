// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	LinkProvider,
	Loader,
	Toasty,
	TooltipProvider,
} from "@cloudflare/kumo";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { forwardRef, useEffect, useState } from "react";
import {
	isRouteErrorResponse,
	Links,
	Outlet,
	Link as RouterLink,
	Scripts,
	ScrollRestoration,
	useLocation,
	useLoaderData,
	type LoaderFunctionArgs,
} from "react-router";
import api, { ApiError } from "~/services/api";
import MailActivityMonitor from "~/components/MailActivityMonitor";
import { initialAppearance } from "shared/recovery";
import { FatalRecovery, ViewBoundary } from "~/components/Recovery";
import { bootstrapGuard } from "~/lib/bootstrap-recovery";
import { bindSession, invalidateSession, sessionInvalid } from "~/lib/session";
import "./index.css";

export function loader({ context }: LoaderFunctionArgs) {
	const configured = context.cloudflare.env.SOURCE_URL;
	const url = configured && URL.canParse(configured) ? new URL(configured) : null;
	const sourceUrl = url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
	return { session: context.cloudflare.session, sourceUrl };
}

function makeQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				refetchOnWindowFocus: false,
				retry: (failureCount, error) => {
					// Don't retry 4xx errors (not found, unauthorized, etc.)
					if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
						return false;
					}
					return failureCount < 2;
				},
			},
		},
	});
}

// Lazy singleton for the browser — avoids module-scope instantiation that
// leaks cache across SSR requests.
let browserQueryClient: QueryClient | undefined;
function getQueryClient() {
	if (typeof window === "undefined") {
		// SSR: always create a fresh client per request to prevent cross-user cache leaks
		return makeQueryClient();
	}
	// Browser: reuse the same client across navigations
	if (!browserQueryClient) browserQueryClient = makeQueryClient();
	return browserQueryClient;
}

const KumoLink = forwardRef<
	HTMLAnchorElement,
	React.AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }
>(function KumoLink({ href, ...props }, ref) {
	if (href && !href.startsWith("http")) {
		return (
			<RouterLink to={href} ref={ref} {...(props as Record<string, unknown>)} />
		);
	}
	return <a href={href} ref={ref} {...props} />;
});

export function Layout({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en" suppressHydrationWarning>
			<head>
				<meta charSet="UTF-8" />
				<script dangerouslySetInnerHTML={{ __html: initialAppearance }} />
				<link id="inbox-icon" rel="icon" type="image/svg+xml" href="/favicon.svg" />
				<link
					id="inbox-icon-fallback"
					rel="icon"
					type="image/x-icon"
					href="/favicon.ico"
					sizes="48x48 32x32 16x16"
				/>
				<meta name="viewport" content="width=device-width, initial-scale=1.0" />
				<title data-inbox-title>Agentless Inbox</title>
				<Links />
			</head>
			<body className="bg-kumo-recessed text-kumo-default antialiased">
				{children}
				<FatalRecovery hidden bootstrap />
				<noscript><p className="p-4">Enable JavaScript to open Agentless Inbox.</p></noscript>
				<script dangerouslySetInnerHTML={{ __html: bootstrapGuard }} />
				<ScrollRestoration />
				<Scripts />
			</body>
		</html>
	);
}

export function HydrateFallback() {
	return (
		<div className="flex items-center justify-center h-screen">
			<Loader size="lg" />
		</div>
	);
}

export default function App() {
	// Use useState to ensure each SSR request gets a fresh client while the
	// browser reuses the same singleton across navigations.
	const [queryClient] = useState(getQueryClient);
	const { session, sourceUrl } = useLoaderData<typeof loader>();
	const [unavailable, setUnavailable] = useState(sessionInvalid);
	bindSession(session);
	const { pathname, search } = useLocation();
	useEffect(() => {
		document.documentElement.dataset.appReady = "true";
		delete document.body.dataset.appFailed;
		const recovery = document.getElementById("bootstrap-recovery");
		if (recovery) recovery.hidden = true;
	}, []);
	useEffect(() => {
		const invalid = () => {
			queryClient.clear();
			setUnavailable(true);
		};
		const check = () => { if (!document.hidden && !sessionInvalid()) void api.session().catch(() => {}); };
		const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) invalidateSession(true); };
		const timer = window.setInterval(check, 20_000);
		window.addEventListener("agentless-session-invalid", invalid);
		window.addEventListener("focus", check);
		window.addEventListener("online", check);
		window.addEventListener("pageshow", onPageShow);
		document.addEventListener("visibilitychange", check);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("agentless-session-invalid", invalid);
			window.removeEventListener("focus", check);
			window.removeEventListener("online", check);
			window.removeEventListener("pageshow", onPageShow);
			document.removeEventListener("visibilitychange", check);
		};
	}, [queryClient]);
	if (unavailable || session.status !== "active") {
		return <FatalRecovery sourceUrl={sourceUrl} title={unavailable ? "Sign in to continue" : session.status === "pending" ? "Account awaiting approval" : "Account disabled"} />;
	}
	return (
		<QueryClientProvider client={queryClient}>
			<LinkProvider component={KumoLink}>
				<TooltipProvider>
					<Toasty>
						<ViewBoundary fallback="Mailbox updates are unavailable."><MailActivityMonitor /></ViewBoundary>
						<ViewBoundary resetKey={pathname + search} fallback="This page could not be displayed."><Outlet /></ViewBoundary>
					</Toasty>
				</TooltipProvider>
			</LinkProvider>
		</QueryClientProvider>
	);
}

export function ErrorBoundary({ error }: { error: unknown }) {
	const status = isRouteErrorResponse(error) ? error.status : 500;
	return <FatalRecovery
		title={status === 404 ? "Page not found" : status === 401 ? "Sign in to continue" : status === 403 ? "Access denied" : undefined}
		error={error} />;
}
