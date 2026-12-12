// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

export interface Migration {
	name: string;
	sql: string;
}

/**
 * Minimal migration runner that replaces workers-qb's DOQB.migrations().apply().
 *
 * Uses the `d1_migrations` tracking table for backward compatibility with
 * existing deployments that were managed by workers-qb. New deployments
 * create the same table so the schema is consistent either way.
 */
export function applyMigrations(
	sql: SqlStorage,
	migrations: Migration[],
	storage?: DurableObjectStorage,
): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);

	for (const migration of migrations) {
		const applied = [
			...sql.exec(
				`SELECT 1 FROM d1_migrations WHERE name = ?`,
				migration.name,
			),
		];
		if (applied.length > 0) continue;

		// Strip any existing BEGIN/COMMIT wrapper from the migration SQL.
		// Cloudflare's DO runtime forbids SQL-level transactions -- must use
		// the JS storage.transactionSync() API instead.
		let migrationSql = migration.sql.trim();
		migrationSql = migrationSql.replace(/^\s*BEGIN\s+TRANSACTION\s*;?\s*/i, "");
		migrationSql = migrationSql.replace(/\s*COMMIT\s*;?\s*$/i, "");

		const escapedName = migration.name.replace(/'/g, "''");
		const run = () => {
			sql.exec(migrationSql);
			sql.exec(
				`INSERT INTO d1_migrations (name) VALUES ('${escapedName}')`,
			);
		};

		if (storage) {
			// Preferred: atomic transaction via the DO JS API
			storage.transactionSync(run);
		} else {
			// Fallback: run without explicit transaction (each exec is auto-committed)
			run();
		}
	}
}

interface DurableObjectStorage {
	transactionSync: <T>(closure: () => T) => T;
}

/**
 * Wrap SQL in a transaction so multi-statement migrations are atomic.
 *
 * Without this, a migration like `1_initial_setup` (CREATE + INSERT +
 * CREATE + CREATE) could fail mid-way and leave the database in an
 * inconsistent state that the runner considers "applied" but is
 * actually broken.  SQLite transactions guarantee all-or-nothing.
 *
 * Single-statement migrations don't strictly need it but wrapping
 * uniformly costs nothing and avoids accidental omissions.
 */
function txn(sql: string): string {
	const trimmed = sql.trim();
	// Don't double-wrap if someone already added BEGIN/COMMIT
	if (/^\s*BEGIN\b/i.test(trimmed)) return trimmed;
	return `BEGIN TRANSACTION;\n${trimmed}\nCOMMIT;`;
}

