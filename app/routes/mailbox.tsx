// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useEffect, useRef, type ReactNode } from "react";
import { Outlet, useLocation, useParams } from "react-router";
import ComposeEmail from "~/components/ComposeEmail";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { recoverDraft } from "~/lib/compose-drafts";

export default function MailboxRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const { pathname } = useLocation();
	// Prefetch mailbox data for child components
	useMailbox(mailboxId);
	const prevMailboxIdRef = useRef<string | undefined>(undefined);
	const {
		closeSidebar,
		closePanel,
		closeComposeModal,
		composeKey,
		isComposeModalOpen,
	} = useUIStore();
	const recoveredMailbox = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!mailboxId || !pathname.includes("/emails/") || recoveredMailbox.current === mailboxId) return;
		let cancelled = false;
		void recoverDraft(mailboxId).then((recovered) => {
			if (cancelled) return;
			recoveredMailbox.current = mailboxId;
			const state = useUIStore.getState();
			if (recovered && !state.isComposing && !state.isComposeModalOpen) state.startCompose({ mode: recovered.mode, recovered });
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [mailboxId, pathname]);

	useEffect(() => {
		if (
			prevMailboxIdRef.current &&
			mailboxId &&
			prevMailboxIdRef.current !== mailboxId
		) {
			closePanel();
			closeComposeModal();
			closeSidebar();
		}

		prevMailboxIdRef.current = mailboxId;
	}, [mailboxId, closeComposeModal, closePanel, closeSidebar]);

	return <MailboxLayout modal={isComposeModalOpen && <ComposeEmail key={composeKey} />}><Outlet /></MailboxLayout>;
}

export function MailboxLayout({ children, aggregate, onCompose, modal }: {
	children: ReactNode; aggregate?: boolean; onCompose?: () => void; modal?: ReactNode;
}) {
	const { isSidebarOpen, closeSidebar } = useUIStore();

	return (
		<div className="flex h-screen overflow-hidden">
			{/* Mobile sidebar overlay backdrop */}
			{isSidebarOpen && (
				<div
					className="fixed inset-0 z-30 bg-black/30 md:hidden"
					onClick={closeSidebar}
					onKeyDown={(e) => e.key === "Escape" && closeSidebar()}
					role="button"
					tabIndex={-1}
					aria-label="Close sidebar"
				/>
			)}

			{/* Sidebar: hidden on mobile by default, shown as overlay when open */}
			<div
				className={`fixed inset-y-0 left-0 z-40 w-64 transform transition-transform duration-200 ease-in-out md:relative md:translate-x-0 md:z-0 ${
					isSidebarOpen ? "translate-x-0" : "-translate-x-full"
				}`}
			>
				<Sidebar onCompose={onCompose} />
			</div>

			{/* Main content */}
			<div className="flex-1 flex flex-col min-w-0 bg-kumo-base">
				<Header aggregate={aggregate} />
				<main className="flex-1 overflow-hidden">
					{children}
				</main>
			</div>

			{modal}
		</div>
	);
}
