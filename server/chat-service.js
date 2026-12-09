/**
 * ChatService — protocol-independent core logic.
 *
 * Both application-layer protocols (MCP over WebSocket, JSON over HTTP/SSE)
 * call into this class. Each live client is represented by a "Connection"
 * object that the protocol adapter creates:
 *
 *   {
 *     id, protocol, user,                 // user = {id, username, displayName}
 *     deliverMessage(messageDto),         // push one chat message to the client
 *     deliverEvent(type, data),           // push presence / conversation events
 *   }
 *
 * This keeps fan-out, validation and storage in ONE place, so both protocols
 * behave identically and messages flow between them (a phone on MCP can talk
 * to a phone on SSE).
 */

export const MAX_BODY_CHARS = 4000;
export const SYNC_PAGE_SIZE = 500;

export class ChatError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class ChatService {
  constructor(repo, metrics) {
    this.repo = repo;
    this.metrics = metrics;
    /** userId -> Set<Connection>  (one user may have several devices) */
    this.connections = new Map();
  }

  // ---------------- connection registry ----------------

  addConnection(conn) {
    let set = this.connections.get(conn.user.id);
    if (!set) this.connections.set(conn.user.id, (set = new Set()));
    set.add(conn);
    console.log(`[+] ${conn.user.username} connected via ${conn.protocol} (${conn.remote})`);
    this.broadcastPresence();
  }

  removeConnection(conn) {
    const set = this.connections.get(conn.user.id);
    if (!set || !set.delete(conn)) return;
    if (set.size === 0) {
      this.connections.delete(conn.user.id);
      this.repo.setLastSeen(conn.user.id, Date.now()); // last device left => "last seen"
    }
    console.log(`[-] ${conn.user.username} disconnected from ${conn.protocol}`);
    this.broadcastPresence();
  }

  onlineUsernames() {
    const names = [];
    for (const set of this.connections.values()) {
      const first = set.values().next().value;
      if (first) names.push(first.user.username);
    }
    return names.sort();
  }

  /**
   * Calls fn(conn) for every connection of the given users. A failure on one
   * socket (e.g. a phone that just walked out of Wi-Fi range) is caught and
   * logged so it never disrupts delivery to the other clients.
   */
  forEachConnectionOf(userIds, fn) {
    for (const uid of userIds) {
      for (const conn of this.connections.get(uid) ?? []) {
        try {
          fn(conn);
        } catch (err) {
          this.metrics.error(conn.protocol);
          console.warn(`delivery to ${conn.user.username}/${conn.protocol} failed: ${err.message}`);
        }
      }
    }
  }

  presence() {
    return { online: this.onlineUsernames(), lastSeen: this.repo.lastSeenMap() };
  }

  broadcastPresence() {
    const data = this.presence();
    this.forEachConnectionOf([...this.connections.keys()], (c) => c.deliverEvent('presence', data));
  }

  /** User ids of a conversation's members, after checking `user` belongs to it. */
  membersFor(user, convId) {
    convId = Number(convId);
    if (!Number.isInteger(convId)) throw new ChatError('BAD_CONV', 'Conversation id must be an integer');
    if (!this.repo.isMember(convId, user.id)) throw new ChatError('FORBIDDEN', 'Not a member of this conversation', 403);
    return { convId, memberIds: this.repo.memberIds(convId) };
  }

  // ---------------- typing indicator ----------------

  /**
   * "Ali is typing…". Not stored: it is only forwarded to the OTHER members
   * who are online right now. Clients expire it after a few seconds, so a lost
   * "stopped typing" can never leave the indicator stuck.
   */
  setTyping(user, convId, typing) {
    const c = this.membersFor(user, convId);
    const others = c.memberIds.filter((id) => id !== user.id);
    const data = { convId: c.convId, username: user.username, displayName: user.displayName, typing: !!typing };
    this.forEachConnectionOf(others, (conn) => conn.deliverEvent('typing', data));
  }

  // ---------------- delivery / read receipts ----------------

