import RecipientInput from "./RecipientInput";

interface Props {
	mailboxId?: string;
	to: string;
	cc: string;
	bcc: string;
	setTo: (value: string) => void;
	setCc: (value: string) => void;
	setBcc: (value: string) => void;
	showCcBcc: boolean;
	setShowCcBcc: (value: boolean) => void;
	disabled?: boolean;
}

export default function RecipientFields({ mailboxId, to, cc, bcc, setTo, setCc, setBcc, showCcBcc, setShowCcBcc, disabled }: Props) {
	return (
		<div className="space-y-2">
			<div className="flex items-end gap-2">
				<RecipientInput mailboxId={mailboxId} label="To" placeholder="recipient@example.com" value={to} onChange={setTo} other={[cc, bcc].join(", ")} disabled={disabled} />
				{!showCcBcc && <button type="button" disabled={disabled} onClick={() => setShowCcBcc(true)} className="shrink-0 self-end pb-2 text-xs text-kumo-link">CC / BCC</button>}
			</div>
			{showCcBcc && <>
				<RecipientInput mailboxId={mailboxId} label="Cc" value={cc} onChange={setCc} other={[to, bcc].join(", ")} disabled={disabled} />
				<RecipientInput mailboxId={mailboxId} label="Bcc" value={bcc} onChange={setBcc} other={[to, cc].join(", ")} disabled={disabled} />
			</>}
		</div>
	);
}
