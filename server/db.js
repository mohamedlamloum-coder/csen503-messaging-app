/**
 * Persistence layer (Additional feature #1: registration + persistent storage).
 *
 * Uses SQLite through Node's built-in `node:sqlite` module, so the whole
 * message history survives server restarts and can be fetched from any device.
 *
 * Key design decision: every message gets a GLOBAL, strictly increasing
 * sequence number (`seq`). Clients only need to remember the last seq they saw
 * to ask "what did I miss?" after being offline. The client-generated `uuid`
 * is UNIQUE, which makes re-sending the same message harmless (no duplicates).
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;   -- WAL + NORMAL: safe against app crashes, much faster commits
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY,
  username     TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  pass_hash    TEXT NOT NULL,
  salt         TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

-- kind = 'direct' (exactly two members) or 'group' (any number, Additional feature #2)
CREATE TABLE IF NOT EXISTS conversations (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  name       TEXT,
  direct_key TEXT UNIQUE,          -- "smallerId:biggerId" so a DM pair exists only once
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  conv_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (conv_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,   -- global ordering + sync cursor
  uuid      TEXT NOT NULL UNIQUE,                -- client id => idempotent sends
  conv_id   INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id),
  body      TEXT NOT NULL,
  client_ts INTEGER,
  server_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, seq);
`;

/** Shape that is sent to clients for one message. */
function toMessageDto(row) {
  return {
    seq: row.seq,
    id: row.uuid,
    convId: row.conv_id,
    from: row.sender,
    body: row.body,
    clientTs: row.client_ts,
    serverTs: row.server_ts,
  };
}

export class Repository {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    this.migrate();

