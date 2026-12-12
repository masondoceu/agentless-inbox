import { Button } from "@cloudflare/kumo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useLocation } from "react-router";
import { useState } from "react";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { useSession } from "~/lib/session";
import api, { type Job } from "~/services/api";
import TimePicker from "~/components/TimePicker";

export default function Outbox() {
	const box = useParams().mailboxId!;
	const scheduled = useLocation().pathname.endsWith("/scheduled");
	const session = useSession();
	const { data: mailbox } = useMailbox(box);
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["outbox", box, session?.id],
		queryFn: () => api.outbox(box),
		refetchInterval: (q) => (q.state.data?.some((j) => j.due && j.due < Date.now() + 10000) ? 3000 : 30000),
	});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	async function change(job: Job, action: string, at?: number) {
		if (busy) return;
		const path = location.href;
		setBusy(true);
		setError("");
		try {
			await api.changeJob(box, { id: job.id, version: job.version, action: action === "edit" ? "cancel" : action, at });
			await client.invalidateQueries({ queryKey: ["emails", box] });
			if (action === "edit" && job.draft) {
				const draftEmail = await api.getEmail(box, job.draft);
				if (location.href === path && !useUIStore.getState().isComposeModalOpen)
					useUIStore.getState().openComposeModal({ draftEmail, mode: draftEmail.compose_mode || "new" });
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : "Operation failed");
		} finally {
			await client.invalidateQueries({ queryKey: ["outbox", box] });
			setBusy(false);
		}
	}

	const jobs = query.data?.filter((j) => (j.state === "scheduled") === scheduled);
	return (
		<div className="h-full overflow-y-auto">
			<h1 className="border-b border-kumo-line p-4 font-semibold">{scheduled ? "Scheduled" : "Outbox"}</h1>
			{query.isPending && <p className="p-4">Loading...</p>}
			{(query.error || error) && (
				<p className="p-4" role="alert">
					{error || "Could not load Outbox."}
				</p>
			)}
			{jobs?.length === 0 && <p className="p-4 text-kumo-subtle">No messages</p>}
			{jobs?.map((job) => {
				const mine = job.actor === session?.id && ["owner", "member"].includes(mailbox?.role || "");
				const canChange = ["scheduled", "waiting", "failed"].includes(job.state);
				const label = (
					{
						scheduled: "Scheduled",
						waiting: "Waiting",
						failed: "Failed",
						uncertain: "Sending unconfirmed",
						submitting: "Sending",
						preparing: "Preparing",
					} as Record<string, string>
				)[job.state];
				return (
					<article key={job.id} className="space-y-2 border-b border-kumo-line p-4 text-sm">
						{job.draft ? (
							<Link
								className="block break-words font-medium underline"
								to={"../emails/draft?message=" + encodeURIComponent(job.draft)}
							>
								{job.subject || "(no subject)"}
							</Link>
						) : (
							job.subject
						)}
						<p>
							{label}
							{canChange && job.due ? " - " + new Date(job.due).toLocaleString() : ""}
							{job.reason ? " - " + (job.reason === "preparation" ? "Could not prepare message" : job.reason) : ""}
						</p>
						{canChange && (
							<div className="flex flex-wrap gap-2">
								{(mine || mailbox?.role === "owner") && (
									<Button size="sm" variant="secondary" disabled={busy} onClick={() => change(job, "cancel")}>
										{job.state === "waiting" ? "Undo" : job.state === "failed" ? "Dismiss" : "Cancel"}
									</Button>
								)}
								{mine && job.draft && (
									<Button size="sm" disabled={busy} onClick={() => change(job, "edit")}>
										Edit draft
									</Button>
								)}
								{mine && !!job.deferred && (
									<>
										<TimePicker label="Reschedule" disabled={busy} onPick={(at) => change(job, "reschedule", at)} />
										<Button size="sm" disabled={busy} onClick={() => change(job, "now")}>
											{job.state === "failed" ? "Retry" : "Send now"}
										</Button>
									</>
								)}
							</div>
						)}
					</article>
				);
			})}
		</div>
	);
}
