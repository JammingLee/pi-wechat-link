import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ILinkMessage, InboundRecord, RefMessage, SessionMapping } from "../types.js";
import { isProcessAlive, nowMs } from "../util.js";

interface InboundRow {
  id: number;
  account_id: string;
  peer_id: string;
  message_id: string;
  payload: string;
  state: InboundRecord["state"];
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  account_id: string;
  peer_id: string;
  session_path: string;
  title: string;
  updated_at: number;
}

export interface OutboxRecord {
  id: number;
  accountId: string;
  peerId: string;
  clientId: string;
  text: string;
  attempts: number;
  nextAttempt: number;
  lastError: string | null;
}

function mapInbound(row: InboundRow): InboundRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    peerId: row.peer_id,
    messageId: row.message_id,
    payload: row.payload,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSession(row: SessionRow): SessionMapping {
  return {
    accountId: row.account_id,
    peerId: row.peer_id,
    sessionPath: row.session_path,
    title: row.title,
    updatedAt: row.updated_at,
  };
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_tokens (
        account_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        token TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, peer_id)
      );
      CREATE TABLE IF NOT EXISTS ref_messages (
        message_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, peer_id, message_key)
      );
      CREATE TABLE IF NOT EXISTS inbound (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'interrupted', 'done')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (account_id, peer_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS recent_messages (
        message_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        account_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        session_path TEXT NOT NULL,
        title TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, peer_id)
      );
      CREATE TABLE IF NOT EXISTS leases (
        resource TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        pid INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        client_id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_state ON inbound(state, created_at);
      CREATE INDEX IF NOT EXISTS idx_outbox_state ON outbox(state, next_attempt);
    `);
    this.interruptProcessing();
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  acceptMessages(accountId: string, messages: ILinkMessage[], cursor?: string): InboundRecord[] {
    return this.transaction(() => {
      if (cursor) this.setMeta(`cursor:${accountId}`, cursor);
      const accepted: InboundRecord[] = [];
      const timestamp = nowMs();
      for (const message of messages) {
        const peerId = String(message.from_user_id || "").trim();
        if (!peerId) continue;
        const payload = JSON.stringify(message);
        const rawId = message.message_id ?? message.item_list?.find((item) => item.msg_id != null)?.msg_id;
        const messageId = rawId != null && String(rawId).trim()
          ? String(rawId).trim()
          : `sha256:${createHash("sha256").update(payload).digest("hex")}`;
        const messageKey = `${accountId}:${peerId}:${messageId}`;
        const recent = this.db.prepare("SELECT 1 FROM recent_messages WHERE message_key = ?").get(messageKey);
        const existing = this.db.prepare("SELECT 1 FROM inbound WHERE account_id = ? AND peer_id = ? AND message_id = ?").get(accountId, peerId, messageId);
        if (recent || existing) continue;
        this.db.prepare(`
          INSERT INTO inbound(account_id, peer_id, message_id, payload, state, created_at, updated_at)
          VALUES(?, ?, ?, ?, 'pending', ?, ?)
        `).run(accountId, peerId, messageId, payload, timestamp, timestamp);
        this.db.prepare("INSERT OR REPLACE INTO recent_messages(message_key, created_at) VALUES(?, ?)").run(messageKey, timestamp);
        const row = this.db.prepare("SELECT * FROM inbound WHERE account_id = ? AND peer_id = ? AND message_id = ?").get(accountId, peerId, messageId) as unknown as InboundRow;
        accepted.push(mapInbound(row));
      }
      this.db.prepare("DELETE FROM recent_messages WHERE message_key NOT IN (SELECT message_key FROM recent_messages ORDER BY created_at DESC LIMIT 10000)").run();
      return accepted;
    });
  }

  nextPending(): InboundRecord | undefined {
    const row = this.db.prepare("SELECT * FROM inbound WHERE state = 'pending' ORDER BY created_at, id LIMIT 1").get() as InboundRow | undefined;
    return row ? mapInbound(row) : undefined;
  }

  listPending(): InboundRecord[] {
    const rows = this.db.prepare("SELECT * FROM inbound WHERE state = 'pending' ORDER BY created_at, id").all() as unknown as InboundRow[];
    return rows.map(mapInbound);
  }

  markProcessing(id: number): boolean {
    const result = this.db.prepare("UPDATE inbound SET state = 'processing', updated_at = ? WHERE id = ? AND state = 'pending'").run(nowMs(), id);
    return Number(result.changes) === 1;
  }

  markDone(id: number): void {
    this.db.prepare("UPDATE inbound SET state = 'done', updated_at = ? WHERE id = ?").run(nowMs(), id);
    this.db.prepare("DELETE FROM inbound WHERE id = ? AND state = 'done'").run(id);
  }

  markPending(id: number): void {
    this.db.prepare("UPDATE inbound SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'processing'").run(nowMs(), id);
  }

  private interruptProcessing(): void {
    this.db.prepare("UPDATE inbound SET state = 'interrupted', updated_at = ? WHERE state = 'processing'").run(nowMs());
  }

  cleanupInterruptedInbound(): number {
    const cutoff = nowMs() - 24 * 60 * 60 * 1000;
    const result = this.db.prepare("DELETE FROM inbound WHERE state = 'interrupted' AND updated_at < ?").run(cutoff);
    return Number(result.changes);
  }

  recoverSendingOutbox(): number {
    const result = this.db.prepare("UPDATE outbox SET state = 'pending', attempts = 0, next_attempt = 0, last_error = NULL, updated_at = ? WHERE state = 'sending'").run(nowMs());
    return Number(result.changes);
  }

  cacheRefMessage(accountId: string, peerId: string, key: string, ref: RefMessage): void {
    const timestamp = nowMs();
    this.db.prepare(`
      INSERT INTO ref_messages(message_key, account_id, peer_id, payload, created_at) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(account_id, peer_id, message_key) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at
    `).run(key, accountId, peerId, JSON.stringify(ref), timestamp);
    this.db.prepare("DELETE FROM ref_messages WHERE rowid NOT IN (SELECT rowid FROM ref_messages ORDER BY created_at DESC LIMIT 1000)").run();
  }

  getRefMessage(accountId: string, peerId: string, key: string): RefMessage | undefined {
    const row = this.db.prepare("SELECT payload FROM ref_messages WHERE account_id = ? AND peer_id = ? AND message_key = ?").get(accountId, peerId, key) as { payload: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.payload) as RefMessage; } catch { return undefined; }
  }

  setContextToken(accountId: string, peerId: string, token: string): void {
    this.db.prepare(`
      INSERT INTO context_tokens(account_id, peer_id, token, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(account_id, peer_id) DO UPDATE SET token = excluded.token, updated_at = excluded.updated_at
    `).run(accountId, peerId, token, nowMs());
  }

  getContextToken(accountId: string, peerId: string): string | undefined {
    const row = this.db.prepare("SELECT token FROM context_tokens WHERE account_id = ? AND peer_id = ?").get(accountId, peerId) as { token: string } | undefined;
    return row?.token;
  }

  upsertSession(accountId: string, peerId: string, sessionPath: string, title: string): void {
    this.db.prepare(`
      INSERT INTO sessions(account_id, peer_id, session_path, title, updated_at) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(account_id, peer_id) DO UPDATE SET session_path = excluded.session_path, title = excluded.title, updated_at = excluded.updated_at
    `).run(accountId, peerId, sessionPath, title, nowMs());
  }

  getSession(accountId: string, peerId: string): SessionMapping | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE account_id = ? AND peer_id = ?").get(accountId, peerId) as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  findSessionByPath(sessionPath: string): SessionMapping | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE session_path = ? ORDER BY updated_at DESC LIMIT 1").get(sessionPath) as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }

  listSessions(): SessionMapping[] {
    return (this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as unknown as SessionRow[]).map(mapSession);
  }

  tryAcquireLease(resource: string, owner: string, pid: number): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT owner, pid, updated_at FROM leases WHERE resource = ?").get(resource) as { owner: string; pid: number; updated_at: number } | undefined;
      const alive = row ? isProcessAlive(row.pid) && nowMs() - row.updated_at <= 60_000 : false;
      if (row && row.owner !== owner && alive) return false;
      this.db.prepare(`
        INSERT INTO leases(resource, owner, pid, updated_at) VALUES(?, ?, ?, ?)
        ON CONFLICT(resource) DO UPDATE SET owner = excluded.owner, pid = excluded.pid, updated_at = excluded.updated_at
      `).run(resource, owner, pid, nowMs());
      return true;
    });
  }

  releaseLease(resource: string, owner: string): void {
    this.db.prepare("DELETE FROM leases WHERE resource = ? AND owner = ?").run(resource, owner);
  }

  getLease(resource: string): { owner: string; pid: number; updatedAt: number } | undefined {
    const row = this.db.prepare("SELECT owner, pid, updated_at FROM leases WHERE resource = ?").get(resource) as { owner: string; pid: number; updated_at: number } | undefined;
    return row ? { owner: row.owner, pid: row.pid, updatedAt: row.updated_at } : undefined;
  }

  enqueueOutbox(accountId: string, peerId: string, clientId: string, text: string): void {
    const timestamp = nowMs();
    this.db.prepare(`
      INSERT OR IGNORE INTO outbox(account_id, peer_id, client_id, text, state, attempts, next_attempt, created_at, updated_at)
      VALUES(?, ?, ?, ?, 'pending', 0, 0, ?, ?)
    `).run(accountId, peerId, clientId, text, timestamp, timestamp);
  }

  nextOutbox(): OutboxRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM outbox
      WHERE state IN ('pending', 'sending') AND next_attempt <= ?
      ORDER BY created_at, id LIMIT 1
    `).get(nowMs()) as {
      id: number; account_id: string; peer_id: string; client_id: string; text: string; attempts: number; next_attempt: number; last_error: string | null;
    } | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      accountId: row.account_id,
      peerId: row.peer_id,
      clientId: row.client_id,
      text: row.text,
      attempts: row.attempts,
      nextAttempt: row.next_attempt,
      lastError: row.last_error,
    };
  }

  markOutboxSending(id: number): void {
    this.db.prepare("UPDATE outbox SET state = 'sending', updated_at = ? WHERE id = ?").run(nowMs(), id);
  }

  markOutboxSent(id: number): void {
    this.db.prepare("UPDATE outbox SET state = 'sent', updated_at = ? WHERE id = ?").run(nowMs(), id);
  }

  markOutboxFailed(id: number, error: string): void {
    this.db.prepare("UPDATE outbox SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run(error, nowMs(), id);
  }

  rescheduleOutbox(id: number, attempts: number, nextAttempt: number, error: string): void {
    this.db.prepare("UPDATE outbox SET state = 'pending', attempts = ?, next_attempt = ?, last_error = ?, updated_at = ? WHERE id = ?").run(attempts, nextAttempt, error, nowMs(), id);
  }

  cleanupOutbox(): { deletedSent: number; deletedFailed: number } {
    const sentCutoff = nowMs() - 7 * 24 * 60 * 60 * 1000;
    const failedCutoff = nowMs() - 3 * 24 * 60 * 60 * 1000;
    const deleteSent = this.db.prepare("DELETE FROM outbox WHERE state = 'sent' AND updated_at < ?").run(sentCutoff);
    const deleteFailed = this.db.prepare("DELETE FROM outbox WHERE state = 'failed' AND updated_at < ?").run(failedCutoff);
    return {
      deletedSent: Number(deleteSent.changes),
      deletedFailed: Number(deleteFailed.changes),
    };
  }

  status(): { pending: number; processing: number; interrupted: number; outboxPending: number; sessions: number } {
    const count = (table: string, condition: string) => {
      const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${condition}`).get() as { count: number };
      return Number(row.count);
    };
    return {
      pending: count("inbound", "state = 'pending'"),
      processing: count("inbound", "state = 'processing'"),
      interrupted: count("inbound", "state = 'interrupted'"),
      outboxPending: count("outbox", "state IN ('pending', 'sending')"),
      sessions: count("sessions", "1 = 1"),
    };
  }
}
