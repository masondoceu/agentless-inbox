import { Button } from "@cloudflare/kumo";
import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import { useRef } from "react";
import type { ComposeFile } from "~/lib/compose-drafts";
import { formatBytes } from "~/lib/utils";

interface Props {
	files: ComposeFile[];
	disabled: boolean;
	onAdd: (files: FileList) => void;
	onRemove: (id: string) => void;
}

export default function ComposeAttachments({ files, disabled, onAdd, onRemove }: Props) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<input ref={input} type="file" multiple hidden onChange={(event) => {
				if (event.target.files) onAdd(event.target.files);
				event.target.value = "";
			}} />
			<Button type="button" size="sm" variant="ghost" disabled={disabled}
				icon={<PaperclipIcon size={16} />} onClick={() => input.current?.click()}>
				Attach files
			</Button>
			{files.map((file) => (
				<div key={file.id} className="flex min-w-0 items-center gap-2 rounded-md border border-kumo-line pl-2 text-sm">
					<span className="max-w-48 truncate">{file.filename}</span>
					<span className="shrink-0 text-xs text-kumo-subtle">{formatBytes(file.size)}</span>
					<Button type="button" variant="ghost" size="xs" shape="square" disabled={disabled}
						aria-label={`Remove ${file.filename}`} icon={<XIcon size={14} />} onClick={() => onRemove(file.id)} />
				</div>
			))}
		</div>
	);
}
