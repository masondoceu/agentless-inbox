// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Hono } from "hono";
import { jwtVerify, createRemoteJWKSet } from "jose";
import { createRequestHandler } from "react-router";
import { app as apiApp, receiveEmail } from "./index";
import type { Env } from "./types";
import { type DiagnosticContext, logFailure, requestDiagnostics } from "./lib/diagnostics";
import { recoveryDocument } from "../shared/recovery";
import { identityRegistry, type Principal } from "./identity";
import { sessionKey, type Session } from "../shared/identity";

export { MailboxDO } from "./durableObject";
export { IdentityDO } from "./identity";

declare module "react-router" {
	export interface AppLoadContext {
		cloudflare: {
			env: Env;
			ctx: ExecutionContext;
			requestId: string;
			session: Session;
		};
	}
}

const requestHandler = createRequestHandler(
	() => import("virtual:react-router/server-build"),
	import.meta.env.MODE,
);

function getAccessUrls(teamDomain: string) {
	const certsPath = "/cdn-cgi/access/certs";
	const teamUrl = new URL(teamDomain);
	if (teamUrl.protocol !== "https:" || teamUrl.username || teamUrl.password || teamUrl.search || teamUrl.hash || !["/",certsPath].includes(teamUrl.pathname)) throw new Error("Invalid Access issuer.");
	const issuer = teamUrl.origin;
	const certsUrl = teamUrl.pathname.endsWith(certsPath)
		? teamUrl
		: new URL(certsPath, issuer);

	return { issuer, certsUrl };
}

// Main app that wraps the API and adds React Router fallback
const app = new Hono<{ Bindings: Env; Variables: DiagnosticContext["Variables"] & { session: Session } }>();
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
app.use("*", requestDiagnostics);

function errorResponse(api: boolean, status: 403 | 500, requestId: string, error: string, code?: string) {
	if (api) return Response.json({ error, code }, { status });
	const kind = status === 500 ? "fatal" : code === "access_session_expired" ? "expired" :
		code === "access_session_required" ? "signin" : "denied";
	return new Response(recoveryDocument(requestId, kind), { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

app.onError((error, c) => {
	logFailure("worker-request", error, c.var.requestId);
	return errorResponse(c.req.path.startsWith("/api/"), 500, c.var.requestId, "The service is temporarily unavailable.");
});

app.use("*", async (c, next) => {
	const { POLICY_AUD, TEAM_DOMAIN } = c.env;
	const apiRequest = c.req.path.startsWith("/api/");
	let principal: Principal;
	const hostname = new URL(c.req.url).hostname;
	if (import.meta.env.DEV && c.env.LOCAL_AUTH === "1" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname)) {
		principal = { issuer: "local-development", subject: "local", email: "operator@localhost", name: "Local operator" };
	} else {
		let urls;
		try {
			if (!POLICY_AUD?.trim() || !TEAM_DOMAIN?.trim()) throw new Error();
			urls = getAccessUrls(TEAM_DOMAIN);
		} catch {
			const missing = [!TEAM_DOMAIN?.trim() && "TEAM_DOMAIN", !POLICY_AUD?.trim() && "POLICY_AUD"].filter(Boolean);
			logFailure("access-configuration", new Error(), c.var.requestId,
				missing.length ? "Missing " + missing.join(", ") + ". Check .dev.vars and restart Vite." : "Invalid TEAM_DOMAIN. Expected an HTTPS Access issuer or certificates URL.");
			return errorResponse(apiRequest, 500, c.var.requestId, "The service is temporarily unavailable.");
		}
		const token = c.req.header("cf-access-jwt-assertion");
		if (!token) return errorResponse(apiRequest, 403, c.var.requestId, "Sign in to continue.", "access_session_required");
		try {
			const { issuer, certsUrl } = urls;
			const key = certsUrl.href;
			let jwks = keySets.get(key);
			if (!jwks) {
				jwks = createRemoteJWKSet(certsUrl);
				if (keySets.size >= 4) keySets.clear();
				keySets.set(key, jwks);
			}
			const { payload } = await jwtVerify(token, jwks, {
				issuer, audience: POLICY_AUD, algorithms: ["RS256"], requiredClaims: ["exp", "sub"],
			});
			const { sub, email, name, type } = payload;
			if (type !== "app" || typeof sub !== "string" || !sub.trim() || sub.length > 256
				|| typeof email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 254) {
				return errorResponse(apiRequest, 403, c.var.requestId, "Access denied.", "access_denied");
			}
			principal = { issuer, subject: sub, email: email.toLowerCase(), name: typeof name === "string" ? name.slice(0, 200) : email };
		} catch (error) {
			const expired = error && typeof error === "object" && "code" in error && error.code === "ERR_JWT_EXPIRED";
			return errorResponse(apiRequest, 403, c.var.requestId, expired ? "Your session expired." : "Access denied.",
				expired ? "access_session_expired" : "access_denied");
		}
	}
	const session = await identityRegistry(c.env).session(principal, c.var.requestId);
	c.set("session", session);
	const expected = c.req.header("X-Agentless-Session");
	if (apiRequest) c.header("X-Agentless-Session", sessionKey(session));
	if (apiRequest && expected && expected !== sessionKey(session)) {
		return c.json({ error: "Session changed.", code: "session_changed" }, 409);
	}
	if (apiRequest && c.req.path !== "/api/v1/session" && session.status !== "active") {
		return c.json({ error: "This account has no access.", code: "account_unavailable" }, 403);
	}
	await next();
	if (apiRequest && c.req.path !== "/api/v1/session" && c.res.ok &&
		(c.req.method === "GET" || c.req.method === "HEAD" || c.req.path.endsWith("/contacts/export") || c.req.path.endsWith("/postmaster/run"))) {
		const revision = await identityRegistry(c.env).currentRevision(session.id);
		if (revision !== session.revision) {
			c.res = c.json({ error: "Session changed.", code: "session_changed" }, 409);
		}
	}
});

// Mount the API routes
app.route("/", apiApp);

// React Router catch-all: serves the SPA for all non-API routes
app.all("/api/*", (c) => c.json({ error: "Endpoint not found." }, 404));
app.all("*", async (c) => {
	const response = await requestHandler(c.req.raw, {
		cloudflare: { env: c.env, ctx: c.executionCtx as ExecutionContext, requestId: c.var.requestId, session: c.var.session },
	});
	const documentRequest = c.req.header("Sec-Fetch-Dest") === "document" || c.req.header("Accept")?.includes("text/html")
		|| response.headers.get("Content-Type")?.includes("text/html");
	if (response.status >= 500 && c.req.method === "GET" && documentRequest) {
		return errorResponse(false, 500, c.var.requestId, "The application could not start.");
	}
	return response;
});

// Export the Hono app as the default export with an email handler
export default {
	fetch: app.fetch,
	async email(
		event: ForwardableEmailMessage,
		env: Env,
		ctx?: ExecutionContext,
	) {
		try {
			await receiveEmail(event, env, ctx);
		} catch (error) {
			const id = logFailure("receive-email", error);
			throw new Error(`Email routing failed (${id})`);
		}
	},
};
