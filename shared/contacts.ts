import { z } from "zod";

export const MAX_CONTACT_FILE = 4 * 1024 * 1024;
export const MAX_CONTACT_IMPORT = 1000;
export const MAX_CONTACTS = 5000;
export const MAX_CONTACT_ADDRESSES = 20;

export const contactInput = z.object({
	name: z.string().trim().min(1).max(200).regex(/^[^\r\n\0]*$/),
	emails: z.array(z.string().trim().toLowerCase().max(254).email()).min(1).max(MAX_CONTACT_ADDRESSES)
		.transform((emails) => [...new Set(emails)]),
	organization: z.string().trim().max(200).default(""),
	phone: z.string().trim().max(100).default(""),
	notes: z.string().max(4000).default(""),
});
export type ContactInput = z.output<typeof contactInput>;
export type Contact = ContactInput & { id: string; created_at: string; updated_at: string };
export type RecipientSuggestion = { email: string; name: string; source: "contact" | "recent" };
export type ContactFormat = "csv" | "vcf";
