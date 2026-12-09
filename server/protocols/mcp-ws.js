/**
 * Protocol #1 transport: MCP/1.0 frames over WebSocket (path /mcp).
 *
 * Transport layer: WebSocket runs over ONE long-lived TCP connection per
 * client, upgraded from HTTP. TCP gives us ordered, reliable delivery; the
 * application layer adds ACKs + idempotent ids on top so that messages also
 * survive reconnects (TCP alone cannot help when the socket dies).
 *
 * Conversation with a client:
 *   C: AUTH (Token)          S: AUTH-OK (User)       | ERR + close
 *   C: SYNC (Since)          S: MSG ... MSG, SYNC-END (Last, More)
 *   C: SEND (Id, Conv)       S: ACK (Id, Seq)  + MSG to every member
 *   C: PING (Ts)             S: PONG (Ts)
 *   C: TYPING (Conv, State)  S: EVENT typing   to the other members
 *   C: RECEIPT (Conv, Kind, Seq)  S: EVENT receipt  to every member (✓✓)
 *   S: EVENT (Type: presence | conversation | typing | receipt)  body = JSON
 */
import { WebSocketServer } from 'ws';
import { performance } from 'node:perf_hooks';
import { encodeFrame, decodeFrame, McpError } from '../../shared/mcp-codec.js';
import { ChatError } from '../chat-service.js';

const PROTOCOL = 'mcp';
// Detect phones that vanished without closing TCP (airplane mode, out of range):
// a socket that misses one ping is dropped, so it disappears within 4-8 s.
const HEARTBEAT_MS = 4_000;
const AUTH_TIMEOUT_MS = 10_000;  // sockets must authenticate quickly
let nextConnId = 1;

export function attachMcpProtocol(httpServer, { chat, auth, metrics }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/mcp', maxPayload: 64 * 1024 });

  wss.on('connection', (ws, req) => {
    const remote = req.socket.remoteAddress;
    metrics.connOpened(PROTOCOL);
    ws.isAlive = true;
    let conn = null; // set after AUTH succeeds

    /** Encode + send one frame; never throws (socket may already be closing). */
    const send = (verb, headers, body = '') => {
      if (ws.readyState !== ws.OPEN) return false;
      const frame = encodeFrame(verb, headers, body);
      ws.send(frame);
      metrics.bytesOut(PROTOCOL, Buffer.byteLength(frame));
      return true;
    };
    // Id (when known) lets the client tell WHICH message was rejected.
    const sendError = (code, reason, id) => send('ERR', { Code: code, Id: id }, reason);

    const sendMessage = (m) => {
      send('MSG', { Seq: m.seq, Id: m.id, Conv: m.convId, From: m.from, Ts: m.serverTs, ClientTs: m.clientTs ?? '' }, m.body);
      metrics.messageOut(PROTOCOL);
    };

    const authTimer = setTimeout(() => {
      if (!conn) ws.close(4001, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    // ----- frame handlers, one per client verb -----
    const handlers = {
      AUTH(frame) {
        if (conn) return sendError('ALREADY_AUTH', 'Socket already authenticated');
        const user = auth.verify(frame.headers.Token);
        if (!user) {
          sendError('UNAUTHORIZED', 'Invalid or expired token');
          return ws.close(4001, 'unauthorized');
        }
        clearTimeout(authTimer);
        conn = {
          id: nextConnId++,
          protocol: PROTOCOL,
          user,
          remote,
          deliverMessage: sendMessage,
          deliverEvent: (type, data) => send('EVENT', { Type: type }, JSON.stringify(data)),
        };
        send('AUTH-OK', { User: user.username, DisplayName: user.displayName });
        chat.addConnection(conn);
      },

      SYNC(frame) {
        // Offline catch-up: everything after the client's last known seq.
        const page = chat.syncPage(conn.user, frame.headers.Since);
        for (const m of page.messages) sendMessage(m);
        send('SYNC-END', { Last: page.last, More: page.more ? 1 : 0 });
      },

      SEND(frame) {
        const t0 = performance.now();
        metrics.messageIn(PROTOCOL);
        const { message, duplicate } = chat.sendMessage(conn.user, {
          uuid: frame.headers.Id,
          convId: frame.headers.Conv,
          body: frame.body,
          clientTs: frame.headers.Ts,
        });
        send('ACK', { Id: message.id, Seq: message.seq, Ts: message.serverTs, Duplicate: duplicate ? 1 : 0 });
        metrics.processingTime(performance.now() - t0);
      },

      PING(frame) {
        send('PONG', { Ts: frame.headers.Ts });
        // the client puts its last measured round-trip time into the PING
        if (frame.headers.Rtt) metrics.reportClientRtt(conn.user.username, PROTOCOL, Number(frame.headers.Rtt));
      },

      TYPING(frame) {
        chat.setTyping(conn.user, frame.headers.Conv, frame.headers.State === '1');
      },

      RECEIPT(frame) {
        chat.receipt(conn.user, frame.headers.Conv, frame.headers.Kind, frame.headers.Seq);
      },
    };

    ws.on('message', (data, isBinary) => {
      metrics.bytesIn(PROTOCOL, data.length);
      let frame = null;
      try {
        if (isBinary) throw new McpError('BAD_FRAME', 'MCP frames are text');
        frame = decodeFrame(data.toString('utf8'));
        const handler = handlers[frame.verb];
        if (!handler) throw new McpError('BAD_VERB', `${frame.verb} is a server-to-client verb`);
        if (!conn && frame.verb !== 'AUTH') throw new McpError('UNAUTHORIZED', 'Send AUTH first');
        handler(frame);
      } catch (err) {
        metrics.error(PROTOCOL);
        if (err instanceof McpError || err instanceof ChatError) {
          sendError(err.code, err.message, frame?.headers.Id);
        } else {
          console.error('MCP handler crashed:', err);
          sendError('SERVER', 'Internal error');
        }
      }
    });

    ws.on('pong', () => (ws.isAlive = true));

    // Graceful cleanup: a closed/broken socket only affects THIS client.
    ws.on('close', () => {
      clearTimeout(authTimer);
      metrics.connClosed(PROTOCOL);
      if (conn) chat.removeConnection(conn);
    });
    ws.on('error', (err) => {
      metrics.error(PROTOCOL);
      console.warn(`MCP socket error (${remote}): ${err.message}`);
    });
  });

  // Heartbeat: ping every socket; terminate the ones that did not answer last time.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return wss;
}
