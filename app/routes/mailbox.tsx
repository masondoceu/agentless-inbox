// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { useEffect, useRef, type ReactNode } from "react";
import { Outlet, useLocation, useParams } from "react-router";
import ComposeEmail from "~/components/ComposeEmail";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import { ViewBoundary } from "~/components/Recovery";
import { useMailbox } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { recoverDraft } from "~/lib/compose-drafts";
import { canWriteMail } from "shared/identity";

export default function MailboxRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const { pathname } = useLocation();
	// Prefetch mailbox data for child components
	const { data: mailbox } = useMailbox(mailboxId);
	const writable = canWriteMail(mailbox?.role);
	const prevMailboxIdRef = useRef<string | undefined>(undefined);
	const {
		closeSidebar,
		closePanel,
		closeComposeModal,
		composeKey,
		isComposeModalOpen,
	} = useUIStore();
	const recoveredMailbox = useRef<string | undefined>(undefined);
	useEffect(() => () => {
		closePanel();
		closeComposeModal();
	}, [closePanel, closeComposeModal]);
	useEffect(() => {
		if (!writable || !mailboxId || !pathname.includes("/emails/") || recoveredMailbox.current === mailboxId) return;
		let cancelled = false;
		void recoverDraft(mailboxId).then((recovered) => {
			if (cancelled) return;
			recoveredMailbox.current = mailboxId;
			const state = useUIStore.getState();
			if (recovered && !state.isComposing && !state.isComposeModalOpen) state.startCompose({ mode: recovered.mode, recovered });
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [mailboxId, pathname, writable]);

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

	return <MailboxLayout modal={writable && isComposeModalOpen && <ComposeEmail key={composeKey} />}><Outlet /></MailboxLayout>;
}

export function MailboxLayout({ children, aggregate, onCompose, modal, settingsMailbox }: {
	children: ReactNode; aggregate?: boolean; onCompose?: () => void; modal?: ReactNode; settingsMailbox?: string;
}) {
	const { isSidebarOpen, closeSidebar } = useUIStore();
	const { pathname, search } = useLocation();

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
				className={`fixed inset-y-0 left-0 z-40 w-64 transform transition-transform duration-200 ease-in-out md:relative md:translate-x-0 md:visible md:z-0 ${
					isSidebarOpen ? "translate-x-0 visible" : "-translate-x-full invisible"
				}`}
			>
				<ViewBoundary resetKey={pathname} fallback="Mailbox navigation is unavailable."><Sidebar onCompose={onCompose} settingsMailbox={settingsMailbox} /></ViewBoundary>
			</div>

			{/* Main content */}
			<div className="flex-1 flex flex-col min-w-0 bg-kumo-base">
				<ViewBoundary resetKey={pathname} fallback="The toolbar is unavailable."><Header aggregate={aggregate} /></ViewBoundary>
				<main className="flex-1 overflow-hidden">
					<ViewBoundary resetKey={pathname + search} fallback="This view could not be displayed.">{children}</ViewBoundary>
				</main>
			</div>

			<ViewBoundary resetKey={pathname} fallback="The composer could not be displayed.">{modal}</ViewBoundary>
		</div>
	);
}
