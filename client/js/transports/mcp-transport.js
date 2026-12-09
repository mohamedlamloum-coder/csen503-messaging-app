/**
 * Client side of Protocol #1: MCP/1.0 frames over a WebSocket (/mcp).
 *
 * Every transport exposes the same small interface so the UI does not care
 * which protocol is active:
 *   connect(token, getSince)   send(pending) -> bool   close()   rtt
 * and reports back through `handlers`:
 *   onStatus(state)  onReady()  onMessage(msg)  onAck(id, msg)
 *   onEvent(type, data)  onSendError(id, reason)  onAuthError()
 */
import { encodeFrame, decodeFrame } from '/shared/mcp-codec.js';

const PING_EVERY_MS = 5000;
const DEAD_AFTER_MS = 12000; // no PONG for this long => assume the socket is dead

export class McpTransport {
  name = 'mcp';
  label = 'MCP/1.0 over WebSocket';

  constructor(handlers) {
    this.h = handlers;
    this.ws = null;
    this.ready = false;
    this.stopped = true;
    this.retry = 0;
    this.rtt = null;
  }

  connect(token, getSince) {
    this.token = token;
    this.getSince = getSince;
    this.stopped = false;
    this.onlineListener = () => this.reconnectNow();
    window.addEventListener('online', this.onlineListener);
    this.open();
  }

  open() {
    if (this.stopped) return;
    this.h.onStatus('connecting');
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = (this.ws = new WebSocket(`${scheme}://${location.host}/mcp`));

    ws.onopen = () => {
      this.retry = 0;
      this.write('AUTH', { Token: this.token });
    };
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = decodeFrame(ev.data);
      } catch (err) {
        console.warn('Dropping malformed frame from server:', err.message);
        return;
      }
      this.handle(frame);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // an old socket we already replaced
      this.ready = false;
      clearInterval(this.pingTimer);
      this.h.onStatus('offline');
      this.scheduleReconnect();
    };
    ws.onerror = () => {}; // onclose follows and handles everything
  }

  handle({ verb, headers, body }) {
    switch (verb) {
      case 'AUTH-OK':
        // Ask for everything we missed while offline.
        this.write('SYNC', { Since: this.getSince() });
        break;
      case 'MSG':
        this.h.onMessage(
          {
            seq: Number(headers.Seq),
            id: headers.Id,
            convId: Number(headers.Conv),
            from: headers.From,
            body,
            serverTs: Number(headers.Ts),
            clientTs: headers.ClientTs ? Number(headers.ClientTs) : null,
          },
          true,
        );
        break;
      case 'SYNC-END':
        if (headers.More === '1') {
          this.write('SYNC', { Since: headers.Last });
        } else if (!this.ready) {
          this.ready = true;
          this.h.onStatus('online');
          this.startPings();
          this.h.onReady();
        }
        break;
      case 'ACK':
        this.h.onAck(headers.Id, { seq: Number(headers.Seq), serverTs: Number(headers.Ts) });
        break;
      case 'PONG':
        this.lastPong = Date.now();
        this.rtt = Date.now() - Number(headers.Ts);
        this.h.onRtt?.(this.rtt);
        break;
      case 'EVENT':
        try {
          this.h.onEvent(headers.Type, JSON.parse(body));
        } catch {
          /* ignore bad event body */
        }
        break;
      case 'ERR':
        if (headers.Code === 'UNAUTHORIZED') {
          this.stopped = true;
          this.h.onAuthError();
        } else if (headers.Id) {
          this.h.onSendError(headers.Id, body);
        } else {
          console.warn(`Server error ${headers.Code}: ${body}`);
        }
        break;
    }
  }

  /** Try to send a queued message. Returns false if not connected (it stays queued). */
  send(p) {
    if (!this.ready) return false;
    return this.write('SEND', { Id: p.id, Conv: p.convId, Ts: p.clientTs }, p.body);
  }

  write(verb, headers, body) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(encodeFrame(verb, headers, body));
    return true;
  }

  startPings() {
    clearInterval(this.pingTimer);
    this.lastPong = Date.now();
    const ping = () => {
      if (Date.now() - this.lastPong > DEAD_AFTER_MS) {
        // Half-open TCP (e.g. phone changed network): force a reconnect.
        this.ws?.close();
        return;
      }
      this.write('PING', { Ts: Date.now(), Rtt: this.rtt ?? undefined });
    };
    ping();
    this.pingTimer = setInterval(ping, PING_EVERY_MS);
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(5000, 500 * 2 ** this.retry++); // exponential back-off
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.open(), delay);
  }

  reconnectNow() {
    if (this.stopped || this.ready) return;
    clearTimeout(this.reconnectTimer);
    this.retry = 0;
    this.open();
  }

  close() {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    window.removeEventListener('online', this.onlineListener);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}
