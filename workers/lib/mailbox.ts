// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Hono middleware to handle repetitive Mailbox Durable Object instantiation.
 * Checks if the mailbox exists in R2, then instantiates the DO stub
 * and attaches it to the Hono context (`c.var.mailboxStub`).
 */
import { createMiddleware } from "hono/factory";
import type { MailboxDO } from "../durableObject";
import type { Env } from "../types";
import type { DiagnosticContext } from "./diagnostics";
import { canWriteMail, type MailboxRole, type Session } from "../../shared/identity";
import { identityRegistry } from "../identity";

export function validMailboxId(id: string) {
	return id.length <= 254 && /^[^\s/\\@]+@[^\s/\\@]+$/.test(id);
}

export async function availableMailboxes(env: Env, user: string) {
	const grants = await identityRegistry(env).mailboxes(user);
	const boxes: (typeof grants[number] & { email: string })[] = [];
	for (let i = 0; i < grants.length; i += 8) {
		const batch = await Promise.all(grants.slice(i, i + 8).map(async (grant) => (
			await env.BUCKET.head(`mailboxes/${grant.id}.json`) ? { ...grant, email: grant.id } : null
		)));
		boxes.push(...batch.filter((box) => box !== null));
	}
	return boxes;
}

export async function mailboxRole(env: Env, user: string, mailboxId: string) {
	if (!validMailboxId(mailboxId)) return null;
	const role = await identityRegistry(env).role(user, mailboxId);
	return role && await env.BUCKET.head(`mailboxes/${mailboxId}.json`) ? role : null;
}

export function mailboxStub(env: Env, mailboxId: string) {
	return env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));
}

export type MailboxContext = {
	Bindings: Env;
	Variables: DiagnosticContext["Variables"] & {
		mailboxStub: DurableObjectStub<MailboxDO>;
		mailboxId: string;
		mailboxRole: MailboxRole;
		session: Session;
	};
};

export const requireMailbox = createMiddleware<MailboxContext>(async (c, next) => {
	const rawId = c.req.param("mailboxId");
	if (!rawId) return c.json({ error: "Mailbox ID required" }, 400);
	const mailboxId = rawId.toLowerCase();
	const role = await mailboxRole(c.env, c.var.session.id, mailboxId);
	if (!role) {
		return c.json({ error: "Not found" }, 404);
	}
	const readOnly = ["GET", "HEAD", "OPTIONS"].includes(c.req.method)
		|| c.req.method === "POST" && c.req.path.endsWith("/contacts/export");
	if (!readOnly && !canWriteMail(role)) return c.json({ error: "This mailbox is read-only." }, 403);

	// Instantiate DO stub
	c.set("mailboxStub", mailboxStub(c.env, mailboxId));
	c.set("mailboxId", mailboxId);
	c.set("mailboxRole", role);
	
	await next();
});
