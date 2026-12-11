// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Hono middleware to handle repetitive Mailbox Durable Object instantiation.
 * Checks if the mailbox exists in R2, then instantiates the DO stub
 * and attaches it to the Hono context (`c.var.mailboxStub`).
 */
import { createMiddleware } from "hono/factory";
import type { MailboxDO } from "../durableObject";
import type { Env } from "../types";
import { listMailboxes } from "./email-helpers";

function validMailboxId(id: string) {
	return /^[^\s/\\@]+@[^\s/\\@]+$/.test(id);
}

export async function availableMailboxes(env: Env) {
	return (await listMailboxes(env.BUCKET)).filter(({ id }) => validMailboxId(id));
}

export async function canAccessMailbox(env: Env, mailboxId: string) {
	return validMailboxId(mailboxId) && Boolean(await env.BUCKET.head(`mailboxes/${mailboxId}.json`));
}

export function mailboxStub(env: Env, mailboxId: string) {
	return env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));
}

export type MailboxContext = {
	Bindings: Env;
	Variables: {
		mailboxStub: DurableObjectStub<MailboxDO>;
	};
};

export const requireMailbox = createMiddleware<MailboxContext>(async (c, next) => {
	const rawId = c.req.param("mailboxId");
	if (!rawId) return c.json({ error: "Mailbox ID required" }, 400);
	const mailboxId = rawId.toLowerCase();
	if (!(await canAccessMailbox(c.env, mailboxId))) {
		return c.json({ error: "Not found" }, 404);
	}

	// Instantiate DO stub
	c.set("mailboxStub", mailboxStub(c.env, mailboxId));
	
	await next();
});
