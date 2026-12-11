export const MAX_MIME_BYTES = 25 * 1024 * 1024;
export const MAX_COMPOSE_BYTES = 20 * 1024 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_ATTACHMENTS = 32;
export const MAX_RECIPIENTS = 50;

export function encodedAttachmentSize(bytes: number) {
	const base64 = Math.ceil(bytes / 3) * 4;
	return base64 + Math.ceil(base64 / 76) * 2;
}