  /**
   * A client confirms it has RECEIVED (kind = "delivered") or SHOWN on screen
   * (kind = "read") every message of a conversation up to `seq`. One cursor per
   * member is enough because seq numbers are ordered — no per-message rows.
   * The new cursors are pushed to every member so senders see ✓✓ live.
   */
  receipt(user, convId, kind, seq) {
    if (kind !== 'delivered' && kind !== 'read') throw new ChatError('BAD_KIND', 'kind must be delivered or read');
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq < 0) throw new ChatError('BAD_SEQ', 'seq must be a positive integer');
    const c = this.membersFor(user, convId);
    const r = this.repo.updateReceipt(c.convId, user.id, kind, seq);
    if (r.changed) {
      const data = { convId: c.convId, username: user.username, deliveredSeq: r.deliveredSeq, readSeq: r.readSeq };
      this.forEachConnectionOf(c.memberIds, (conn) => conn.deliverEvent('receipt', data));
    }
    return r;
  }

  // ---------------- messages ----------------

  /**
   * Validates, stores and fans out a message.
   * Idempotent: sending the same `uuid` twice returns the stored message and
   * does NOT deliver it again (guarantees "no duplication").
   */
  sendMessage(user, { uuid, convId, body, clientTs }) {
    uuid = String(uuid ?? '');
    convId = Number(convId);
    body = String(body ?? '');
    if (!/^[0-9a-fA-F-]{8,64}$/.test(uuid)) throw new ChatError('BAD_ID', 'Message id must be a UUID');
    if (!Number.isInteger(convId)) throw new ChatError('BAD_CONV', 'Conversation id must be an integer');
    if (!body.trim()) throw new ChatError('EMPTY', 'Message is empty');
    if (body.length > MAX_BODY_CHARS) throw new ChatError('TOO_LONG', `Max ${MAX_BODY_CHARS} characters`);
    if (!this.repo.isMember(convId, user.id)) throw new ChatError('FORBIDDEN', 'Not a member of this conversation', 403);

    const ts = Number(clientTs);
    const { message, duplicate, senderId } = this.repo.insertMessage({
      uuid,
      convId,
      senderId: user.id,
      body,
      clientTs: Number.isFinite(ts) ? ts : null,
    });
    if (senderId !== user.id) throw new ChatError('BAD_ID', 'Id already used by someone else', 409);

    if (!duplicate) {
      // Deliver to every member, including the sender's OTHER devices.
      this.forEachConnectionOf(this.repo.memberIds(convId), (c) => c.deliverMessage(message));
    } else {
      this.metrics.duplicateSuppressed();
    }
    return { message, duplicate };
  }

  /** One page of messages the user has not seen yet (seq > since). */
  syncPage(user, since) {
    since = Math.max(0, Number(since) || 0);
    const messages = this.repo.messagesSince(user.id, since, SYNC_PAGE_SIZE);
    const last = messages.length ? messages[messages.length - 1].seq : since;
    return { messages, last, more: messages.length === SYNC_PAGE_SIZE };
  }

  // ---------------- conversations ----------------

  listConversations(user) {
    return this.repo.conversationsOf(user.id);
  }

  createDirect(user, otherUsername) {
    const other = this.repo.findUserByName(String(otherUsername ?? '').trim());
    if (!other) throw new ChatError('NO_USER', 'No such user', 404);
    if (other.id === user.id) throw new ChatError('SELF', 'You cannot start a chat with yourself');
    const { id, created } = this.repo.getOrCreateDirect(user.id, other.id, user.id);
    const conv = this.repo.conversationDto(id);
    if (created) this.announceConversation(conv, id);
    return conv;
  }

  createGroup(user, name, usernames) {
    name = String(name ?? '').trim();
    if (!name || name.length > 40) throw new ChatError('BAD_NAME', 'Group name must be 1-40 characters');
    if (!Array.isArray(usernames) || usernames.length === 0) throw new ChatError('NO_MEMBERS', 'Pick at least one member');
    const ids = usernames.map((u) => {
      const row = this.repo.findUserByName(String(u).trim());
      if (!row) throw new ChatError('NO_USER', `No such user: ${u}`, 404);
      return row.id;
    });
    const id = this.repo.createGroup(name, ids, user.id);
    const conv = this.repo.conversationDto(id);
    this.announceConversation(conv, id);
    return conv;
  }

  /** Tell all online members that a new conversation exists (no refresh needed). */
  announceConversation(conv, convId) {
    this.forEachConnectionOf(this.repo.memberIds(convId), (c) => c.deliverEvent('conversation', conv));
  }
}
