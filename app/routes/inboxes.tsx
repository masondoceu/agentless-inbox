import { Button, Dialog, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, CaretLeftIcon, CaretRightIcon, StarIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { formatListDate } from "shared/dates";
import { canWriteMail } from "shared/identity";
import ComposeEmail from "~/components/ComposeEmail";
import EmailPanel from "~/components/EmailPanel";
import { RequestProblem } from "~/components/Recovery";
import MailboxSplitView from "~/components/MailboxSplitView";
import { SelectionBar, SelectionCheckbox } from "~/components/MessageSelection";
import { useUIStore, type ComposeOptions } from "~/hooks/useUIStore";
import { useMessageNavigation } from "~/hooks/useMailShortcuts";
import { recoverDraft, type DraftSnapshot } from "~/lib/compose-drafts";
import { parseSearchQuery } from "~/lib/search-parser";
import { userStorageKey } from "~/lib/session";
import { getSnippetText } from "~/lib/utils";
import { useMarkThreadRead, useUpdateEmail } from "~/queries/emails";
import { queryKeys } from "~/queries/keys";
import { useMailboxes } from "~/queries/mailboxes";
import api from "~/services/api";
import type { Email } from "~/types";
import { MailboxLayout } from "./mailbox";

type OriginEmail = Email & { mailboxId: string };
const rowKey = (email: OriginEmail) => JSON.stringify([email.mailboxId, email.id]);

export default function InboxesRoute() {
	const [search] = useSearchParams();
	const query = search.get("q")?.trim() || "";
	const { data: grants = [] } = useMailboxes();
	const boxes = grants.filter(({ role }) => canWriteMail(role));
	const senderKey = userStorageKey("agentless-unified-sender");
	const { isComposeModalOpen, composeKey, openComposeModal, closeComposeModal } = useUIStore();
	const [sender, setSender] = useState<string>();
	const [choosing, setChoosing] = useState(false);
	const [recoveryChecked, setRecoveryChecked] = useState(false);

	useEffect(() => {
		if (recoveryChecked || !boxes.length) return;
		const stored = sessionStorage.getItem(senderKey);
		if (!stored || !boxes.some(({ id }) => id === stored)) { setRecoveryChecked(true); return; }
		let cancelled = false;
		void recoverDraft(stored).then((recovered) => {
			if (cancelled) return;
			if (recovered && !useUIStore.getState().isComposeModalOpen && !choosing) {
				setSender(stored);
				openComposeModal({ mode: recovered.mode, recovered });
			}
			setRecoveryChecked(true);
		}).catch(() => { if (!cancelled) setRecoveryChecked(true); });
		return () => { cancelled = true; };
	}, [boxes, choosing, openComposeModal, recoveryChecked, senderKey]);

	useEffect(() => () => useUIStore.getState().closeComposeModal(), []);

	function open(mailboxId: string, options: ComposeOptions = { mode: "new" }) {
		if (!boxes.some(({ id }) => id === mailboxId)) return;
		setRecoveryChecked(true);
		setChoosing(false);
		setSender(mailboxId);
		sessionStorage.setItem(senderKey, mailboxId);
		openComposeModal(options);
	}
	function dismiss() {
		sessionStorage.removeItem(senderKey);
		setSender(undefined);
	}
	function transfer(mailboxId: string, snapshot: DraftSnapshot) {
		open(mailboxId, { mode: snapshot.mode, recovered: snapshot });
	}

	const modal = choosing ? (
		<Dialog.Root open onOpenChange={(shown) => !shown && setChoosing(false)}>
			<Dialog size="sm" className="p-5">
				<Dialog.Title className="mb-4 font-semibold">New message</Dialog.Title>
				<label className="block text-sm">From
					<select className="mt-1 block w-full rounded-md border border-kumo-line bg-kumo-base p-2" value=""
						onChange={(event) => event.target.value && open(event.target.value)}>
						<option value="" disabled>Select a mailbox</option>
						{boxes.map((box) => <option key={box.id} value={box.id}>{box.email}</option>)}
					</select>
				</label>
			</Dialog>
		</Dialog.Root>
	) : isComposeModalOpen && sender && boxes.some(({ id }) => id === sender)
		? <ComposeEmail key={composeKey} sender={sender} choices={boxes} onTransfer={transfer} onClosed={dismiss} />
		: null;

	return (
		<MailboxLayout aggregate onCompose={boxes.length ? () => {
			closeComposeModal();
			setChoosing(true);
			setRecoveryChecked(true);
		} : undefined} modal={modal}>
			<InboxRows key={query} query={query} onCompose={open} />
		</MailboxLayout>
	);
}

function InboxRows({ query, onCompose }: { query: string; onCompose: (mailboxId: string, options?: ComposeOptions) => void }) {
	const view = query ? "search" : "inbox";
	const title = query ? "Search Results" : "All Inboxes";
	const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
	const cursor = pages.at(-1);
	const params = query ? Object.fromEntries(Object.entries(parseSearchQuery(query)).flatMap(([key, value]) =>
		value !== undefined ? [[key, String(value)]] : [],
	)) : {};
	const { data, isPending, error, refetch } = useQuery({
		queryKey: queryKeys.inboxes(view, query, cursor),
		queryFn: ({ signal }) => api.unified(view, params, cursor, signal),
	});
	const rows = data?.emails || [];
	const [opened, setOpened] = useState<OriginEmail>();
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [working, setWorking] = useState(false);
	const [bulkAction, setBulkAction] = useState("");
	const toast = useKumoToastManager();
	const qc = useQueryClient();
	const update = useUpdateEmail();
	const markRead = useMarkThreadRead();
	const { data: boxes = [] } = useMailboxes();
	const canChange = (mailbox: string) => canWriteMail(boxes.find(({ id }) => id === mailbox)?.role);

	function openRow(email: OriginEmail) {
		setOpened(email);
		if (canChange(email.mailboxId) && (!email.read || (email.thread_unread_count || 0) > 0)) {
			if (view === "inbox" && email.thread_id && (email.thread_count || 0) > 1) markRead.mutate({ mailboxId: email.mailboxId, threadId: email.thread_id });
			else update.mutate({ mailboxId: email.mailboxId, id: email.id, data: { read: true } });
		}
	}

	const rowSelection = rows.filter(({ mailboxId }) => canChange(mailboxId)).map((item) => ({ ...item, id: rowKey(item) }));
	const includesPermanent = rowSelection.some((item) => selected.has(item.id) && ["trash", "draft"].includes(item.folder_id || ""));
	async function applySelection() {
		if (!selected.size || !bulkAction || working) return;
		if (bulkAction === "delete" && includesPermanent && !window.confirm("Permanently delete selected messages already in Trash or Drafts?")) return;
		setWorking(true);
		try {
			const items = [...selected].map((key) => {
				const [mailboxId, id] = JSON.parse(key);
				return { mailboxId, id };
			});
			const action = bulkAction.startsWith("move:") ? bulkAction.slice(5) : bulkAction;
			const { results } = await api.unifiedBulk(view, action, items);
			const failed = results.filter((result) => result.error);
			const done = new Set(results.filter((result) => !result.error).map((result) => result.mailboxId));
			setSelected(new Set(items.filter((item) => !done.has(item.mailboxId)).map(({ mailboxId, id }) => JSON.stringify([mailboxId, id]))));
			if (failed.length) toast.add({ title: "Some mailboxes could not be updated", description: failed.map((item) => item.mailboxId).join(", "), variant: "error" });
			if (opened && done.has(opened.mailboxId) && selected.has(rowKey(opened)) && ["archive", "spam", "inbox", "delete"].includes(action)) setOpened(undefined);
			await Promise.all([
				qc.invalidateQueries({ queryKey: ["inboxes"] }),
				qc.invalidateQueries({ queryKey: queryKeys.activity }),
				...results.flatMap(({ mailboxId }) => [["emails", mailboxId], ["search", mailboxId], ["folders", mailboxId]]
					.map((queryKey) => qc.invalidateQueries({ queryKey }))),
			]);
		} catch (error) {
			toast.add({ title: error instanceof Error ? error.message : "Could not update messages.", variant: "error" });
		} finally { setWorking(false); }
	}

	const selection = {
		owner:false, emails: rowSelection, folders: [{id:"spam",name:"Spam",unreadCount:0},{id:"inbox",name:"Inbox",unreadCount:0}], folder: view === "inbox" ? "inbox" : undefined,
		includesPermanent, selected, setSelected, working, bulkAction, setBulkAction, applySelection,
		allSelected: rowSelection.length > 0 && rowSelection.every(({ id }) => selected.has(id)),
		selectRow: (id: string) => setSelected((old) => {
			const next = new Set(old);
			if (next.has(id)) next.delete(id); else next.add(id);
			return next;
		}),
	};
	useMessageNavigation(rows, opened && rowKey(opened), rowKey, openRow, (id) => {
		if (rowSelection.some((row) => row.id === id)) selection.selectRow(id);
	});

	function nextPage() {
		if (!data?.next) return;
		setOpened(undefined);
		setSelected(new Set());
		setPages((old) => [...(old[0] ? old : [data.start]), data.next!]);
	}
	function previousPage() {
		setOpened(undefined);
		setSelected(new Set());
		setPages((old) => old.length === 2 ? [undefined] : old.slice(0, -1));
	}

	return (
		<MailboxSplitView selectedEmailId={opened ? rowKey(opened) : null} isComposing={false}
			messagePanel={opened && <EmailPanel key={rowKey(opened)} emailId={opened.id} origin={opened.mailboxId}
				onClose={() => setOpened(undefined)} onCompose={(options) => onCompose(opened.mailboxId, options)} />}>
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line px-4 py-3">
				<h1 className="text-lg font-semibold">{title}</h1>
				<div className="flex items-center gap-2">
					{view === "inbox" && data && <span className="text-sm text-kumo-subtle">{data.unread} unread</span>}
					<Button size="sm" variant="ghost" shape="square" aria-label="Refresh" icon={<ArrowClockwiseIcon size={16} />}
						onClick={() => { void refetch({ cancelRefetch: false }); void qc.invalidateQueries({ queryKey: queryKeys.activity }, { cancelRefetch: false }); }} />
				</div>
			</div>
			<SelectionBar selection={selection} />
			<div className="flex-1 overflow-auto">
				{isPending ? <div className="flex justify-center p-8"><Loader /></div> :
					error ? <RequestProblem error={error} fallback="Could not load this page." onRetry={() => void refetch()} /> :
					rows.length === 0 ? <p className="py-12 text-center text-sm text-kumo-subtle">{query ? "No results found" : "Your inboxes are empty"}</p> :
					rows.map((email) => {
						const key = rowKey(email);
						const unread = email.thread_unread_count ?? Number(!email.read);
						return <div key={key} data-mail-list-item className={`flex items-center gap-2 border-b border-kumo-line px-3 py-2 ${opened && rowKey(opened) === key ? "bg-kumo-tint" : ""}`}>
							{canChange(email.mailboxId) && <SelectionCheckbox selection={selection} email={{ ...email, id: key }} />}
							{canChange(email.mailboxId) && <Button size="xs" variant="ghost" shape="square" aria-label={email.starred ? "Remove star" : "Star"}
								icon={<StarIcon size={16} weight={email.starred ? "fill" : "regular"} />}
								onClick={() => update.mutate({ mailboxId: email.mailboxId, id: email.id, data: { starred: !email.starred } })} />}
							<button type="button" data-mail-row={key} className="min-w-0 flex-1 rounded px-1 py-1 text-left hover:bg-kumo-tint"
								onClick={() => openRow(email)}>
								<div className="flex items-baseline gap-2">
									<span className={`min-w-0 truncate text-sm ${unread ? "font-semibold" : ""}`}>{email.sender || email.recipient}</span>
									{(email.thread_count || 0) > 1 && <span className="text-xs text-kumo-subtle">{email.thread_count}</span>}
									<span className="ml-auto shrink-0 text-xs text-kumo-subtle">{formatListDate(email.date)}</span>
								</div>
								<div className={`truncate text-sm ${unread ? "font-semibold" : ""}`}>{email.subject || "(no subject)"}</div>
								<span className="block truncate text-xs text-kumo-subtle">{email.mailboxId}{email.snippet && <span data-mail-snippet> · {getSnippetText(email.snippet, 95)}</span>}</span>
							</button>
						</div>;
					})}
			</div>
			{(pages.length > 1 || data?.next) && <div className="flex items-center justify-center gap-2 border-t border-kumo-line p-2">
				<Button variant="ghost" size="sm" aria-label="Previous page" icon={<CaretLeftIcon size={16} />} disabled={pages.length === 1 || working} onClick={previousPage} />
				<span className="px-1 text-sm">{pages.length}</span>
				<Button variant="ghost" size="sm" aria-label="Next page" icon={<CaretRightIcon size={16} />} disabled={!data?.next || working} onClick={nextPage} />
			</div>}
		</MailboxSplitView>
	);
}
