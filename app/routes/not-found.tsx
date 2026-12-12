// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Empty } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { data, useNavigate } from "react-router";

export function loader() {
	return data(null, { status: 404 });
}

export default function NotFoundRoute() {
	const navigate = useNavigate();

	return (
		<div className="flex items-center justify-center min-h-screen">
			<Empty
				icon={<WarningIcon size={48} className="text-kumo-inactive" />}
				title="404 -- Page Not Found"
				description="The page you're looking for doesn't exist."
				contents={
					<Button variant="primary" size="sm" onClick={() => navigate("/")}>
						Go Home
					</Button>
				}
			/>
		</div>
	);
}
