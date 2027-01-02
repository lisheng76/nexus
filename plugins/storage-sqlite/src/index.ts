import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Context, Service } from "@deepseek-ai/cordis";

declare module "@deepseek-ai/cordis" {
  interface Context {
    db: SqliteDatabase;
  }
}

export interface StorageConfig {
  dataDir?: string;
}

const SCHEMA_VERSION = 1;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('superadmin','user')),
    status TEXT NOT NULL CHECK (status IN ('active','disabled')) DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_preferences (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('local','remote')),
    scope TEXT NOT NULL CHECK (scope IN ('system','user')),
    owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_grants (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, agent_id)
  );
  CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id TEXT,
    actor_username TEXT,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  `,
  `
  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New chat',
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
    content_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'done',
    error TEXT,
    agent_id TEXT,
    native_session_id TEXT,
    snapshot_id TEXT,
    run_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at);
  CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    message_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_attachments_session ON chat_attachments(session_id);
  CREATE TABLE IF NOT EXISTS chat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_events_session ON chat_events(session_id, id);
  CREATE TABLE IF NOT EXISTS chat_agent_state (
    session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    native_session_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, agent_id)
  );
  CREATE TABLE IF NOT EXISTS workspace_snapshots (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    file_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspace_snapshot_files (
    snapshot_id TEXT NOT NULL REFERENCES workspace_snapshots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    mode INTEGER NOT NULL DEFAULT 420,
    PRIMARY KEY (snapshot_id, path)
  );
  `,
  `
  ALTER TABLE chat_messages ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE IF NOT EXISTS friend_requests (
    id TEXT PRIMARY KEY,
    from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','cancelled')),
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    responded_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_user_id, status);
  CREATE TABLE IF NOT EXISTS friendships (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, friend_user_id)
  );
  CREATE TABLE IF NOT EXISTS invite_links (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    max_uses INTEGER,
    uses INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channel_contacts (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id TEXT,
    channel TEXT NOT NULL DEFAULT 'generic',
    external_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    linked_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(channel, external_id)
  );
  CREATE TABLE IF NOT EXISTS llm_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'openai-compatible',
    base_url TEXT NOT NULL DEFAULT '',
    api_key_encrypted TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    scope TEXT NOT NULL DEFAULT 'user' CHECK (scope IN ('system','admin','user')),
    owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rollback_points (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('chat','group')),
    session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    target_message_id TEXT NOT NULL,
    before_snapshot_id TEXT NOT NULL,
    target_snapshot_id TEXT NOT NULL,
    hidden_message_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    reverted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_rollback_session ON rollback_points(session_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS group_sessions (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New group',
    mode TEXT NOT NULL DEFAULT 'sequential' CHECK (mode IN ('sequential','parallel')),
    share_context INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
    member_type TEXT NOT NULL CHECK (member_type IN ('agent','user','channel_contact')),
    member_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL DEFAULT '{}',
    order_index INTEGER NOT NULL DEFAULT 0,
    added_at TEXT NOT NULL,
    PRIMARY KEY (group_id, member_type, member_id)
  );
  CREATE TABLE IF NOT EXISTS group_messages (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
    sender_type TEXT NOT NULL CHECK (sender_type IN ('user','agent','channel_contact','system')),
    sender_id TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '',
    content_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'done',
    error TEXT,
    agent_id TEXT,
    snapshot_id TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    run_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_messages_group ON group_messages(group_id, created_at);
  CREATE TABLE IF NOT EXISTS channel_configs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'generic',
    enabled INTEGER NOT NULL DEFAULT 1,
    token TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channel_group_bindings (
    channel_id TEXT NOT NULL REFERENCES channel_configs(id) ON DELETE CASCADE,
    external_group_id TEXT NOT NULL,
    group_id TEXT NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, external_group_id)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS external_plugins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '0.0.0',
    description TEXT NOT NULL DEFAULT '',
    entry_path TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'upload',
    installed_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE llm_providers ADD COLUMN default_model TEXT NOT NULL DEFAULT '';
  `,
  `
  CREATE TABLE IF NOT EXISTS user_agent_settings (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    llm_provider_id TEXT NOT NULL DEFAULT '',
    llm_model TEXT NOT NULL DEFAULT '',
    custom_instruction TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, agent_id)
  );
  `,
  `
  ALTER TABLE user_agent_settings ADD COLUMN alias TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE chat_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_sessions ADD COLUMN share_token TEXT NOT NULL DEFAULT '';
  CREATE INDEX IF NOT EXISTS idx_chat_sessions_share ON chat_sessions(share_token);
  `,
  `
  PRAGMA defer_foreign_keys = ON;
  CREATE TABLE users_new (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('superadmin','admin','user')),
    status TEXT NOT NULL CHECK (status IN ('active','disabled')) DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  );
  INSERT INTO users_new (id, username, display_name, password_hash, role, status, created_at, updated_at, last_login_at)
    SELECT id, username, display_name, password_hash, role, status, created_at, updated_at, last_login_at FROM users;
  DROP TABLE users;
  ALTER TABLE users_new RENAME TO users;
  CREATE TABLE IF NOT EXISTS local_device (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    device_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    token TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    relay_url TEXT NOT NULL DEFAULT 'http://82.157.11.229:8090/',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    port INTEGER NOT NULL DEFAULT 8091,
    public_key TEXT NOT NULL DEFAULT '',
    token TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'relay',
    online INTEGER NOT NULL DEFAULT 0,
    last_seen TEXT,
    observed_ip TEXT NOT NULL DEFAULT '',
    relay_url TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS remote_friends (
    device_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (device_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS remote_friend_requests (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    from_user_id TEXT NOT NULL,
    from_username TEXT NOT NULL DEFAULT '',
    from_display_name TEXT NOT NULL DEFAULT '',
    to_user_id TEXT NOT NULL,
    to_username TEXT NOT NULL DEFAULT '',
    to_display_name TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL DEFAULT 'out' CHECK (direction IN ('in','out')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','cancelled')),
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    responded_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_remote_friend_requests_to ON remote_friend_requests(to_user_id, status);
  CREATE TABLE IF NOT EXISTS remote_friend_invites (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    expires_at TEXT,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE llm_providers ADD COLUMN federation_device_id TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE users ADD COLUMN can_run_commands INTEGER NOT NULL DEFAULT 0;
  `,
  `
  PRAGMA defer_foreign_keys = ON;
  CREATE TABLE llm_providers_new (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'openai-compatible',
    base_url TEXT NOT NULL DEFAULT '',
    api_key_encrypted TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    scope TEXT NOT NULL DEFAULT 'user' CHECK (scope IN ('system','admin','user')),
    owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    default_model TEXT NOT NULL DEFAULT '',
    federation_device_id TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO llm_providers_new (id, name, kind, base_url, api_key_encrypted, models_json, scope, owner_user_id, enabled, created_at, updated_at, default_model, federation_device_id)
    SELECT id, name, kind, base_url, api_key_encrypted, models_json, scope, owner_user_id, enabled, created_at, updated_at, default_model, federation_device_id FROM llm_providers;
  DROP TABLE llm_providers;
  ALTER TABLE llm_providers_new RENAME TO llm_providers;
  `
];

export class SqliteDatabase extends Service {
  static inject = [] as string[];
  readonly dataDir: string;
  readonly raw: DatabaseSync;

  constructor(ctx: Context, config: StorageConfig = {}) {
    super(ctx, "db");
    this.dataDir = resolve(config.dataDir || process.env.NEXUS_DATA_DIR || join(process.cwd(), "data"));
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(join(this.dataDir, "workspaces"), { recursive: true });
    this.raw = new DatabaseSync(join(this.dataDir, "nexus.db"));
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const row = this.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    const current = Number(row?.value || 0);
    for (let i = current; i < MIGRATIONS.length; i++) {
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        this.raw.exec(MIGRATIONS[i]);
        this.raw.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(i + 1));
        this.raw.exec("COMMIT");
      } catch (error) {
        this.raw.exec("ROLLBACK");
        throw error;
      }
    }
    if (current < SCHEMA_VERSION && current === 0) {
      this.raw.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    }
  }

  get<T = any>(sql: string, ...params: any[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = any>(sql: string, ...params: any[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: any[]): { changes: number; lastInsertRowid: number } {
    const result = this.raw.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.raw.exec("COMMIT");
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  workspaceDir(userId: string): string {
    const dir = join(this.dataDir, "workspaces", userId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
}

export default SqliteDatabase;
