import { z } from "zod";

export const fields = {
	envelopeFrom: "SMTP sender",
	from: "From",
	domain: "From domain",
	recipient: "To or Cc",
	envelopeTo: "SMTP recipient",
	to: "To",
	cc: "Cc",
	replyTo: "Reply-To",
	subject: "Subject",
	body: "Body",
	attachments: "Attachments",
	filename: "Attachment name",
	mime: "Attachment type",
	size: "Size (bytes)",
	header: "Header",
};
export const operators = {
	eq: "is",
	ne: "is not",
	contains: "contains",
	excludes: "does not contain",
	starts: "starts with",
	ends: "ends with",
	exists: "exists",
	missing: "does not exist",
	gt: "greater than",
	lt: "less than",
};
export const actions = {
	move: "Move to",
	archive: "Archive",
	read: "Mark read",
	unread: "Mark unread",
	star: "Star",
	unstar: "Unstar",
	spam: "Spam",
	clean: "Not spam",
	trash: "Trash",
	forward: "Forward copy",
	reply: "Auto-reply",
};
type Field = keyof typeof fields;
type Operator = keyof typeof operators;
export function allowed(field: Field): Operator[] {
	if (field === "size") return ["gt", "lt", "eq", "ne"];
	if (field === "attachments") return ["exists", "missing"];
	return ["eq", "ne", "contains", "excludes", "starts", "ends", "exists", "missing"];
}
export const fold = (s: string) => s.trim().normalize("NFC").toLowerCase();
const line = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.regex(/^[^\r\n\0]+$/);
const address = z.string().trim().toLowerCase().max(254).email();
const condition = z
	.strictObject({
		field: z.enum(Object.keys(fields) as Field[]),
		op: z.enum(Object.keys(operators) as Operator[]),
		header: z
			.string()
			.regex(/^[a-zA-Z0-9-]{1,80}$/)
			.optional(),
		value: z.string().trim().max(256).optional(),
	})
	.refine(
		({ field, op, header, value }) =>
			allowed(field).includes(op) &&
			(field !== "header" || !!header) &&
			(field !== "size" || /^\d{1,10}$/.test(value || "")) &&
			(op === "exists" || op === "missing" || !!value),
	);
const reply = z.strictObject({
	identity: line,
	subject: line,
	body: z.string().trim().min(1).max(4000),
	days: z.number().int().min(1).max(90),
});
const action = z.discriminatedUnion("type", [
	z.strictObject({ type: z.enum(["archive", "read", "unread", "star", "unstar", "spam", "clean", "trash"]) }),
	z.strictObject({ type: z.literal("move"), folder: line }),
	z.strictObject({ type: z.literal("forward"), identity: line, to: address }),
	reply.extend({ type: z.literal("reply") }),
]);
const rule = z.strictObject({
	id: z.uuid(),
	name: line,
	enabled: z.boolean(),
	any: z.boolean(),
	stop: z.boolean(),
	conditions: z.array(condition).min(1).max(12),
	actions: z.array(action).min(1).max(8),
	revision: z.number().int().nonnegative(),
	created: z.number(),
	updated: z.number(),
});
const sender = z
	.string()
	.trim()
	.toLowerCase()
	.max(254)
	.refine((s) => address.safeParse(s).success || (!s.includes("@") && address.safeParse("user@" + s).success));
export const configSchema = z
	.strictObject({
		revision: z.number().int().nonnegative(),
		rules: z.array(rule).max(32),
		blocked: z.array(sender).max(256),
		safe: z.array(sender).max(256),
		vacation: reply
			.extend({
				enabled: z.boolean(),
				start: z.number().int().min(0).max(8640000000000000).nullable(),
				end: z.number().int().min(0).max(8640000000000000).nullable(),
			})
			.refine((v) => v.start === null || v.end === null || v.start < v.end)
			.nullable(),
	})
	.refine(
		(c) =>
			new Set(c.rules.map((r) => r.id)).size === c.rules.length &&
			new Set([...c.safe, ...c.blocked]).size === c.safe.length + c.blocked.length,
	);
export type Config = z.infer<typeof configSchema>;
export type Rule = Config["rules"][number];
export type Action = Rule["actions"][number];
export type Effect = Extract<Action, { identity: string }>;
export type Run = {
	id: number;
	at: number;
	source: string;
	rule: string;
	revision: number;
	message: string;
	action: string;
	result: string;
	diagnostic: string;
	provider_id: string | null;
};
export const manualSchema = z
	.strictObject({
		revision: z.number().int(),
		preview: z.boolean(),
		rule: z.uuid().optional(),
		folder: line.optional(),
		ids: z.array(line).min(1).max(100).optional(),
		version: z.number().int().nonnegative().optional(),
		after: z.number().int().nonnegative().default(0),
	})
	.refine((v) => !!v.folder !== !!v.ids);
export type Manual = z.input<typeof manualSchema>;
export type Preview = {
	version: number;
	rows: { id: string; subject: string; actions: string[] }[];
	next: number | null;
};
