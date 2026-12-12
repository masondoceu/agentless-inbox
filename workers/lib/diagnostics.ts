import type { MiddlewareHandler } from "hono";

export type DiagnosticContext = { Variables: { requestId: string } };

export const requestDiagnostics: MiddlewareHandler<DiagnosticContext> = async (c, next) => {
	const id = crypto.randomUUID();
	c.set("requestId", id);
	await next();
	c.header("X-Request-Id", id);
	c.header("Cache-Control", "private, no-store");
};

export function logFailure(operation: string, error: unknown, requestId: string = crypto.randomUUID(), safeMessage?: string) {
	const kind = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
	const diagnostic = { operation, requestId, kind };
	if (import.meta.env.DEV) {
		const frames = error instanceof Error ? error.stack?.split("\n").slice(1)
			.flatMap(line => line.match(/(?:workers|shared|app)\/[\w./-]+\.[tj]sx?:\d+:\d+/)?.[0] ?? []).slice(0, 8) : [];
		console.error(JSON.stringify({ ...diagnostic, message: safeMessage ?? "Operation failed", frames }));
	} else console.error(JSON.stringify(diagnostic));
	return requestId;
}
