/** Thin wrapper around fetch() for the REST endpoints. */

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Api {
  constructor() {
    this.token = null;
  }

  async request(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    return data;
  }

  register(username, displayName, password) { return this.request('POST', '/api/register', { username, displayName, password }); }
  login(username, password) { return this.request('POST', '/api/login', { username, password }); }
  logout() { return this.request('POST', '/api/logout', {}); }
  me() { return this.request('GET', '/api/me'); }
  users() { return this.request('GET', '/api/users'); }
  conversations() { return this.request('GET', '/api/conversations'); }
  createDirect(username) { return this.request('POST', '/api/conversations', { kind: 'direct', username }); }
  createGroup(name, members) { return this.request('POST', '/api/conversations', { kind: 'group', name, members }); }
  sendMessage(msg) { return this.request('POST', '/api/messages', msg); }
  reportRtt(protocol, rtt) { return this.request('POST', '/api/metrics/rtt', { protocol, rtt }); }
  typing(convId, typing) { return this.request('POST', '/api/typing', { convId, typing }); }
  receipt(convId, kind, seq) { return this.request('POST', '/api/receipts', { convId, kind, seq }); }
  ping(conn, rtt) { return this.request('POST', '/api/ping', { conn, rtt, ts: Date.now() }); }
}
