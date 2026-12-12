import { z } from "zod";
import type { Env } from "../types";
import { configuredDomains, identityRegistry } from "../identity";
import { sendEmail } from "../email-sender";
import { asBase64, rejections } from "../routes/reply-forward";
import { attachmentKey, type StoredAttachment } from "./attachments";
import { type Dispatch } from "../durableObject/postmaster";
import { mailboxStub } from "./mailbox";
import { MAX_ATTACHMENTS } from "../../shared/mail-limits";

export function policy(env: Env) {
	const local = configuredDomains(env);
	return {
		forward: (env.FORWARD_RECIPIENTS || "")
			.toLowerCase()
			.split(",")
			.map((s) => s.trim())
			.filter((s) => z.email().safeParse(s).success && !local.includes(s.split("@")[1])),
		replies: env.AUTO_REPLIES === "true",
	};
}

export async function dispatch(
	env: Env,
	box: string,
	message: string,
	smtpSender: string,
	job: Dispatch,
	subject: string,
	sender: string,
	text: string,
	files: StoredAttachment[],
) {
	const stub = mailboxStub(env, box);
	const { token, action, to, revision } = job;
	const forward = action.type === "forward";
	const allowed = policy(env);
	let receipt: string | null = null;
	let result = "failed: preparation";
	try {
		if (
			configuredDomains(env).includes(smtpSender.split("@")[1]) ||
			configuredDomains(env).includes(sender.split("@")[1]) ||
			!z.email().max(254).safeParse(to).success ||
			configuredDomains(env).includes(to.split("@")[1]) ||
			(forward ? !allowed.forward.includes(to) : !allowed.replies)
		) {
			result = "skipped: policy";
			return;
		}
		const attachments: import("./attachments").UploadAttachment[] = [];
		if (forward) {
			if (
				files.length > MAX_ATTACHMENTS ||
				files.reduce((n, f) => n + f.size, 0) > 8 * 1024 * 1024 ||
				text.length > 256000 ||
				(!text.trim() && !files.length)
			) {
				result = "skipped: content limits";
				return;
			}
			for (const f of files) {
				const object = await env.BUCKET.get(attachmentKey(f));
				if (!object) throw new Error("Missing file");
				attachments.push({
					content: asBase64(await object.arrayBuffer()),
					filename: f.filename,
					type: /^[\w.+-]+\/[\w.+-]+$/.test(f.mimetype) ? f.mimetype : "application/octet-stream",
					disposition: "attachment" as const,
				});
			}
		}
		if (!(await stub.canDispatch(token, revision, message))) {
			result = "skipped: changed";
			return;
		}
		const identity = await identityRegistry(env).automaticSender(box, action.identity);
		if (!identity) {
			result = "skipped: identity";
			return;
		}
		result = "uncertain";
		const accepted = await sendEmail(env.EMAIL, {
			to,
			from: { email: identity.email, name: identity.name },
			replyTo: identity.replyTo || undefined,
			headers: { "Auto-Submitted": forward ? "auto-generated" : "auto-replied", "X-Agentless-Loop": "1" },
			subject: forward ? "Fwd: " + subject.replace(/[\r\n\0]/g, " ").slice(0, 240) : action.subject,
			text: forward ? "From: " + sender + "\n\n" + text : action.body,
			attachments,
		});
		receipt = accepted.messageId;
		result = "accepted";
	} catch (error) {
		if (
			result === "uncertain" &&
			error &&
			typeof error === "object" &&
			"code" in error &&
			rejections.has(String(error.code))
		)
			result = "rejected";
	} finally {
		await stub.finishEffect(token, result, receipt);
	}
}
