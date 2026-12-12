import TimePicker from "./TimePicker";
import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Folders } from "shared/folders";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { queryKeys } from "~/queries/keys";
import api from "~/services/api";
import type { Email, Folder } from "~/types";

export function useMessageSelection(mailboxId: string | undefined, emails: Email[], folders: Folder[], view: string, folder?: string) {
	const {data:box} = useMailbox(mailboxId);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [working, setWorking] = useState(false);
	const [bulkAction, setBulkAction] = useState("");
	const toast = useKumoToastManager();
	const queryClient = useQueryClient();
	const closePanel = useUIStore((state) => state.closePanel);
	const includesPermanent = emails.some((email) => selected.has(email.id)
		&& (email.folder_id === Folders.TRASH || email.folder_id === Folders.DRAFT));
	const viewKey = JSON.stringify([mailboxId, view, folder]);
	const currentView = useRef(viewKey);
	currentView.current = viewKey;
	useEffect(() => {
		setSelected(new Set());
		setBulkAction("");
	}, [viewKey]);

	const allSelected = emails.length > 0 && emails.every((email) => selected.has(email.id));
	const selectRow = (id: string) => {
		setSelected((previous) => {
			const next = new Set(previous);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const applySelection = async (wakeAt?:number) => {
		if (!mailboxId || !selected.size || (!bulkAction && !wakeAt) || working) return;
		if (!wakeAt && bulkAction === "delete" && includesPermanent
			&& !window.confirm("Permanently delete selected messages already in Trash or Drafts?")) return;
		setWorking(true);
		try {
			const move = bulkAction.startsWith("move:");
			if (!wakeAt && bulkAction==="rules") {
				const {config} = await api.postmaster(mailboxId);
				let after = 0;
				let version: number | undefined;
				do {
					const page = await api.runRules(mailboxId,{ids:[...selected],preview:false,revision:config.revision,after,version});
					version=page.version;
					after = page.next || 0;
				} while (after && currentView.current===viewKey);
			} else await api.bulk(mailboxId, {
				ids: [...selected], folder, threaded: Boolean(folder),
				wakeAt, action: wakeAt?"snooze":move ? "move" : bulkAction, folderId: !wakeAt && move ? bulkAction.slice(5) : undefined,
			});
			setSelected(new Set());
			setBulkAction("");
			if (currentView.current === viewKey && (wakeAt || move || bulkAction === "delete")) closePanel();
			await queryClient.invalidateQueries({ queryKey: ["emails", mailboxId] });
			await queryClient.invalidateQueries({ queryKey: ["search", mailboxId] });
			await queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
			void queryClient.invalidateQueries({ queryKey: queryKeys.activity }, { cancelRefetch: false });
		} catch (error) {
			toast.add({ title: error instanceof Error ? error.message : "Could not update messages.", variant: "error" });
		} finally {
			setWorking(false);
		}
	};

	return { owner:box?.role==="owner", emails, folders, folder, includesPermanent, selected, setSelected, working, bulkAction, setBulkAction, allSelected, selectRow, applySelection };
}

type Selection = ReturnType<typeof useMessageSelection>;

export function SelectionBar({ selection }: { selection: Selection }) {
	const { emails, folders, folder, includesPermanent, selected, setSelected, working, bulkAction, setBulkAction, allSelected, applySelection } = selection;
	return emails.length > 0 ? (
					<div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-kumo-line">
						<input type="checkbox" aria-label="Select all on this page" checked={allSelected}
							onChange={() => setSelected(allSelected ? new Set() : new Set(emails.map((email) => email.id)))}
							disabled={working} />
						{selected.size > 0 && (
							<>
								<select aria-label="Bulk action" value={bulkAction} disabled={working}
									className="rounded-md border border-kumo-line bg-kumo-base px-2 py-1 text-sm"
									onChange={(event) => setBulkAction(event.target.value)}>
									<option value="">Actions</option>
									{selection.owner && <option value="rules">Apply local rules</option>}
									<option value="read">Mark as read</option>
									<option value="unread">Mark as unread</option>
									<option value="star">Add to Starred</option>
									<option value="unstar">Remove from Starred</option>
									{folder !== Folders.ARCHIVE && <option value={`move:${Folders.ARCHIVE}`}>Archive</option>}
									<option value="delete">{includesPermanent ? "Delete messages" : "Move to Trash"}</option>
									<optgroup label="Move to">
										{folders.filter((item) => item.id !== Folders.SNOOZED && item.id !== Folders.DRAFT && item.id !== folder && item.id !== Folders.ARCHIVE).map((item) => (
											<option key={item.id} value={`move:${item.id}`}>{item.name}</option>
										))}
									</optgroup>
								</select>
								<Button size="sm" variant="secondary" disabled={!bulkAction} loading={working} onClick={()=>applySelection()}>Apply</Button>
								{(folder==="inbox"||folder===Folders.SNOOZED) && <TimePicker label="Snooze" disabled={working} onPick={applySelection}/>}
							</>
						)}
					</div>
				) : null;
}

export function SelectionCheckbox({ selection, email }: { selection: Selection; email: Email }) {
	return (
		<input type="checkbox" aria-label={`Select ${email.subject || "message"}`}
			checked={selection.selected.has(email.id)} disabled={selection.working}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
			onChange={() => selection.selectRow(email.id)} />
	);
}
