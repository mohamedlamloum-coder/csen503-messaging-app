/**
 * Client side of Protocol #2: JSON over HTTP + Server-Sent Events.
 *
 *   downstream: EventSource('/api/stream')   (one long-lived HTTP response)
 *   upstream:   fetch POST /api/messages     (one HTTP request per message)
 *               fetch POST /api/typing, /api/receipts, /api/ping
 *
 * Liveness in both directions:
 *   - the server sends an "hb" event every 4 s; no event for 10 s => we reopen
 *   - we POST /api/ping every 3 s; the server closes streams silent for 10 s
 *
 * Same interface as McpTransport (see that file).
 */
const PING_EVERY_MS = 3000;
const STALE_AFTER_MS = 10000;

export class SseTransport {
  name = 'sse';
  label = 'JSON over HTTP + SSE';

  constructor(handlers, api) {
    this.h = handlers;
    this.api = api;
    this.es = null;
    this.ready = false;
    this.stopped = true;
    this.inFlight = new Set();
    this.rtt = null;
    this.connId = null;
  }

  connect(token, getSince) {
    this.token = token;
    this.getSince = getSince;
    this.stopped = false;
    // A network change can leave the stream half-open, so always reopen.
    this.onlineListener = () => this.open();
    this.offlineListener = () => this.goOffline();
    window.addEventListener('online', this.onlineListener);
    window.addEventListener('offline', this.offlineListener);
    this.open();
  }

  open() {
    if (this.stopped) return;
    this.es?.close();
    this.ready = false;
    this.connId = null;
    this.h.onStatus('connecting');
    // EventSource cannot set headers, so the token goes in the query string.
    const url = `/api/stream?token=${encodeURIComponent(this.token)}&since=${this.getSince()}`;
    const es = (this.es = new EventSource(url));
    this.lastEventAt = Date.now();
    const on = (type, fn) =>
      es.addEventListener(type, (ev) => {
        if (this.es !== es) return; // event from an abandoned stream
        this.lastEventAt = Date.now();
        fn(ev);
      });

    on('hello', (ev) => (this.connId = JSON.parse(ev.data).conn));
    on('hb', () => {});
    on('message', (ev) => this.h.onMessage(JSON.parse(ev.data), true));
    on('synced', () => {
      this.ready = true;
      this.h.onStatus('online');
      this.h.onReady();
      this.ping();
    });
    for (const type of ['presence', 'conversation', 'typing', 'receipt']) {
      on(type, (ev) => this.h.onEvent(type, JSON.parse(ev.data)));
    }
    es.onerror = async () => {
      if (this.es !== es) return;
      this.ready = false;
      this.h.onStatus(es.readyState === EventSource.CLOSED ? 'offline' : 'connecting');
      // CONNECTING => the browser retries by itself (sending Last-Event-ID).
      // CLOSED     => the server refused us (e.g. 401); check why.
      if (es.readyState === EventSource.CLOSED) {
        try {
          await this.api.me();
          setTimeout(() => this.open(), 2000);
        } catch (err) {
          if (err.status === 401) {
            this.stopped = true;
            this.h.onAuthError();
          } else setTimeout(() => this.open(), 2000);
        }
      }
    };

    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!navigator.onLine) return; // wait for the "online" event
      if (Date.now() - this.lastEventAt > STALE_AFTER_MS) return this.open(); // stream went silent
      if (this.ready) this.ping();
    }, PING_EVERY_MS);
  }

  /** Keep-alive + RTT measurement: one small HTTP request/response. */
  ping() {
    if (this.connId == null) return;
    const t0 = performance.now();
    this.api
      .ping(this.connId, this.rtt)
      .then(() => {
        this.rtt = Math.round(performance.now() - t0);
        this.h.onRtt?.(this.rtt);
      })
      .catch(() => {});
  }

  goOffline() {
    this.es?.close();
    this.es = null;
    this.ready = false;
    this.h.onStatus('offline');
  }

  send(p) {
    if (!this.ready || this.inFlight.has(p.id)) return false;
    this.inFlight.add(p.id);
    this.api
      .sendMessage({ id: p.id, convId: p.convId, body: p.body, clientTs: p.clientTs })
      .then((ack) => this.h.onAck(ack.id, { seq: ack.seq, serverTs: ack.serverTs }))
      .catch((err) => {
        // 4xx (except 401) = the server rejected it for good; anything else = retry later
        if (err.status && err.status >= 400 && err.status < 500 && err.status !== 401) this.h.onSendError(p.id, err.message);
      })
      .finally(() => this.inFlight.delete(p.id));
    return true;
  }

  sendTyping(convId, typing) {
    if (this.ready) this.api.typing(convId, typing).catch(() => {});
  }

  sendReceipt(convId, kind, seq) {
    if (!this.ready) return false;
    this.api.receipt(convId, kind, seq).catch(() => {});
    return true;
  }

  close() {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.pingTimer);
    window.removeEventListener('online', this.onlineListener);
    window.removeEventListener('offline', this.offlineListener);
    this.es?.close();
    this.es = null;
  }
}
