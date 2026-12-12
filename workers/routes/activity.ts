import { Hono } from "hono";
import { z } from "zod";
import { availableMailboxes, mailboxStub, type MailboxContext } from "../lib/mailbox";
import { logFailure } from "../lib/diagnostics";

const activity = new Hono<MailboxContext>();

activity.get("/api/v1/mail-activity", async (c) => {
	const boxes = await availableMailboxes(c.env, c.var.session.id);
	const states: { mailboxId: string; revision: number; received: number; unread: number }[] = [];
	try {
		for (let i = 0; i < boxes.length; i += 5) {
			states.push(...await Promise.all(boxes.slice(i, i + 5).map(async ({ id }) => ({
				mailboxId: id, ...await mailboxStub(c.env, id).mailActivity(),
			}))));
		}
	} catch (error) {
		logFailure("mailbox-activity", error, c.var.requestId);
		return c.json({ error: "Mailbox activity unavailable." }, 503);
	}
	c.header("Cache-Control", "private, no-store");
	return c.json(states);
});

activity.get("/api/v1/mailboxes/:mailboxId/arrivals", async (c) => {
	const input = z.object({
		after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		through: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		preview: z.enum(["yes", "no"]).default("no"),
	}).parse(c.req.query());
	if (input.through < input.after) return c.json({ error: "Invalid arrival range." }, 400);
	c.header("Cache-Control", "private, no-store");
	return c.json(await c.var.mailboxStub.mailArrivals(input.after, input.through, input.preview === "yes"));
});

export default activity;
