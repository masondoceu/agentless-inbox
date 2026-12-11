import { Button } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { formatAddress, parseRecipients, type Address } from "shared/recipients";
import { queryKeys } from "~/queries/keys";
import api from "~/services/api";

interface Props {
	mailboxId?: string;
	label: string;
	placeholder?: string;
	value: string;
	onChange: (value: string) => void;
	other?: string;
	disabled?: boolean;
}

function unpack(value: string) {
	const { addresses, invalid } = parseRecipients(value);
	return { addresses, text: invalid.join(", ") };
}

export default function RecipientInput({ mailboxId, label, placeholder, value, onChange, other, disabled }: Props) {
	const [state, setState] = useState(() => unpack(value));
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState(-1);
	const inputId = useId();
	const last = useRef(value);
	const input = useRef<HTMLInputElement>(null);
	const search = state.text.trim().slice(0, 200);
	const { data = [] } = useQuery({
		queryKey: queryKeys.recipients(mailboxId || "", search),
		queryFn: ({ signal }) => api.recipients(mailboxId!, search, signal),
		enabled: Boolean(mailboxId && open && !disabled),
	});
	const blocked = new Set(parseRecipients(other || "").addresses.map(({ email }) => email));
	const present = new Set(state.addresses.map(({ email }) => email));
	const suggestions = data.filter(({ email }) => !present.has(email) && !blocked.has(email));
	const expanded = open && suggestions.length > 0;

	useEffect(() => {
		if (value === last.current) return;
		last.current = value;
		setState(unpack(value));
		setActive(-1);
	}, [value]);

	function publish(addresses: Address[], text: string) {
		setState({ addresses, text });
		const serialized = [...addresses.map(formatAddress), ...(text ? [text] : [])].join(", ");
		last.current = serialized;
		onChange(serialized);
	}

	function accept(addresses: Address[], text = "") {
		const unique = [...state.addresses];
		for (const address of addresses) {
			if (present.has(address.email) || blocked.has(address.email)) continue;
			if (unique.length >= 50) break;
			present.add(address.email);
			unique.push(address);
		}
		publish(unique, text);
		setActive(-1);
	}

	function commit() {
		const parsed = parseRecipients(state.text);
		if (parsed.addresses.length && !parsed.invalid.length) accept(parsed.addresses);
		return Boolean(parsed.addresses.length && !parsed.invalid.length);
	}

	return (
		<div className="relative min-w-0 flex-1">
			<label className="mb-1 block text-sm font-medium" htmlFor={inputId}>{label}</label>
			<div className="flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-kumo-line bg-kumo-base p-1 focus-within:ring-1 focus-within:ring-kumo-ring">
				{state.addresses.map((address) => (
					<span key={address.email} title={address.email} className="flex max-w-full items-center gap-1 rounded bg-kumo-tint px-1 text-xs">
						<span className="truncate">{address.name || address.email}</span>
						<Button type="button" size="xs" shape="square" variant="ghost" disabled={disabled}
							aria-label={`Remove ${address.email}`} icon={<XIcon size={12} />}
							onClick={() => { publish(state.addresses.filter(({ email }) => email !== address.email), state.text); input.current?.focus(); }} />
					</span>
				))}
				<input id={inputId} ref={input} type="text" autoComplete="off" autoCapitalize="off"
					className="min-w-24 flex-1 bg-transparent px-1 text-sm outline-none"
					role="combobox" aria-autocomplete="list" aria-expanded={expanded} aria-controls={inputId + "-options"}
					aria-activedescendant={expanded && suggestions[active] ? inputId + "-" + active : undefined}
					placeholder={placeholder} disabled={disabled} value={state.text}
					onFocus={() => setOpen(true)}
					onBlur={() => { commit(); setOpen(false); }}
					onChange={(event) => { publish(state.addresses, event.target.value); setOpen(true); setActive(-1); }}
					onPaste={(event) => {
						const text = event.clipboardData.getData("text");
						const parsed = parseRecipients(text);
						if (!parsed.addresses.length) return;
						event.preventDefault();
						accept(parsed.addresses, parsed.invalid.join(", "));
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							if (!suggestions.length) return;
							event.preventDefault();
							setOpen(true);
							const index = active < 0 ? (event.key === "ArrowDown" ? 0 : suggestions.length - 1) :
								(active + suggestions.length + (event.key === "ArrowDown" ? 1 : -1)) % suggestions.length;
							setActive(index);
							document.getElementById(inputId + "-" + index)?.scrollIntoView({ block: "nearest" });
						} else if (event.key === "Enter") {
							event.preventDefault();
							if (expanded && suggestions[active]) accept([suggestions[active]]);
							else commit();
						} else if (event.key === "Escape" && open) {
							event.stopPropagation();
							setOpen(false);
							setActive(-1);
						} else if (event.key === "Backspace" && !state.text && state.addresses.length) {
							event.preventDefault();
							publish(state.addresses.slice(0, -1), "");
						}
					}}
				/>
			</div>
			{expanded && (
				<ul id={inputId + "-options"} role="listbox"
					className="absolute z-30 mt-1 max-h-44 w-full overflow-auto rounded-md border border-kumo-line bg-kumo-elevated p-1 shadow-md">
					{suggestions.map((choice, index) => (
						<li key={choice.email} id={inputId + "-" + index} role="option" aria-selected={active === index}
							className={`cursor-pointer break-all rounded px-2 py-1.5 text-sm ${active === index ? "bg-kumo-tint" : "hover:bg-kumo-tint"}`}
							onPointerDown={(event) => event.preventDefault()}
							onClick={() => { accept([choice]); input.current?.focus(); }}>
							{choice.name && <span className="mr-2 font-medium">{choice.name}</span>}
							<span className={choice.name ? "text-kumo-subtle" : undefined}>{choice.email}</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
