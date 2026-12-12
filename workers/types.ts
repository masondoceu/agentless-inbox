// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

export interface Env extends Omit<Cloudflare.Env, "LOCAL_AUTH" | "BOOTSTRAP_ADMIN_SUB" | "AUTO_REPLIES" | "FORWARD_RECIPIENTS" | "SOURCE_URL"> {
	POLICY_AUD: string;
	TEAM_DOMAIN: string;
	BOOTSTRAP_ADMIN_SUB?: string;
	LOCAL_AUTH?: string;
	SOURCE_URL?: string;
	FORWARD_RECIPIENTS?: string;
	AUTO_REPLIES?: string;
}
