// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "~/services/api";
import type { Mailbox } from "~/types";
import { queryKeys } from "./keys";
import { refreshMailActivity } from "./activity";

export function useMailboxes() {
	return useQuery<Mailbox[]>({
		queryKey: queryKeys.mailboxes.all,
		queryFn: () => api.listMailboxes() as Promise<Mailbox[]>,
	});
}

export function useMailbox(mailboxId: string | undefined) {
	return useQuery<Mailbox>({
		queryKey: mailboxId
			? queryKeys.mailboxes.detail(mailboxId)
			: ["mailboxes", "_disabled"],
		queryFn: () => api.getMailbox(mailboxId!) as Promise<Mailbox>,
		enabled: !!mailboxId,
	});
}

export function useIdentities(mailboxId: string | undefined) {
	return useQuery({
		queryKey: ["identities", mailboxId],
		queryFn: () => api.identities(mailboxId!),
		enabled: !!mailboxId,
	});
}

export function useCreateMailbox() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ email, name, ownerId }: { email: string; name: string; ownerId?: string }) =>
			api.createMailbox(email, name, ownerId),
		onSuccess: () => {
			refreshMailActivity(qc);
			qc.invalidateQueries({ queryKey: queryKeys.mailboxes.all });
			qc.invalidateQueries({ queryKey: ["inboxes"] });
		},
	});
}

export function useUpdateMailbox() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			mailboxId,
			settings,
			revision,
		}: { mailboxId: string; settings: unknown; revision?: string }) =>
			api.updateMailbox(mailboxId, settings, revision),
		onSuccess: (data, { mailboxId }) => {
			qc.setQueryData(queryKeys.mailboxes.detail(mailboxId), data);
			qc.invalidateQueries({ queryKey: ["identities", mailboxId] });
			qc.invalidateQueries({ queryKey: queryKeys.mailboxes.all });
		},
	});
}

export function useDeleteMailbox() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (mailboxId: string) => api.deleteMailbox(mailboxId),
		onSuccess: (_result, mailboxId) => {
			refreshMailActivity(qc);
			qc.invalidateQueries({ queryKey: queryKeys.mailboxes.all });
			qc.invalidateQueries({ queryKey: ["inboxes"] });
			for (const family of ["contacts", "recipients", "emails", "search", "folders"]) {
				qc.removeQueries({ queryKey: [family, mailboxId] });
			}
		},
	});
}
