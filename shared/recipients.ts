import { addressParser } from "postal-mime";

export type Address = { email: string; name?: string };
export type Recipient = string | { email: string; name: string };

export function parseRecipients(value: string) {
	const addresses: Address[] = [];
	const invalid: string[] = [];
	const seen = new Set<string>();
	const parts = addressParser(value.replace(/\r?\n/g, ",").trim(), { flatten: true });
	for (const part of parts) {
		if (!("address" in part)) continue;
		const email = part.address?.trim().toLowerCase();
		if (!email || !/^[^\s<>@"(),;:]+@[^\s<>@"(),;:]+\.[^\s<>@"(),;:]+$/.test(email)) {
			if (part.address || part.name) invalid.push(part.address || part.name || "");
			continue;
		}
		if (!seen.has(email)) {
			seen.add(email);
			addresses.push({ email, name: part.name?.trim() || undefined });
		}
	}
	if (value.trim() && !addresses.length && !invalid.length) invalid.push(value);
	return { addresses, invalid };
}

export function formatAddress(address: Address) {
	const name = address.name?.replace(/[\r\n]/g, " ").trim();
	return name ? `"${name.replace(/["\\]/g, "\\$&")}" <${address.email}>` : address.email;
}

export function recipientEmail(address: Recipient) {
	return typeof address === "string" ? address : address.email;
}

export function recipientArray(field?: Recipient | Recipient[]) {
	return field ? (Array.isArray(field) ? field : [field]) : [];
}

export function uniqueRecipients(fields: Address[][]): Recipient[][] {
	const seen = new Set<string>();
	return fields.map((field) => field.flatMap(({ email, name }): Recipient[] => {
		const normalized = email.toLowerCase();
		if (seen.has(normalized)) return [];
		seen.add(normalized);
		return [name ? { email: normalized, name } : normalized];
	}));
}
