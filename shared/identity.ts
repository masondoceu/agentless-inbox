export type MailboxRole = "owner" | "member" | "reader";

export interface Session {
	id: string;
	email: string;
	name: string;
	status: "pending" | "active" | "disabled";
	admin: boolean;
	revision: number;
}

export interface InstanceUser extends Session {
	created_at: number;
	last_access: number;
}

export interface MailboxGrant {
	userId: string;
	role: MailboxRole;
	email: string;
	name: string;
}

export interface MailboxAlias {
	address: string;
	active: boolean;
}

export interface Signature {
	enabled: boolean;
	html?: string;
	text?: string;
}

export interface SendingIdentity {
	id: string;
	email: string;
	name: string;
	replyTo: string;
	signature: Signature;
	active: boolean;
	default: boolean;
}

export interface AuditEntry {
	id: number;
	actor: string;
	operation: string;
	resource: string;
	result: string;
	at: number;
	request_id: string;
}

export const canWriteMail = (role?: MailboxRole) => role === "owner" || role === "member";

export const mailboxSegment = (id: string) => encodeURIComponent(id).replace("%40", "@");

export const sessionKey = (session: Session) => `${session.id}.${session.revision}`;
