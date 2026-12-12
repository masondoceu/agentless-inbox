import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { SYSTEM_FOLDER_IDS } from "shared/folders";
import {
	fields,
	operators,
	allowed,
	actions,
	configSchema,
	type Action,
	type Config,
	type Rule,
	type Preview,
} from "shared/postmaster";
import api from "~/services/api";
import { useFolders } from "~/queries/folders";
import { useIdentities } from "~/queries/mailboxes";
import { queryKeys } from "~/queries/keys";

const field = "min-w-0 max-w-full rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 text-sm";
const row = "flex flex-wrap items-center gap-2";
const panel = "space-y-3 rounded-lg border border-kumo-line bg-kumo-base p-4 sm:p-5";
const condition = (): Rule["conditions"][number] => ({ field: "from", op: "eq", value: "" });
const reply = () => ({ identity: "primary", subject: "Out of office", body: "", days: 7 });
const date = (n: number | null) =>
	n === null ? "" : new Date(n - new Date(n).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export default function Postmaster({ mailbox }: { mailbox: string }) {
	const client = useQueryClient();
	const toast = useKumoToastManager();
	const key = ["postmaster", mailbox];
	const query = useQuery({ queryKey: key, queryFn: () => api.postmaster(mailbox) });
	const { data: folders = [] } = useFolders(mailbox);
	const identities = useIdentities(mailbox);
	const [draft, setDraft] = useState<Config>();
	const [busy, setBusy] = useState(false);
	const [before, setBefore] = useState<number>();
	const [history, setHistory] = useState(false);
	const runs = useQuery({
		queryKey: ["rule-runs", mailbox, before],
		queryFn: () => api.ruleRuns(mailbox, before),
		enabled: history,
	});
	const [folder, setFolder] = useState("inbox");
	const [rule, setRule] = useState("");
	const [result, setResult] = useState<Preview & { after: number; preview: boolean; revision: number }>();
	const [name, setName] = useState("");
	const [target, setTarget] = useState("");
	const [sender, setSender] = useState("");
	const [editor, setEditor] = useState("");
	const config = draft || query.data?.config;
	if (!config || !query.data)
		return query.error ? <Button onClick={() => void query.refetch()}>Reload rules</Button> : null;
	const policy = query.data.policy;
	const destinations = folders.filter((f) => !["sent", "draft","~snoozed"].includes(f.id));
	const { rules, vacation: v } = config;
	function change(edit: (copy: Config) => void) {
		const copy = structuredClone(config!);
		edit(copy);
		setDraft(copy);
		setRule("");
		setResult(undefined);
	}
	async function perform(fn: () => Promise<void>) {
		setBusy(true);
		try {
			await fn();
		} catch (error) {
			toast.add({ title: error instanceof Error ? error.message : "Could not save changes.", variant: "error" });
		} finally {
			setBusy(false);
		}
	}
	function save() {
		const parsed = configSchema.safeParse(config);
		if (!parsed.success) {
			toast.add({ title: "Check rule values, addresses and reply dates.", variant: "error" });
			return;
		}
		void perform(async () => {
			const saved = await api.saveRules(mailbox, parsed.data);
			client.setQueryData(key, { config: saved, policy });
			setDraft(undefined);
			void runs.refetch();
		});
	}
	function run(preview: boolean, after = 0, current = false) {
		if (!preview && !confirm("Apply local actions to this batch?")) return;
		void perform(async () => {
			const batch = await api.runRules(mailbox, {
				folder,
				rule: rule || undefined,
				preview,
				after,
				revision: current && result ? result.revision : config!.revision,
				version: current ? result?.version : undefined,
			});
			setResult({ ...batch, after, preview, revision: config!.revision });
			if (!preview) {
				setBefore(undefined);
				for (const queryKey of [
					["emails", mailbox],
					["search", mailbox],
					queryKeys.folders.list(mailbox),
					queryKeys.activity,
				])
					void client.invalidateQueries({ queryKey });
				void runs.refetch();
			}
		});
	}
	function folderAction(remove = false) {
		if (remove && !confirm("Delete this empty folder?")) return;
		void perform(async () => {
			if (remove) await api.deleteFolder(mailbox, target);
			else if (target) await api.updateFolder(mailbox, target, name);
			else await api.createFolder(mailbox, name);
			setName("");
			setTarget("");
			if (remove && folder === target) {
				setFolder("inbox");
				setResult(undefined);
			}
			await client.invalidateQueries({ queryKey: queryKeys.folders.list(mailbox) });
		});
	}
	function identity(value: string, update: (identity: string) => void) {
		return (
			<select className={field} aria-label="Send as" value={value} onChange={(e) => update(e.target.value)}>
				{!identities.data?.some((i) => i.id === value && i.active) && (
					<option value={value} disabled>
						Unavailable
					</option>
				)}
				{identities.data
					?.filter((i) => i.active)
					.map((i) => (
						<option key={i.id} value={i.id}>
							{i.email}
						</option>
					))}
			</select>
		);
	}
	function response(value: ReturnType<typeof reply>, update: (patch: Partial<typeof value>) => void) {
		return (
			<div className="w-full space-y-2">
				<input
					className={field + " w-full"}
					aria-label="Reply subject"
					value={value.subject}
					onChange={(e) => update({ subject: e.target.value })}
				/>
				<textarea
					className={field + " w-full"}
					rows={4}
					aria-label="Reply body"
					value={value.body}
					onChange={(e) => update({ body: e.target.value })}
				/>
				<label>
					Days between replies{" "}
					<input
						className={field + " w-20"}
						type="number"
						min={1}
						max={90}
						value={value.days}
						onChange={(e) => update({ days: Number(e.target.value) })}
					/>
				</label>
			</div>
		);
	}
	return (
		<fieldset
			disabled={busy}
			className="min-w-0 space-y-4 text-sm"
			data-unsaved={
				!!draft ||
				(!!name && !target) ||
				(!!target && name !== folders.find((f) => f.id === target)?.name) ||
				!!sender
			}
		>
			<section className={panel}>
				<h2 className="font-medium">Folders</h2>
				<div className={row}>
					<select
						aria-label="Manage folder"
						className={field}
						value={target}
						onChange={(e) => {
							if (name !== (folders.find((f) => f.id === target)?.name || "") && !confirm("Discard folder name?"))
								return;
							setTarget(e.target.value);
							setName(folders.find((f) => f.id === e.target.value)?.name || "");
						}}
					>
						<option value="">New folder</option>
						{folders
							.filter((f) => !SYSTEM_FOLDER_IDS.some((id) => id === f.id))
							.map((f) => (
								<option key={f.id} value={f.id}>
									{f.name}
								</option>
							))}
					</select>
					<input
						aria-label="Folder name"
						className={field + " flex-1 basis-36"}
						maxLength={80}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
					<Button variant="secondary" disabled={!name.trim()} onClick={() => folderAction()}>
						{target ? "Rename" : "Create"}
					</Button>
					{target && (
						<Button variant="ghost" onClick={() => folderAction(true)}>
							Delete
						</Button>
					)}
				</div>
			</section>
			<section className={panel}>
				<h2 className="font-medium">Rules</h2>
				{rules.map((r, index) => {
					const update = (edit: (r: Rule) => void) => change((c) => edit(c.rules[index]));
					const shift = (by: number) => change((c) => c.rules.splice(index + by, 0, ...c.rules.splice(index, 1)));
					return (
						<div key={r.id} className="space-y-3 border-t border-kumo-line pt-3">
							<div className={row}>
								<input
									type="checkbox"
									aria-label="Enabled"
									checked={r.enabled}
									onChange={() => update((x) => (x.enabled = !x.enabled))}
								/>
								<Button
									variant="ghost"
									className="max-w-full truncate"
									onClick={() => setEditor(editor === r.id ? "" : r.id)}
								>
									{r.name || "New rule"}
								</Button>
								<Button variant="ghost" size="sm" aria-label="Move up" disabled={!index} onClick={() => shift(-1)}>
									↑
								</Button>
								<Button
									variant="ghost"
									size="sm"
									aria-label="Move down"
									disabled={index === rules.length - 1}
									onClick={() => shift(1)}
								>
									↓
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										if (confirm("Delete rule?")) change((c) => c.rules.splice(index, 1));
									}}
								>
									Delete
								</Button>
							</div>
							{editor === r.id && (
								<>
									<input
										aria-label="Rule name"
										placeholder="Rule name"
										className={field + " w-full"}
										value={r.name}
										onChange={(e) => update((x) => (x.name = e.target.value))}
									/>
									<select
										className={field}
										aria-label="Match"
										value={r.any ? "any" : "all"}
										onChange={(e) => update((x) => (x.any = e.target.value === "any"))}
									>
										<option value="all">Match all</option>
										<option value="any">Match any</option>
									</select>
									{r.conditions.map((c, i) => (
										<div key={i} className={row}>
											<select
												className={field}
												aria-label="Condition"
												value={c.field}
												onChange={(e) =>
													update((x) => {
														const field = e.target.value as typeof c.field;
														x.conditions[i] = { field, op: allowed(field)[0] };
													})
												}
											>
												{Object.entries(fields).map(([k, label]) => (
													<option key={k} value={k}>
														{label}
													</option>
												))}
											</select>
											{c.field === "header" && (
												<input
													className={field}
													placeholder="Header name"
													value={c.header || ""}
													onChange={(e) => update((x) => (x.conditions[i].header = e.target.value))}
												/>
											)}
											<select
												className={field}
												aria-label="Operator"
												value={c.op}
												onChange={(e) => update((x) => (x.conditions[i].op = e.target.value as typeof c.op))}
											>
												{allowed(c.field).map((k) => (
													<option key={k} value={k}>
														{operators[k]}
													</option>
												))}
											</select>
											{!["exists", "missing"].includes(c.op) && (
												<input
													className={field + " flex-1 basis-32"}
													aria-label="Condition value"
													type={c.field === "size" ? "number" : "text"}
													value={c.value || ""}
													onChange={(e) => update((x) => (x.conditions[i].value = e.target.value))}
												/>
											)}
											<Button
												size="sm"
												variant="ghost"
												aria-label="Remove condition"
												disabled={r.conditions.length === 1}
												onClick={() => update((x) => x.conditions.splice(i, 1))}
											>
												×
											</Button>
										</div>
									))}
									<Button
										size="sm"
										variant="secondary"
										disabled={r.conditions.length >= 12}
										onClick={() => update((x) => x.conditions.push(condition()))}
									>
										Add condition
									</Button>
									{r.actions.map((a, i) => {
										const replace = (action: Action) => update((x) => (x.actions[i] = action));
										return (
											<div key={i} className={row}>
												<select
													className={field}
													aria-label="Action"
													value={a.type}
													onChange={(e) => {
														const type = e.target.value as Action["type"];
														replace(
															type === "move"
																? { type, folder: "inbox" }
																: type === "reply"
																	? { type, ...reply() }
																	: type === "forward"
																		? { type, identity: "primary", to: policy.forward[0] }
																		: { type },
														);
													}}
												>
													{Object.entries(actions)
														.filter(
															([k]) =>
																k === a.type ||
																((k !== "forward" || policy.forward.length) && (k !== "reply" || policy.replies)),
														)
														.map(([k, label]) => (
															<option key={k} value={k}>
																{label}
															</option>
														))}
												</select>
												{a.type === "move" && (
													<select
														aria-label="Destination"
														className={field}
														value={a.folder}
														onChange={(e) => replace({ ...a, folder: e.target.value })}
													>
														{destinations.map((f) => (
															<option key={f.id} value={f.id}>
																{f.name}
															</option>
														))}
													</select>
												)}
												{"identity" in a && identity(a.identity, (id) => replace({ ...a, identity: id }))}
												{a.type === "forward" && (
													<select
														className={field}
														aria-label="Forward to"
														value={a.to}
														onChange={(e) => replace({ ...a, to: e.target.value })}
													>
														{!policy.forward.includes(a.to) && (
															<option disabled value={a.to}>
																{a.to} (unavailable)
															</option>
														)}
														{policy.forward.map((to) => (
															<option key={to}>{to}</option>
														))}
													</select>
												)}
												<Button
													size="sm"
													variant="ghost"
													aria-label="Remove action"
													disabled={r.actions.length === 1}
													onClick={() => update((x) => x.actions.splice(i, 1))}
												>
													×
												</Button>
												{a.type === "reply" && response(a, (p) => replace({ ...a, ...p }))}
											</div>
										);
									})}
									<Button
										size="sm"
										variant="secondary"
										disabled={r.actions.length >= 8}
										onClick={() => update((x) => x.actions.push({ type: "read" }))}
									>
										Add action
									</Button>
									<label className="block">
										<input type="checkbox" checked={r.stop} onChange={() => update((x) => (x.stop = !x.stop))} />{" "}
										Stop processing more rules
									</label>
								</>
							)}
						</div>
					);
				})}
				<Button
					variant="secondary"
					disabled={rules.length >= 32}
					onClick={() => {
						const id = crypto.randomUUID();
						change((c) =>
							c.rules.push({
								id,
								name: "",
								enabled: true,
								stop: false,
								any: false,
								revision: 0,
								created: 0,
								updated: 0,
								conditions: [condition()],
								actions: [{ type: "archive" }],
							}),
						);
						setEditor(id);
					}}
				>
					Add rule
				</Button>
			</section>
			<section className={panel}>
				<h2 className="font-medium">Junk email</h2>
				<div className={row}>
					<input
						className={field}
						placeholder="Address or domain"
						value={sender}
						onChange={(e) => setSender(e.target.value)}
					/>
					{(["blocked", "safe"] as const).map((k) => (
						<Button
							variant="secondary"
							key={k}
							disabled={!sender.trim()}
							onClick={() => {
								const entry = sender.trim().toLowerCase();
								if (
									!configSchema.shape[k].element.safeParse(entry).success ||
									config.safe.includes(entry) ||
									config.blocked.includes(entry)
								) {
									toast.add({ title: "Invalid or duplicate sender.", variant: "error" });
									return;
								}
								change((c) => c[k].push(entry));
								setSender("");
							}}
						>
							{k === "safe" ? "Allow" : "Block"}
						</Button>
					))}
				</div>
				{(["blocked", "safe"] as const).map(
					(k) =>
						config[k].length > 0 && (
							<div key={k}>
								<h3>{k === "safe" ? "Safe senders" : "Blocked senders"}</h3>
								{config[k].map((s, i) => (
									<div className={row} key={i}>
										<span className="break-all">{s}</span>
										<Button variant="ghost" size="sm" onClick={() => change((c) => c[k].splice(i, 1))}>
											Remove
										</Button>
									</div>
								))}
							</div>
						),
				)}
			</section>
			{(policy.replies || v) && (
				<section className={panel}>
					<label>
						<input
							type="checkbox"
							disabled={!policy.replies && !v?.enabled}
							checked={!!v?.enabled}
							onChange={() =>
								change((c) => {
									if (!c.vacation) c.vacation = { ...reply(), enabled: true, start: null, end: null };
									else if (!c.vacation.body.trim()) c.vacation = null;
									else c.vacation.enabled = !c.vacation.enabled;
								})
							}
						/>{" "}
						Automatic replies
					</label>
					{v && (
						<>
							<div className={row}>
								{identity(v.identity, (id) => change((c) => (c.vacation!.identity = id)))}
								{(["start", "end"] as const).map((k) => (
									<label key={k} className="min-w-0">
										{k === "start" ? "Start" : "End"}{" "}
										<input
											className={field}
											type="datetime-local"
											value={date(v[k])}
											onChange={(e) =>
												change(
													(c) => (c.vacation![k] = e.target.value ? new Date(e.target.value).getTime() : null),
												)
											}
										/>
									</label>
								))}
							</div>
							{response(v, (p) => change((c) => Object.assign(c.vacation!, p)))}
						</>
					)}
				</section>
			)}
			{draft && (
				<div className={row + " sticky bottom-0 bg-kumo-base py-2"}>
					<Button variant="primary" onClick={save}>
						Save rules
					</Button>
					<Button
						variant="ghost"
						onClick={() => {
							setDraft(undefined);
							void query.refetch();
						}}
					>
						Discard
					</Button>
				</div>
			)}
			{!draft && rules.length > 0 && (
				<section className={panel}>
					<div className={row}>
						<select
							className={field}
							aria-label="Run on folder"
							value={folder}
							onChange={(e) => {
								setFolder(e.target.value);
								setResult(undefined);
							}}
						>
							{destinations.map((f) => (
								<option value={f.id} key={f.id}>
									{f.name}
								</option>
							))}
						</select>
						<select
							className={field}
							aria-label="Run rule"
							value={rule}
							onChange={(e) => {
								setRule(e.target.value);
								setResult(undefined);
							}}
						>
							<option value="">All enabled rules</option>
							{rules
								.filter((r) => r.enabled)
								.map((r) => (
									<option value={r.id} key={r.id}>
										{r.name}
									</option>
								))}
						</select>
						<Button variant="secondary" onClick={() => run(true)}>
							Preview
						</Button>
						<Button
							variant="secondary"
							disabled={!!result && !result.preview}
							onClick={() => run(false, result?.after, !!result)}
						>
							Apply batch
						</Button>
					</div>
					{result && (
						<div className="break-words">
							<p className="font-medium">{result.preview ? "Preview" : "Batch processed"}</p>
							{result.rows.length
								? result.rows.map((r) => (
										<p key={r.id}>
											{r.subject} -{" "}
											{r.actions.map((s) => destinations.find((f) => "move " + f.id === s)?.name || s).join(", ")}
										</p>
									))
								: "No matches"}
							{result.next && (
								<div className={row}>
									<Button onClick={() => run(true, result.next!, true)}>Preview next</Button>
									{!result.preview && <Button onClick={() => run(false, result.next!, true)}>Apply next</Button>}
								</div>
							)}
						</div>
					)}
				</section>
			)}
			<details className={panel} onToggle={(e) => setHistory(e.currentTarget.open)}>
				<summary>Rule history</summary>
				{runs.error && <Button onClick={() => void runs.refetch()}>Retry</Button>}
				{runs.data?.map((r) => (
					<div key={r.id} className="break-all">
						{new Date(r.at).toLocaleString()} - {rules.find((x) => x.id === r.rule)?.name || r.rule} -{" "}
						{destinations.find((f) => "move " + f.id === r.action)?.name || r.action} - {r.result}
						<details className="text-kumo-subtle">
							<summary>Details</summary>
							{r.source} - {r.revision} - {r.message} - {r.diagnostic}
							{r.provider_id && <div>Provider ID - {r.provider_id}</div>}
						</details>
					</div>
				))}
				{before && (
					<Button variant="ghost" onClick={() => setBefore(undefined)}>
						Latest
					</Button>
				)}
				{runs.data?.length === 50 && (
					<Button variant="ghost" onClick={() => setBefore(runs.data?.at(-1)?.id)}>
						Older
					</Button>
				)}
			</details>
		</fieldset>
	);
}