    // Prepared statements are compiled once and reused (faster + safe from SQL injection).
    const p = (sql) => this.db.prepare(sql);
    this.stmt = {
      insertUser: p(`INSERT INTO users (username, display_name, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)`),
      userByName: p(`SELECT * FROM users WHERE username = ?`),
      userById: p(`SELECT id, username, display_name FROM users WHERE id = ?`),
      allUsers: p(`SELECT username, display_name FROM users ORDER BY username`),
      insertSession: p(`INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)`),
      userByToken: p(`SELECT u.id, u.username, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`),
      deleteSession: p(`DELETE FROM sessions WHERE token = ?`),
      insertConv: p(`INSERT INTO conversations (kind, name, direct_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)`),
      convByDirectKey: p(`SELECT id FROM conversations WHERE direct_key = ?`),
      convById: p(`SELECT * FROM conversations WHERE id = ?`),
      insertMember: p(`INSERT OR IGNORE INTO members (conv_id, user_id) VALUES (?, ?)`),
      isMember: p(`SELECT 1 FROM members WHERE conv_id = ? AND user_id = ?`),
      memberIds: p(`SELECT user_id FROM members WHERE conv_id = ?`),
      membersOf: p(`SELECT u.username, u.display_name, m.delivered_seq, m.read_seq FROM members m JOIN users u ON u.id = m.user_id WHERE m.conv_id = ? ORDER BY u.username`),
      setLastSeen: p(`UPDATE users SET last_seen = ? WHERE id = ?`),
      lastSeenAll: p(`SELECT username, last_seen FROM users WHERE last_seen IS NOT NULL`),
      maxSeqOfConv: p(`SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE conv_id = ?`),
      receiptOf: p(`SELECT delivered_seq, read_seq FROM members WHERE conv_id = ? AND user_id = ?`),
      updateReceipt: p(`UPDATE members SET delivered_seq = MAX(delivered_seq, ?), read_seq = MAX(read_seq, ?) WHERE conv_id = ? AND user_id = ?`),
      convsOfUser: p(`SELECT c.* FROM conversations c JOIN members m ON m.conv_id = c.id WHERE m.user_id = ? ORDER BY c.id`),
      insertMessage: p(`INSERT INTO messages (uuid, conv_id, sender_id, body, client_ts, server_ts) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uuid) DO NOTHING`),
      messageByUuid: p(`SELECT m.*, u.username AS sender FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.uuid = ?`),
      messagesSince: p(`
        SELECT m.*, u.username AS sender
        FROM messages m
        JOIN members mb ON mb.conv_id = m.conv_id AND mb.user_id = ?
        JOIN users u ON u.id = m.sender_id
        WHERE m.seq > ?
        ORDER BY m.seq
        LIMIT ?`),
      countMessages: p(`SELECT COUNT(*) AS n FROM messages`),
    };
  }

  // ---------- users & sessions ----------
  createUser(username, displayName, passHash, salt) {
    const r = this.stmt.insertUser.run(username, displayName, passHash, salt, Date.now());
    return Number(r.lastInsertRowid);
  }
  findUserByName(username) { return this.stmt.userByName.get(username); }
  findUserById(id) { return this.stmt.userById.get(id); }
  listUsers() { return this.stmt.allUsers.all().map((u) => ({ username: u.username, displayName: u.display_name })); }
  createSession(token, userId) { this.stmt.insertSession.run(token, userId, Date.now()); }
  findUserByToken(token) { return this.stmt.userByToken.get(token); }
  deleteSession(token) { this.stmt.deleteSession.run(token); }

  // ---------- conversations ----------
  /** Returns the existing DM between two users or creates it. */
  getOrCreateDirect(userA, userB, createdBy) {
    const key = [userA, userB].sort((a, b) => a - b).join(':');
    const existing = this.stmt.convByDirectKey.get(key);
    if (existing) return { id: existing.id, created: false };
    const id = this.transaction(() => {
      const convId = Number(this.stmt.insertConv.run('direct', null, key, createdBy, Date.now()).lastInsertRowid);
      this.stmt.insertMember.run(convId, userA);
      this.stmt.insertMember.run(convId, userB);
      return convId;
    });
    return { id, created: true };
  }

  createGroup(name, memberIds, createdBy) {
    return this.transaction(() => {
      const convId = Number(this.stmt.insertConv.run('group', name, null, createdBy, Date.now()).lastInsertRowid);
      for (const uid of new Set([createdBy, ...memberIds])) this.stmt.insertMember.run(convId, uid);
      return convId;
    });
  }

  isMember(convId, userId) { return !!this.stmt.isMember.get(convId, userId); }
  memberIds(convId) { return this.stmt.memberIds.all(convId).map((r) => r.user_id); }

  /** Conversation shape sent to clients. */
  conversationDto(convId) {
    const c = this.stmt.convById.get(convId);
    if (!c) return null;
    return {
      id: c.id,
      kind: c.kind,
      name: c.name,
      members: this.stmt.membersOf.all(convId).map((u) => ({
        username: u.username,
        displayName: u.display_name,
        deliveredSeq: u.delivered_seq, // highest seq this member's device has received
        readSeq: u.read_seq, //           highest seq this member has seen on screen
      })),
    };
  }

  // ---------------- receipts & last seen ----------------
  /**
   * Moves a member's delivered/read cursor forward (never backwards).
   * "read" implies "delivered". The cursor is capped at the newest message of
   * the conversation, so a client cannot claim to have seen the future.
   * @returns {{deliveredSeq:number, readSeq:number, changed:boolean}}
   */
  updateReceipt(convId, userId, kind, seq) {
    const capped = Math.min(Math.max(0, seq), this.stmt.maxSeqOfConv.get(convId).s);
    const before = this.stmt.receiptOf.get(convId, userId);
    this.stmt.updateReceipt.run(capped, kind === 'read' ? capped : 0, convId, userId);
    const after = this.stmt.receiptOf.get(convId, userId);
    return {
      deliveredSeq: after.delivered_seq,
      readSeq: after.read_seq,
      changed: after.delivered_seq !== before.delivered_seq || after.read_seq !== before.read_seq,
    };
  }

  setLastSeen(userId, ts) { this.stmt.setLastSeen.run(ts, userId); }
  /** { username: timestamp } for every user that has ever disconnected. */
  lastSeenMap() { return Object.fromEntries(this.stmt.lastSeenAll.all().map((r) => [r.username, r.last_seen])); }

  /** Adds columns introduced after the first release, so old chat.db files keep working. */
  migrate() {
    const hasColumn = (table, col) => this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!hasColumn('users', 'last_seen')) this.db.exec(`ALTER TABLE users ADD COLUMN last_seen INTEGER`);
    if (!hasColumn('members', 'delivered_seq')) this.db.exec(`ALTER TABLE members ADD COLUMN delivered_seq INTEGER NOT NULL DEFAULT 0`);
    if (!hasColumn('members', 'read_seq')) this.db.exec(`ALTER TABLE members ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0`);
  }
  conversationsOf(userId) { return this.stmt.convsOfUser.all(userId).map((c) => this.conversationDto(c.id)); }

  // ---------- messages ----------
  /**
   * Stores a message. If the uuid was already stored (client retry), the
   * original row is returned with duplicate=true and nothing new is written.
   */
  insertMessage({ uuid, convId, senderId, body, clientTs }) {
    const r = this.stmt.insertMessage.run(uuid, convId, senderId, body, clientTs ?? null, Date.now());
    const row = this.stmt.messageByUuid.get(uuid);
    return { message: toMessageDto(row), duplicate: r.changes === 0, senderId: row.sender_id };
  }

  /** Messages visible to `userId` with seq > since (one page). */
  messagesSince(userId, since, limit) {
    return this.stmt.messagesSince.all(userId, since, limit).map(toMessageDto);
  }

  countMessages() { return this.stmt.countMessages.get().n; }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
