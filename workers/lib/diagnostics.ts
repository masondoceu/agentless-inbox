import type { MiddlewareHandler } from "hono";

export type DiagnosticContext = { Variables: { requestId: string } };

export const requestDiagnostics: MiddlewareHandler<DiagnosticContext> = async (c, next) => {
	const id = crypto.randomUUID();
	c.set("requestId", id);
	await next();
	c.header("X-Request-Id", id);
	c.header("Cache-Control", "private, no-store");
};

export function logFailure(operation: string, error: unknown, requestId: string = crypto.randomUUID()) {
	const kind = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
	console.error(JSON.stringify({ operation, requestId, kind }));
	return requestId;
}
