import { DurableObject } from "cloudflare:workers";
import type { AuditEntry, InstanceUser, MailboxAlias, MailboxGrant, MailboxRole, SendingIdentity, Session, Signature } from "../shared/identity";
import { listMailboxes } from "./lib/email-helpers";
import type { Env } from "./types";

export type Principal = { issuer: string; subject: string; email: string; name: string };
type Actor = { id: string; requestId: string };
type UserRow = Omit<InstanceUser, "admin"> & { admin: number };
type AliasRow = { address: string; mailbox: string; active: number };
const users = "id, email, name, status, admin, revision, created_at, last_access";
const fault = (status: 400 | 403 | 404 | 409, error: string) => ({ status, error });
const mailboxKey = (address: string) => `mailboxes/${address}.json`;

export function configuredDomains(env: Env) {
	return (env.DOMAINS || "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
}

function localAddress(email: string, domains: string[]) {
	return email.length <= 254 && /^[a-z0-9.!#$%&'*+?^_`{|}~-]+@[a-z0-9.-]+$/.test(email)
		&& domains.includes(email.split("@")[1]);
}

export class IdentityDO extends DurableObject<Env> {
	#work: Promise<unknown> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.transactionSync(() => {
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS registry_meta (key TEXT PRIMARY KEY);
				CREATE TABLE IF NOT EXISTS users (
					id TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL, email TEXT NOT NULL,
					name TEXT NOT NULL, status TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL, last_access INTEGER NOT NULL, UNIQUE(issuer, subject)
				);
				CREATE TABLE IF NOT EXISTS grants (
					mailbox TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL,
					PRIMARY KEY(mailbox, user_id)
				);
				CREATE INDEX IF NOT EXISTS grants_user ON grants(user_id, mailbox);
				CREATE TABLE IF NOT EXISTS permission_revisions (mailbox TEXT PRIMARY KEY, revision INTEGER NOT NULL);
				CREATE TABLE IF NOT EXISTS aliases (address TEXT PRIMARY KEY, mailbox TEXT NOT NULL, active INTEGER NOT NULL, legacy INTEGER NOT NULL DEFAULT 0);
				CREATE INDEX IF NOT EXISTS aliases_mailbox ON aliases(mailbox);
				CREATE TABLE IF NOT EXISTS identities (mailbox TEXT NOT NULL, id TEXT NOT NULL, settings TEXT NOT NULL, PRIMARY KEY(mailbox, id));
				CREATE TABLE IF NOT EXISTS audit (
					id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, operation TEXT NOT NULL,
					resource TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL, request_id TEXT NOT NULL
				);
			`);
			this.sql.exec("INSERT OR IGNORE INTO registry_meta VALUES ('schema:1')");
		});
	}

	private get sql() { return this.ctx.storage.sql; }

	#serialized<T>(operation: () => Promise<T>) {
		const task = this.#work.catch(() => {}).then(operation);
		this.#work = task;
		return task;
	}

	#audit(actor: Actor, operation: string, resource: string, result = "ok") {
		const count = this.sql.exec<{ id: number }>(
			"INSERT INTO audit (actor, operation, resource, result, at, request_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
			actor.id, operation, resource, result, Date.now(), actor.requestId,
		).one().id;
		this.sql.exec("DELETE FROM audit WHERE id <= ?", count - 10_000);
	}

	#user(id: string) {
		return this.sql.exec<UserRow>(`SELECT ${users} FROM users WHERE id = ?`, id).toArray()[0];
	}

	#admin(id: string) {
		const actor = this.#user(id);
		return actor?.status === "active" && actor.admin === 1;
	}

	#role(user: string, mailbox: string) {
		return this.sql.exec<{ role: MailboxRole }>(
			"SELECT role FROM grants JOIN users ON users.id = grants.user_id WHERE users.status = 'active' AND user_id = ? AND mailbox = ?",
			user, mailbox,
		).toArray()[0]?.role;
	}

	#revision(mailbox: string) {
		return this.sql.exec<{ revision: number }>("SELECT revision FROM permission_revisions WHERE mailbox = ?", mailbox).toArray()[0]?.revision || 0;
	}

	#increment(mailbox: string) {
		this.sql.exec("INSERT INTO permission_revisions VALUES (?, 1) ON CONFLICT(mailbox) DO UPDATE SET revision = revision + 1", mailbox);
	}

	session(principal: Principal, requestId: string): Session {
		return this.ctx.storage.transactionSync(() => {
			let user = this.sql.exec<UserRow>(`SELECT ${users} FROM users WHERE issuer = ? AND subject = ?`,
				principal.issuer, principal.subject).toArray()[0];
			const now = Date.now();
			if (!user) {
				const id = crypto.randomUUID();
				this.sql.exec("INSERT INTO users (id, issuer, subject, email, name, status, created_at, last_access) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
					id, principal.issuer, principal.subject, principal.email, principal.name, now, now);
				user = this.#user(id);
			} else if (user.last_access < now - 300_000 || user.email !== principal.email || user.name !== principal.name) {
				this.sql.exec("UPDATE users SET email = ?, name = ?, last_access = ? WHERE id = ?", principal.email, principal.name, now, user.id);
				user = this.#user(user.id);
			}
			if (principal.subject === this.env.BOOTSTRAP_ADMIN_SUB && user.status !== "disabled"
				&& !this.sql.exec("SELECT 1 FROM registry_meta WHERE key = 'bootstrap'").toArray().length) {
				this.sql.exec("INSERT INTO registry_meta VALUES ('bootstrap')");
				this.sql.exec("UPDATE users SET admin = 1, status = 'active', revision = revision + 1 WHERE id = ?", user.id);
				this.#audit({ id: user.id, requestId }, "instance.bootstrap", "instance");
				user = this.#user(user.id);
			}
			const { id, email, name, status, admin, revision } = user;
			return { id, email, name, status, admin: Boolean(admin), revision };
		});
	}

	currentRevision(user: string) {
		const account = this.#user(user);
		return account?.status === "active" ? account.revision : null;
	}

	role(user: string, mailbox: string) { return this.#role(user, mailbox) || null; }

	mailboxes(user: string) {
		return this.sql.exec<{ id: string; role: MailboxRole }>(
			"SELECT mailbox AS id, role FROM grants JOIN users ON users.id = grants.user_id WHERE user_id = ? AND users.status = 'active' ORDER BY mailbox",
			user,
		).toArray();
	}

	async catalog(actor: string) {
		if (!this.#admin(actor)) return null;
		const boxes = await listMailboxes(this.env.BUCKET);
		if (!this.#admin(actor)) return null;
		const counts = new Map(this.sql.exec<{ mailbox: string; members: number; owners: number }>(
			"SELECT mailbox, COUNT(*) AS members, SUM(role = 'owner') AS owners FROM grants JOIN users ON users.id = grants.user_id WHERE users.status = 'active' GROUP BY mailbox",
		).toArray().map(({ mailbox, members, owners }) => [mailbox, { members, owners }]));
		return boxes.map(({ id }) => ({ id, ...(counts.get(id) || { members: 0, owners: 0 }) }));
	}

	users(actor: string, after: string) {
		if (!this.#admin(actor)) return null;
		return this.sql.exec<UserRow>(`SELECT ${users} FROM users WHERE id > ? ORDER BY id LIMIT 101`, after).toArray()
			.map((user) => ({ ...user, admin: Boolean(user.admin) }));
	}

	changeUser(actor: Actor, id: string, changes: { status: Session["status"]; admin: boolean; revision: number }) {
		return this.ctx.storage.transactionSync(() => {
			if (!this.#admin(actor.id)) return fault(403, "Access denied.");
			const current = this.#user(id);
			if (!current) return fault(404, "User not found.");
			if (changes.revision !== current.revision) return fault(409, "User changed. Refresh and try again.");
			if (current.admin && current.status === "active" && (!changes.admin || changes.status !== "active")
				&& !this.sql.exec("SELECT 1 FROM users WHERE id != ? AND status = 'active' AND admin = 1 LIMIT 1", id).toArray().length) {
				this.#audit(actor, "user.update", id, "last-admin");
				return fault(409, "The last active administrator must be retained.");
			}
			this.sql.exec("UPDATE users SET status = ?, admin = ?, revision = revision + 1 WHERE id = ?", changes.status, Number(changes.admin), id);
			if (changes.admin !== Boolean(current.admin)) this.#audit(actor, changes.admin ? "user.admin.grant" : "user.admin.revoke", id);
			if (changes.status !== current.status) this.#audit(actor, "user.status", id, changes.status);
			return { status: 204 as const };
		});
	}

	async grants(actor: string, mailbox: string, administrative: boolean) {
		if (!(await this.env.BUCKET.head(mailboxKey(mailbox)))) return null;
		if (administrative ? !this.#admin(actor) : this.#role(actor, mailbox) !== "owner") return null;
		return { revision: this.#revision(mailbox), grants: this.sql.exec<Pick<MailboxGrant, keyof MailboxGrant>>(
			"SELECT user_id AS userId, role, email, name FROM grants JOIN users ON users.id = grants.user_id WHERE mailbox = ? ORDER BY email, user_id",
			mailbox,
		).toArray() };
	}

	changeGrant(actor: Actor, mailbox: string, target: { userId?: string; email?: string; role: MailboxRole | null; revision: number }, administrative: boolean) {
		return this.#serialized(async () => {
			if (!(await this.env.BUCKET.head(mailboxKey(mailbox)))) return fault(404, "Mailbox not found.");
			return this.ctx.storage.transactionSync(() => {
				if (administrative ? !this.#admin(actor.id) : this.#role(actor.id, mailbox) !== "owner") return fault(403, "Access denied.");
				if (target.revision !== this.#revision(mailbox)) return fault(409, "Permissions changed. Refresh and try again.");
				const matches = target.userId ? [this.#user(target.userId)].filter(Boolean) : this.sql.exec<UserRow>(
					`SELECT ${users} FROM users WHERE email = ? AND status = 'active' LIMIT 2`, target.email || "",
				).toArray();
				if (matches.length !== 1 || (target.role && matches[0].status !== "active")) return fault(404, "Active user not found.");
				const id = matches[0].id;
				const previous = this.#role(id, mailbox);
				if (previous === "owner" && target.role !== "owner" && !this.sql.exec(
					"SELECT 1 FROM grants JOIN users ON users.id = user_id WHERE mailbox = ? AND role = 'owner' AND user_id != ? AND users.status = 'active' LIMIT 1",
					mailbox, id,
				).toArray().length) return fault(409, "Assign another owner first.");
				if (target.role) this.sql.exec("INSERT INTO grants VALUES (?, ?, ?) ON CONFLICT(mailbox, user_id) DO UPDATE SET role = excluded.role",
					mailbox, id, target.role);
				else this.sql.exec("DELETE FROM grants WHERE mailbox = ? AND user_id = ?", mailbox, id);
				this.#increment(mailbox);
				this.sql.exec("UPDATE users SET revision = revision + 1 WHERE id = ?", id);
				this.#audit(actor, target.role ? "mailbox.grant" : "mailbox.revoke", `${mailbox}/${id}`, target.role || "ok");
				return { status: 204 as const };
			});
		});
	}

	#clearMailbox(mailbox: string, keepLegacy = false) {
		this.sql.exec("UPDATE users SET revision = revision + 1 WHERE id IN (SELECT user_id FROM grants WHERE mailbox = ?)", mailbox);
		this.sql.exec("DELETE FROM grants WHERE mailbox = ?", mailbox);
		this.#increment(mailbox);
		this.sql.exec("DELETE FROM aliases WHERE mailbox = ? AND (legacy = 0 OR ? = 0)", mailbox, Number(keepLegacy));
		this.sql.exec("DELETE FROM identities WHERE mailbox = ?", mailbox);
	}

	createMailbox(actor: Actor, mailbox: string, settings: string, owner?: string) {
		return this.#serialized(async () => {
			if (!this.#admin(actor.id)) return fault(403, "Access denied.");
			await this.#importAliases();
			if (await this.env.BUCKET.head(mailboxKey(mailbox)) || this.sql.exec("SELECT 1 FROM aliases WHERE address = ?", mailbox).toArray().length) {
				return fault(409, "Address already in use.");
			}
			if (owner && this.#user(owner)?.status !== "active") return fault(404, "Active owner not found.");
			if (!this.#admin(actor.id)) return fault(403, "Access denied.");
			const stub = this.env.MAILBOX.get(this.env.MAILBOX.idFromName(mailbox));
			this.ctx.storage.transactionSync(() => {
				this.#clearMailbox(mailbox, true);
				this.#audit(actor, "mailbox.create", mailbox, "started");
			});
			if (!(await stub.registerMailbox(mailbox, settings))) return fault(409, "Mailbox already exists.");
			this.ctx.storage.transactionSync(() => {
				this.sql.exec("UPDATE aliases SET legacy = 0 WHERE mailbox = ?", mailbox);
				if (owner && this.#admin(actor.id) && this.#user(owner)?.status === "active") {
					this.sql.exec("INSERT INTO grants VALUES (?, ?, 'owner')", mailbox, owner);
					this.sql.exec("UPDATE users SET revision = revision + 1 WHERE id = ?", owner);
					this.#increment(mailbox);
					this.#audit(actor, "mailbox.grant", `${mailbox}/${owner}`, "owner");
				}
				this.#audit(actor, "mailbox.create", mailbox);
			});
			return { status: 201 as const };
		});
	}

	removeMailbox(actor: Actor, mailbox: string, administrative: boolean) {
		return this.#serialized(async () => {
			if (administrative ? !this.#admin(actor.id) : this.#role(actor.id, mailbox) !== "owner") return fault(403, "Access denied.");
			const stub = this.env.MAILBOX.get(this.env.MAILBOX.idFromName(mailbox));
			this.#audit(actor, "mailbox.remove", mailbox, "started");
			try {
				if (await this.env.BUCKET.head(mailboxKey(mailbox)) && !(await stub.removeMailbox(mailbox))) {
					this.#audit(actor, "mailbox.remove", mailbox, "busy");
					return fault(409, "A message is being sent from this mailbox.");
				}
			} catch (error) {
				this.#audit(actor, "mailbox.remove", mailbox, "unconfirmed");
				throw error;
			}
			this.ctx.storage.transactionSync(() => {
				this.#clearMailbox(mailbox);
				this.#audit(actor, "mailbox.remove", mailbox);
			});
			return { status: 204 as const };
		});
	}

	async #importAliases() {
		if (this.sql.exec("SELECT 1 FROM registry_meta WHERE key = 'legacy-aliases'").toArray().length) return;
		const domains = configuredDomains(this.env);
		const raw = (this.env.EMAIL_ALIASES || {}) as Record<string, unknown>;
		const entries = Object.entries(raw).flatMap(([address, target]) => typeof target === "string"
			? [[address.trim().toLowerCase(), target.trim().toLowerCase()] as const] : []);
		const keys = new Map<string, number>();
		for (const [address] of entries) keys.set(address, (keys.get(address) || 0) + 1);
		const importable: (readonly [string, string])[] = [];
		for (const [address, mailbox] of entries) {
			if (keys.get(address) === 1 && localAddress(address, domains) && localAddress(mailbox, domains) && !keys.has(mailbox)
				&& !(await this.env.BUCKET.head(mailboxKey(address)))) importable.push([address, mailbox] as const);
		}
		this.ctx.storage.transactionSync(() => {
			for (const [address, mailbox] of importable) {
				this.sql.exec("INSERT OR IGNORE INTO aliases (address, mailbox, active, legacy) VALUES (?, ?, 1, 1)", address, mailbox);
				this.#audit({ id: "migration", requestId: crypto.randomUUID() }, "alias.import", `${mailbox}/${address}`);
			}
			this.sql.exec("INSERT INTO registry_meta VALUES ('legacy-aliases')");
		});
	}

	async routeInbound(address: string) {
		await this.#serialized(() => this.#importAliases());
		const alias = this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE address = ?", address).toArray()[0];
		return alias ? alias.active ? alias.mailbox : null : address;
	}

	async aliases(actor: string, mailbox: string, administrative: boolean): Promise<MailboxAlias[] | null> {
		await this.#serialized(() => this.#importAliases());
		if (administrative ? !this.#admin(actor) : !this.#role(actor, mailbox)) return null;
		return this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE mailbox = ? ORDER BY address", mailbox).toArray()
			.map(({ address, active }) => ({ address, active: Boolean(active) }));
	}

	changeAlias(actor: Actor, mailbox: string, address: string, previous: string | undefined, active: boolean | null) {
		return this.#serialized(async () => {
			if (!this.#admin(actor.id)) return fault(403, "Access denied.");
			await this.#importAliases();
			if (!(await this.env.BUCKET.head(mailboxKey(mailbox)))) return fault(404, "Mailbox not found.");
			if (active !== null && !localAddress(address, configuredDomains(this.env))) return fault(400, "Alias domain is unavailable.");
			const existing = this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE address = ?", address).toArray()[0];
			const old = previous && this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE address = ?", previous).toArray()[0];
			if (previous && (!old || old.mailbox !== mailbox)) return fault(404, "Alias not found.");
			if (active !== null && (existing && (existing.mailbox !== mailbox || previous !== address)
				|| await this.env.BUCKET.head(mailboxKey(address)))) return fault(409, "Address already in use.");
			if (!this.#admin(actor.id)) return fault(403, "Access denied.");
			this.ctx.storage.transactionSync(() => {
				if (previous && (previous !== address || !active)) {
					const disabled = this.sql.exec<{ id: string }>(
						`UPDATE identities SET settings = json_set(settings, '$.active', json('false'), '$.default', json('false'))
						 WHERE mailbox = ? AND json_extract(settings, '$.email') = ? AND json_extract(settings, '$.active') = 1 RETURNING id`,
						mailbox, previous,
					).toArray();
					for (const { id } of disabled) this.#audit(actor, "identity.disable", `${mailbox}/${id}`, "alias-unavailable");
				}
				if (previous) this.sql.exec("DELETE FROM aliases WHERE address = ?", previous);
				if (active !== null) this.sql.exec("INSERT INTO aliases (address, mailbox, active) VALUES (?, ?, ?)", address, mailbox, Number(active));
				if (previous && previous !== address) this.#audit(actor, "alias.remove", `${mailbox}/${previous}`);
				this.#audit(actor, active === null ? "alias.remove" : "alias.save", `${mailbox}/${address}`, active === false ? "disabled" : "ok");
			});
			return { status: 204 as const };
		});
	}

	saveSettings(actor: Actor, mailbox: string, settings: string, revision: string) {
		return this.#serialized(async () => {
			if (this.#role(actor.id, mailbox) !== "owner") return fault(403, "Access denied.");
			this.#audit(actor, "mailbox.settings", mailbox, "started");
			try {
				const saved = await this.env.BUCKET.put(mailboxKey(mailbox), settings, { onlyIf: { etagMatches: revision } });
				this.#audit(actor, "mailbox.settings", mailbox, saved ? "ok" : "conflict");
				return saved ? { etag: saved.etag } : fault(409, "Mailbox settings changed. Reload and try again.");
			} catch (error) {
				this.#audit(actor, "mailbox.settings", mailbox, "unconfirmed");
				throw error;
			}
		});
	}

	async #sendingIdentities(mailbox: string) {
		const settings = await (await this.env.BUCKET.get(mailboxKey(mailbox)))?.json<{ fromName?: string; signature?: Signature }>();
		if (!settings) return [];
		const explicit = this.sql.exec<{ settings: string }>("SELECT settings FROM identities WHERE mailbox = ? ORDER BY id", mailbox).toArray()
			.map(({ settings }) => JSON.parse(settings) as SendingIdentity);
		const aliases = new Set(this.sql.exec<{ address: string }>("SELECT address FROM aliases WHERE mailbox = ? AND active = 1", mailbox).toArray().map(({ address }) => address));
		const name = typeof settings.fromName === "string" && /^[^\r\n]{1,200}$/.test(settings.fromName) ? settings.fromName : mailbox;
		const primary: SendingIdentity = { id: "primary", email: mailbox, name, replyTo: "",
			active: true, default: true, signature: settings.signature || { enabled: false } };
		const savedPrimary = explicit.find(({ id }) => id === "primary");
		const storedPrimary = savedPrimary ? { ...savedPrimary, name: primary.name, signature: primary.signature } : primary;
		const alternatives = explicit.filter(({ id }) => id !== "primary").map((identity) => ({
			...identity, active: identity.active && aliases.has(identity.email) && localAddress(identity.email, configuredDomains(this.env)),
		}));
		const list = [storedPrimary, ...alternatives];
		const preferred = alternatives.find((identity) => identity.active && identity.default) || list.find((identity) => identity.active);
		return list.map((identity) => ({ ...identity, default: identity.id === preferred?.id }));
	}

	async automaticSender(mailbox: string, id: string) {
		const sender = (await this.#sendingIdentities(mailbox)).find(s => s.id === id && s.active);
		return sender && localAddress(sender.email, configuredDomains(this.env)) ? sender : null;
	}

	async identities(actor: string, mailbox: string) {
		if (!this.#role(actor, mailbox)) return null;
		const result = await this.#sendingIdentities(mailbox);
		return this.#role(actor, mailbox) ? result : null;
	}

	changeIdentity(actor: Actor, mailbox: string, id: string, input: Omit<SendingIdentity, "id"> | null) {
		return this.#serialized(async () => {
			if (this.#role(actor.id, mailbox) !== "owner") return fault(403, "Access denied.");
			const list = await this.#sendingIdentities(mailbox);
			if (!list.length) return fault(404, "Mailbox not found.");
			if (this.#role(actor.id, mailbox) !== "owner") return fault(403, "Access denied.");
			if (!input && id === "primary") return fault(409, "The primary identity cannot be removed.");
			if (input && (id === "primary"
				? input.email !== mailbox
				: !localAddress(input.email, configuredDomains(this.env)) || !this.sql.exec(
					"SELECT 1 FROM aliases WHERE mailbox = ? AND address = ? AND active = 1", mailbox, input.email,
				).toArray().length)) return fault(400, "This sender address is unavailable.");
			if (input && list.some((entry) => entry.id === id && entry.email !== input.email)) return fault(409, "Create a new identity for a different address.");
			if (input && list.some((entry) => entry.email === input.email && entry.id !== id)) return fault(409, "Identity already exists.");
			if (input?.default && !input.active) return fault(400, "The default identity must be active.");
			if ((!input || !input.active) && !list.some((entry) => entry.id !== id && entry.active)) return fault(409, "Keep at least one active identity.");
			this.ctx.storage.transactionSync(() => {
				if (input?.default) this.sql.exec("UPDATE identities SET settings = json_set(settings, '$.default', json('false')) WHERE mailbox = ?", mailbox);
				if (input) this.sql.exec("INSERT INTO identities VALUES (?, ?, ?) ON CONFLICT(mailbox, id) DO UPDATE SET settings = excluded.settings",
					mailbox, id, JSON.stringify({ id, ...input }));
				else this.sql.exec("DELETE FROM identities WHERE mailbox = ? AND id = ?", mailbox, id);
				this.#audit(actor, input ? "identity.save" : "identity.remove", `${mailbox}/${id}`, input?.active === false ? "disabled" : "ok");
			});
			return { status: 204 as const };
		});
	}

	audit(actor: string, before: number) {
		return this.#admin(actor)
			? this.sql.exec<Pick<AuditEntry, keyof AuditEntry>>("SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT 51", before).toArray()
			: null;
	}
}

export function identityRegistry(env: Env) {
	return env.IDENTITY.get(env.IDENTITY.idFromName("instance"));
}
