// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	index,
	type RouteConfig,
	route,
} from "@react-router/dev/routes";

export default [
	index("routes/home.tsx"),
	route("inboxes", "routes/inboxes.tsx"),
	route("preferences", "routes/preferences.tsx"),
	route("settings", "routes/settings-center.tsx"),
	route("mailbox/:mailboxId", "routes/mailbox.tsx", [
		index("routes/mailbox-index.tsx"),
		route("emails/:folder", "routes/email-list.tsx"),
		route("settings", "routes/settings.tsx"),
		route("search", "routes/search-results.tsx"),
		route("outbox","routes/outbox.tsx"),
		route("scheduled","routes/outbox.tsx",{id:"scheduled"}),
		route("contacts", "routes/contacts.tsx"),
	]),
	route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;
