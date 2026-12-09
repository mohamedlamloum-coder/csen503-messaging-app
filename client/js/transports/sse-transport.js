/**
 * Client side of Protocol #2: JSON over HTTP + Server-Sent Events.
 *
 *   downstream: EventSource('/api/stream')   (one long-lived HTTP response)
 *   upstream:   fetch POST /api/messages     (one HTTP request per message)
 *
 * Same interface as McpTransport (see that file).
 */
const RTT_REPORT_MS = 5000;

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
  }

  connect(token, getSince) {
    this.token = token;
    this.getSince = getSince;
    this.stopped = false;
    this.onlineListener = () => {
      if (!this.ready) this.open();
    };
    window.addEventListener('online', this.onlineListener);
    this.open();
  }

  open() {
    if (this.stopped) return;
    this.es?.close();
    this.h.onStatus('connecting');
    // EventSource cannot set headers, so the token goes in the query string.
    const url = `/api/stream?token=${encodeURIComponent(this.token)}&since=${this.getSince()}`;
    const es = (this.es = new EventSource(url));

    es.addEventListener('message', (ev) => this.h.onMessage(JSON.parse(ev.data), true));
    es.addEventListener('synced', () => {
      this.ready = true;
      this.h.onStatus('online');
      this.h.onReady();
    });
    es.addEventListener('presence', (ev) => this.h.onEvent('presence', JSON.parse(ev.data)));
    es.addEventListener('conversation', (ev) => this.h.onEvent('conversation', JSON.parse(ev.data)));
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

    clearInterval(this.rttTimer);
    this.rttTimer = setInterval(() => {
      if (this.ready && this.rtt != null) this.api.reportRtt(this.name, this.rtt).catch(() => {});
    }, RTT_REPORT_MS);
  }

  send(p) {
    if (!this.ready || this.inFlight.has(p.id)) return false;
    this.inFlight.add(p.id);
    const t0 = performance.now();
    this.api
      .sendMessage({ id: p.id, convId: p.convId, body: p.body, clientTs: p.clientTs })
      .then((ack) => {
        this.rtt = Math.round(performance.now() - t0); // HTTP request/response time
        this.h.onRtt?.(this.rtt);
        this.h.onAck(ack.id, { seq: ack.seq, serverTs: ack.serverTs });
      })
      .catch((err) => {
        // 4xx (except 401) = the server rejected it for good; anything else = retry later
        if (err.status && err.status >= 400 && err.status < 500 && err.status !== 401) this.h.onSendError(p.id, err.message);
      })
      .finally(() => this.inFlight.delete(p.id));
    return true;
  }

  close() {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.rttTimer);
    window.removeEventListener('online', this.onlineListener);
    this.es?.close();
    this.es = null;
  }
}
