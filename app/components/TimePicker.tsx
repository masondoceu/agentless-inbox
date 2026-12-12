import { Button, Dialog, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { userStorageKey } from "~/lib/session";
import api from "~/services/api";

export function undoSeconds() {
	try {
		const seconds = Number(localStorage.getItem(userStorageKey("undo-send")));
		return [5, 10, 20, 30].includes(seconds) ? seconds : undefined;
	} catch {
		return undefined;
	}
}

export function useSubmissionNotice() {
	const toast = useKumoToastManager();
	const client = useQueryClient();
	return (mailbox: string, id: string, seconds?: number, at?: number) => {
		void client.invalidateQueries({ queryKey: ["outbox", mailbox] });
		if (!seconds || at) return toast.add({ title: at ? "Send scheduled" : "Email accepted for sending" });
		const notice = toast.add({
			title: "Sending soon",
			timeout: seconds * 1000,
			actions: [
				{
					children: "Undo",
					onClick: async () => {
						toast.close(notice);
						try {
							await api.changeJob(mailbox, { id, version: 1, action: "cancel" });
							await client.invalidateQueries({ queryKey: ["outbox", mailbox] });
							await client.invalidateQueries({ queryKey: ["emails", mailbox] });
							toast.add({ title: "Saved to Drafts" });
						} catch {
							toast.add({ title: "Could not confirm cancellation. Check Outbox.", variant: "error" });
						}
					},
				},
			],
		});
	};
}

function local(date: Date) {
	return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export default function TimePicker({
	label,
	onPick,
	disabled = false,
}: {
	label: string;
	onPick: (at: number) => void;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
	const [error, setError] = useState(false);
	function pick(at: number) {
		if (!Number.isFinite(at) || at <= Date.now() || at > Date.now() + 366 * 86400000) {
			setError(true);
			return;
		}
		setOpen(false);
		onPick(at);
	}
	function custom() {
		const date = new Date(value);
		if (!Number.isFinite(+date) || local(date) !== value) return setError(true);
		const overlap = new Date(+date + 86400000).getTimezoneOffset() - date.getTimezoneOffset();
		if (overlap > 0 && local(new Date(+date + overlap * 60000)) === value) return setError(true);
		pick(+date);
	}
	return (
		<Dialog.Root open={open} onOpenChange={setOpen}>
			<Button
				type="button"
				size="sm"
				variant="secondary"
				disabled={disabled}
				onClick={() => {
					setError(false);
					setValue("");
					setOpen(true);
				}}
			>
				{label}
			</Button>
			<Dialog className="min-w-0 space-y-4 p-4" size="sm">
				<Dialog.Title className="font-semibold">{label}</Dialog.Title>
				<div className="flex flex-wrap gap-2">
					<Button type="button" variant="secondary" onClick={() => pick(Date.now() + 3600000)}>
						In an hour
					</Button>
					<Button
						type="button"
						variant="secondary"
						onClick={() => {
							const d = new Date();
							d.setDate(d.getDate() + 1);
							pick(d.setHours(9, 0, 0, 0));
						}}
					>
						Tomorrow 09:00
					</Button>
				</div>
				<label className="block text-sm">
					{Intl.DateTimeFormat().resolvedOptions().timeZone}
					<input
						className="block w-full min-w-0 rounded-md border border-kumo-line bg-kumo-base p-2"
						type="datetime-local"
						value={value}
						onChange={(e) => {
							setValue(e.target.value);
							setError(false);
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								custom();
							}
						}}
					/>
				</label>
				{error && <p role="alert">Choose an unambiguous future time within 366 days.</p>}
				<div className="flex justify-end gap-2">
					<Button type="button" variant="ghost" onClick={() => setOpen(false)}>
						Cancel
					</Button>
					<Button type="button" variant="primary" disabled={!value} onClick={custom}>
						Confirm
					</Button>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
