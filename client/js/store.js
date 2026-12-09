/**
 * Local message store (per user, kept in localStorage).
 *
 *  - messages: uuid -> message. Keyed by the client-generated uuid, so the
 *    same message can arrive twice (ACK + MSG, sync replay, retry) and still
 *    be shown once  =>  "no message duplication" on screen.
 *  - outbox: messages typed by this user that the server has not ACKed yet.
 *    They survive page reloads and are re-sent on reconnect  =>  "no message loss".
 *  - lastSeq: highest seq received IN ORDER from the server stream. It is the
 *    cursor sent with SYNC / since= when reconnecting.
 */
export class Store {
  constructor(username) {
    this.key = `csen503-chat:${username}`;
    const saved = safeParse(localStorage.getItem(this.key));
    this.messages = new Map(Object.entries(saved?.messages ?? {}));
    this.outbox = saved?.outbox ?? [];
    this.lastSeq = saved?.lastSeq ?? 0;
    this.unread = saved?.unread ?? {};
    this.saveTimer = null;
  }

  /**
   * Add a message coming from the server.
   * @param {object} m          message DTO
   * @param {boolean} fromStream true if it came from the ordered stream (MSG / SSE)
   * @returns {boolean} true if it was new
   */
  addMessage(m, fromStream) {
    // Only the ordered stream may move the sync cursor; an ACK for seq 50 could
    // arrive before seq 49 (different TCP connection in the SSE protocol).
    if (fromStream && m.seq > this.lastSeq) this.lastSeq = m.seq;
    this.outbox = this.outbox.filter((p) => p.id !== m.id);
    const known = this.messages.get(m.id);
    this.messages.set(m.id, { ...known, ...m, pending: false });
    this.save();
    return !known || known.pending;
  }

  /** Queue a message typed by the user (shown immediately as "pending"). */
  queue(pending) {
    this.outbox.push(pending);
    this.messages.set(pending.id, { ...pending, pending: true });
    this.save();
  }

  messagesFor(convId) {
    const list = [...this.messages.values()].filter((m) => m.convId === convId);
    // confirmed messages in server order, pending ones at the end in typing order
    return list.sort((a, b) => {
      if (a.pending !== b.pending) return a.pending ? 1 : -1;
      return a.pending ? a.clientTs - b.clientTs : a.seq - b.seq;
    });
  }

  lastMessageOf(convId) {
    const list = this.messagesFor(convId);
    return list[list.length - 1];
  }

  bumpUnread(convId) {
    this.unread[convId] = (this.unread[convId] ?? 0) + 1;
    this.save();
  }
  clearUnread(convId) {
    delete this.unread[convId];
    this.save();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const data = { messages: Object.fromEntries(this.messages), outbox: this.outbox, lastSeq: this.lastSeq, unread: this.unread };
      try {
        localStorage.setItem(this.key, JSON.stringify(data));
      } catch (err) {
        console.warn('Could not persist messages locally:', err);
      }
    }, 100);
  }

  clear() {
    localStorage.removeItem(this.key);
  }
}

function safeParse(s) {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}