export const mailboxMigrations: Migration[] = [
	{
		name: "1_initial_setup",
		sql: txn(`
            CREATE TABLE folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                is_deletable INTEGER NOT NULL DEFAULT 1
            );

            INSERT INTO folders (id, name, is_deletable) VALUES
                ('inbox', 'Inbox', 0),
                ('sent', 'Sent', 0),
                ('trash', 'Trash', 0),
                ('archive', 'Archive', 0),
                ('spam', 'Spam', 0);

            CREATE TABLE emails (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                recipient TEXT,
                date TEXT,
                read INTEGER DEFAULT 0,
                starred INTEGER DEFAULT 0,
                body TEXT,
                FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
            );

            CREATE TABLE attachments (
                id TEXT PRIMARY KEY,
                email_id TEXT NOT NULL,
                filename TEXT NOT NULL,
                mimetype TEXT NOT NULL,
                size INTEGER NOT NULL,
                content_id TEXT,
                disposition TEXT,
                FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
            );
        `),
	},
	{
		name: "2_add_email_threading",
		sql: txn(`
            ALTER TABLE emails ADD COLUMN in_reply_to TEXT;
            ALTER TABLE emails ADD COLUMN email_references TEXT;
            ALTER TABLE emails ADD COLUMN thread_id TEXT;

            CREATE INDEX idx_emails_thread_id ON emails(thread_id);
            CREATE INDEX idx_emails_in_reply_to ON emails(in_reply_to);
        `),
	},
	{
		name: "3_add_draft_folder",
		sql: txn(`INSERT INTO folders (id, name, is_deletable) VALUES ('draft', 'Drafts', 0);`),
	},
	{
		name: "4_add_message_id",
		sql: txn(`ALTER TABLE emails ADD COLUMN message_id TEXT;`),
	},
	{
		name: "5_add_raw_headers",
		sql: txn(`ALTER TABLE emails ADD COLUMN raw_headers TEXT;`),
	},
	{
		name: "6_mark_sent_emails_as_read",
		sql: txn(`UPDATE emails SET read = 1 WHERE folder_id = 'sent' AND read = 0;`),
	},
	{
		name: "7_add_cc_bcc",
		sql: txn(`
            ALTER TABLE emails ADD COLUMN cc TEXT;
            ALTER TABLE emails ADD COLUMN bcc TEXT;
        `),
	},
	{
		// No txn() wrapper: Cloudflare's DO runtime requires state.storage.transactionSync()
		// instead of SQL-level BEGIN TRANSACTION. These are idempotent CREATE INDEX IF NOT EXISTS
		// statements so they're safe to run without a transaction.
		name: "8_add_folder_date_indexes",
		sql: `
            CREATE INDEX IF NOT EXISTS idx_emails_folder_id ON emails(folder_id);
            CREATE INDEX IF NOT EXISTS idx_emails_date ON emails(date);
            CREATE INDEX IF NOT EXISTS idx_emails_folder_date ON emails(folder_id, date DESC);
        `,
	},
	{
		name: "9_mail_storage_and_delivery",
		sql: txn(`
            ALTER TABLE emails ADD COLUMN has_original INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE emails ADD COLUMN external_body INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE emails ADD COLUMN ingest_key TEXT;
            ALTER TABLE emails ADD COLUMN draft_revision INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE emails ADD COLUMN draft_write_id TEXT;
            ALTER TABLE emails ADD COLUMN compose_mode TEXT;
            CREATE UNIQUE INDEX idx_emails_ingest_key ON emails(ingest_key) WHERE ingest_key IS NOT NULL;
            CREATE INDEX idx_emails_message_id ON emails(message_id);
            CREATE INDEX idx_emails_starred_date ON emails(date DESC) WHERE starred = 1;
            CREATE TABLE send_attempts (
                id TEXT PRIMARY KEY,
                draft_id TEXT UNIQUE,
                started_at INTEGER NOT NULL,
                active INTEGER NOT NULL DEFAULT 1,
                sent_id TEXT
            );
            CREATE TABLE object_cleanup (key TEXT PRIMARY KEY, due INTEGER NOT NULL);
            CREATE TABLE mailbox_lifecycle (closed INTEGER PRIMARY KEY CHECK (closed = 1));
        `),
	},
	{
		name: "10_contacts",
		sql: txn(`
            CREATE TABLE contacts (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, organization TEXT NOT NULL,
                phone TEXT NOT NULL, notes TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                search_name TEXT NOT NULL, search_organization TEXT NOT NULL
            );
            CREATE TABLE contact_addresses (
                address TEXT PRIMARY KEY COLLATE NOCASE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
                position INTEGER NOT NULL
            );
            CREATE INDEX idx_contact_addresses_contact ON contact_addresses(contact_id, position);
            CREATE INDEX idx_contacts_name ON contacts(search_name, id);
            CREATE INDEX idx_send_attempts_confirmed ON send_attempts(started_at DESC, id DESC) WHERE sent_id IS NOT NULL;
        `),
	},
	{
		name: "11_mail_activity",
		sql: txn(`
            CREATE TABLE mailbox_activity (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                revision INTEGER NOT NULL DEFAULT 0,
                received INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO mailbox_activity (id) VALUES (1);
            CREATE TABLE mail_arrivals (
                seq INTEGER PRIMARY KEY,
                email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_mail_arrivals_email ON mail_arrivals(email_id);
            CREATE INDEX idx_inbox_unread ON emails(id) WHERE folder_id = 'inbox' AND read = 0;
            CREATE TRIGGER mailbox_email_insert AFTER INSERT ON emails BEGIN
                UPDATE mailbox_activity
                SET revision = revision + 1, received = received + (NEW.ingest_key IS NOT NULL)
                WHERE id = 1;
                INSERT INTO mail_arrivals (seq, email_id)
                SELECT received, NEW.id FROM mailbox_activity WHERE id = 1 AND NEW.ingest_key IS NOT NULL;
                DELETE FROM mail_arrivals WHERE NEW.ingest_key IS NOT NULL
                    AND seq <= (SELECT received - 512 FROM mailbox_activity WHERE id = 1);
            END;
            ${["UPDATE", "DELETE"].map((action) => `
            CREATE TRIGGER mailbox_email_${action.toLowerCase()} AFTER ${action} ON emails BEGIN
                UPDATE mailbox_activity SET revision = revision + 1 WHERE id = 1;
            END;`).join("\n")}
            ${["INSERT", "UPDATE", "DELETE"].map((action) => `
            CREATE TRIGGER mailbox_folder_${action.toLowerCase()} AFTER ${action} ON folders BEGIN
                UPDATE mailbox_activity SET revision = revision + 1 WHERE id = 1;
            END;`).join("\n")}
        `),
	},
	{
		name: "12_mailbox_removal",
		sql: txn(`ALTER TABLE mailbox_lifecycle ADD COLUMN removing TEXT;`),
	},
	{
		name: "13_mail_identity",
		sql: txn(`
			ALTER TABLE emails ADD COLUMN envelope_to TEXT;
			ALTER TABLE emails ADD COLUMN identity_id TEXT;
			ALTER TABLE emails ADD COLUMN signature_body TEXT;
			ALTER TABLE send_attempts ADD COLUMN identity_id TEXT;
			ALTER TABLE send_attempts ADD COLUMN actor_id TEXT;
			ALTER TABLE send_attempts ADD COLUMN reservation TEXT;
		`),
	},
	{
		name: "14_postmaster",
		sql: txn(`
			ALTER TABLE emails ADD COLUMN smtp_sender TEXT;
			ALTER TABLE emails ADD COLUMN raw_size INTEGER;
			CREATE TABLE postmaster (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL);
			CREATE TABLE rule_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL,
				rule TEXT NOT NULL, revision INTEGER NOT NULL, message TEXT NOT NULL,
				action TEXT NOT NULL, result TEXT NOT NULL, diagnostic TEXT NOT NULL
			);
			CREATE TABLE rule_effects (
				key TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, at INTEGER NOT NULL,
				recipient TEXT, result TEXT NOT NULL
			);
			CREATE INDEX rule_effect_time ON rule_effects(at);
			CREATE INDEX rule_reply_time ON rule_effects(recipient, at);
		`),
	},
	{
		name: "15_rule_receipts",
		sql: txn(`
			ALTER TABLE rule_effects ADD COLUMN provider_id TEXT;
			ALTER TABLE rule_runs ADD COLUMN provider_id TEXT;
			CREATE INDEX rule_diagnostic ON rule_runs(diagnostic);
		`),
	},
	{
		name: "16_outbox",
		sql: txn(`
			CREATE TABLE outbox (
				id TEXT PRIMARY KEY, draft TEXT, actor TEXT NOT NULL, identity TEXT NOT NULL,
				revision INTEGER, created INTEGER NOT NULL, due INTEGER, state TEXT NOT NULL,
				version INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
				deferred INTEGER NOT NULL, subject TEXT NOT NULL, plan TEXT, bytes INTEGER NOT NULL, receipt TEXT, reason TEXT, token TEXT
			);
			CREATE INDEX outbox_deadlines ON outbox(due,id) WHERE due IS NOT NULL;
			CREATE INDEX outbox_due ON outbox(state,due);
			CREATE INDEX outbox_draft ON outbox(draft);
			CREATE TABLE submission_history(token TEXT PRIMARY KEY, job TEXT NOT NULL, started INTEGER NOT NULL, result TEXT NOT NULL, receipt TEXT);
			INSERT INTO folders(id,name,is_deletable) VALUES('~snoozed',
				CASE WHEN EXISTS(SELECT 1 FROM folders WHERE name='Snoozed') THEN '~snoozed-' || hex(randomblob(12)) ELSE 'Snoozed' END,0);
			-- desconta o incremento de mailbox_folder_insert pela pasta de sistema
			UPDATE mailbox_activity SET revision=revision-1 WHERE id=1;
			ALTER TABLE emails ADD COLUMN wake_at INTEGER;
			CREATE INDEX snooze_due ON emails(wake_at) WHERE wake_at IS NOT NULL;
			CREATE TRIGGER clear_snooze AFTER UPDATE OF folder_id ON emails
			WHEN NEW.folder_id <> '~snoozed' AND NEW.wake_at IS NOT NULL BEGIN
				UPDATE emails SET wake_at=NULL WHERE id=NEW.id;
			END;
		`),
	},
];
