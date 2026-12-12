// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useParams } from "react-router";
import ComposePanel from "~/components/ComposePanel";
import EmailPanel from "~/components/EmailPanel";
import { defaultListWidth, setPreference, usePreferences } from "~/hooks/usePreferences";
import { useUIStore } from "~/hooks/useUIStore";
import { ViewBoundary } from "./Recovery";

interface MailboxSplitViewProps {
	selectedEmailId: string | null;
	isComposing: boolean;
	children: ReactNode;
	messagePanel?: ReactNode;
}

export default function MailboxSplitView({
	selectedEmailId,
	isComposing,
	children,
	messagePanel,
}: MailboxSplitViewProps) {
	const isPanelOpen = selectedEmailId !== null || isComposing;
	const composeKey = useUIStore((state) => state.composeKey);
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const selection = JSON.stringify([mailboxId, selectedEmailId]);
	const composer = <ViewBoundary resetKey={String(composeKey)} fallback="The composer could not be displayed."><ComposePanel key={composeKey} /></ViewBoundary>;
	const readingPane = selectedEmailId && <ViewBoundary resetKey={selection} fallback="This message could not be displayed.">
		{messagePanel || <EmailPanel key={selection} emailId={selectedEmailId} />}
	</ViewBoundary>;
	const ratio = usePreferences((prefs) => prefs.listRatio);
	const container = useRef<HTMLDivElement>(null);
	const drag = useRef<{ pointer: number; startX: number; startWidth: number } | null>(null);
	const [width, setWidth] = useState(0);
	const [dragWidth, setDragWidth] = useState<number | null>(null);
	const min = 220;
	const max = Math.max(min, Math.floor(Math.min(width * 0.67, width - 284)));
	const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
	const listWidth = width ? clamp(dragWidth ?? (ratio === null ? defaultListWidth : width * ratio)) : defaultListWidth;
	const saveWidth = (value: number) => { if (width) setPreference("listRatio", clamp(value) / width); };

	useEffect(() => {
		const panel = container.current;
		if (!panel) return;
		const measure = () => setWidth(panel.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(panel);
		return () => observer.disconnect();
	}, []);

	return (
		<div ref={container} className="flex h-full">
			<div
				style={isPanelOpen ? { width: listWidth } : undefined}
				className={`flex flex-col min-w-0 shrink-0 ${
					isPanelOpen
						? "hidden md:flex"
						: "w-full"
				}`}
			>
				{children}
			</div>
			{isPanelOpen && <div role="separator" tabIndex={0} aria-label="Resize reading pane" aria-orientation="vertical"
				aria-valuemin={min} aria-valuemax={max} aria-valuenow={width ? listWidth : min}
				className="group relative hidden w-2 shrink-0 touch-none cursor-col-resize bg-kumo-base outline-none focus-visible:bg-kumo-brand/25 md:block"
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = { pointer: event.pointerId, startX: event.clientX, startWidth: listWidth };
				}}
				onPointerMove={(event) => {
					const start = drag.current;
					if (start?.pointer === event.pointerId) setDragWidth(clamp(start.startWidth + event.clientX - start.startX));
				}}
				onPointerUp={(event) => {
					const start = drag.current;
					if (start?.pointer !== event.pointerId) return;
					drag.current = null;
					setDragWidth(null);
					if (event.clientX !== start.startX) saveWidth(start.startWidth + event.clientX - start.startX);
				}}
				onLostPointerCapture={() => { drag.current = null; setDragWidth(null); }}
				onDoubleClick={() => setPreference("listRatio", null)}
				onKeyDown={(event) => {
					const sizes: Record<string, number> = { ArrowLeft: listWidth - 24, ArrowRight: listWidth + 24, Home: min, End: max };
					if (!(event.key in sizes)) return;
					event.preventDefault();
					saveWidth(sizes[event.key]);
				}}>
				<span className="absolute inset-y-0 left-1/2 w-px bg-kumo-line group-hover:bg-kumo-brand" />
			</div>}
			{isPanelOpen && (
				<div className="flex-1 flex flex-col min-w-0 overflow-hidden w-full md:w-auto">
					{isComposing && !selectedEmailId ? (
						composer
					) : isComposing && selectedEmailId ? (
						<div className="h-full overflow-y-auto">
							<div className="min-h-[min(35rem,100%)]">
								{composer}
							</div>
							<div className="min-h-72 border-t border-kumo-line">
								{readingPane}
							</div>
						</div>
					) : selectedEmailId ? (
						readingPane
					) : null}
				</div>
			)}
		</div>
	);
}
