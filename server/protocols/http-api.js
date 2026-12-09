/**
 * Protocol #2: JSON over HTTP/1.1 + Server-Sent Events (SSE).
 *
 *   Upstream   (client -> server): POST /api/messages      body = JSON message
 *   Downstream (server -> client): GET  /api/stream (SSE)  one long-lived HTTP response
 *
 * SSE frames look like:
 *   id: 42                  <- message seq; the browser remembers it
 *   event: message
 *   data: {"seq":42,...}
 *   (blank line)
 *
 * When the connection drops, the browser's EventSource reconnects by itself
 * and sends the header "Last-Event-ID: 42", so the server replays everything
 * after seq 42 => offline sync comes "for free" from the SSE standard.
 *
 * This file also exposes the plain REST endpoints used by BOTH protocols
 * (register/login, users, conversations, metrics).
 */
import { performance } from 'node:perf_hooks';
import { ChatError } from '../chat-service.js';

const SSE_HEARTBEAT_MS = 15_000;
const MAX_JSON_BYTES = 64 * 1024;
let nextConnId = 1;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_JSON_BYTES) {
        reject(new HttpError(413, 'Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve({ json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}, size });
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createApiHandler({ chat, auth, metrics, repo }) {
  /** Write a JSON response and count its bytes. */
  const sendJson = (res, status, data, protocol = 'rest') => {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
    metrics.bytesOut(protocol, Buffer.byteLength(body));
  };

  const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const requireUser = (req, url) => {
    const user = auth.verify(bearer(req) || url.searchParams.get('token'));
    if (!user) throw new HttpError(401, 'Not logged in');
    return user;
  };

  // ---------------- SSE helpers ----------------

  function openSse(req, res, protocol) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    req.socket.setNoDelay(true); // send small events immediately (disable Nagle)
    const write = (chunk) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(chunk);
      metrics.bytesOut(protocol, Buffer.byteLength(chunk));
    };
    write('retry: 2000\n\n'); // ask the browser to reconnect after 2 s
    const ping = setInterval(() => write(': ping\n\n'), SSE_HEARTBEAT_MS);
    return { write, stop: () => clearInterval(ping) };
  }

  /** GET /api/stream — the downstream half of Protocol #2. */
  function handleStream(req, res, url) {
    const user = requireUser(req, url);
    const since = Math.max(Number(url.searchParams.get('since')) || 0, Number(req.headers['last-event-id']) || 0);
    const sse = openSse(req, res, 'sse');
    metrics.connOpened('sse');

    const sendMessage = (m) => {
      sse.write(`id: ${m.seq}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
      metrics.messageOut('sse');
    };
    const conn = {
      id: nextConnId++,
      protocol: 'sse',
      user,
      remote: req.socket.remoteAddress,
      deliverMessage: sendMessage,
      deliverEvent: (type, data) => sse.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`),
    };

    sse.write(`event: hello\ndata: ${JSON.stringify({ user: user.username })}\n\n`);
    // Replay what the client missed. Everything here is synchronous, so no new
    // message can slip in between the replay and the registration below.
    let cursor = since;
    for (;;) {
      const page = chat.syncPage(user, cursor);
      page.messages.forEach(sendMessage);
      cursor = page.last;
      if (!page.more) break;
    }
    sse.write(`event: synced\ndata: ${JSON.stringify({ last: cursor })}\n\n`);
    chat.addConnection(conn);

    req.on('close', () => {
      sse.stop();
      metrics.connClosed('sse');
      chat.removeConnection(conn);
    });
  }

  /** GET /api/metrics/stream — live dashboard feed (once per second). */
  function handleMetricsStream(req, res) {
    const sse = openSse(req, res, 'rest');
    const push = () => sse.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    push();
    const t = setInterval(push, 1000);
    req.on('close', () => {
      clearInterval(t);
      sse.stop();
    });
  }

  const snapshot = () =>
    metrics.snapshot({ onlineUsers: chat.onlineUsernames(), storedMessages: repo.countMessages(), registeredUsers: repo.listUsers().length });

  // ---------------- routes ----------------

  const routes = {
    'POST /api/register': async (req) => {
      const { json } = await readJson(req);
      return [201, auth.register(json.username, json.displayName, json.password)];
    },
    'POST /api/login': async (req) => {
      const { json } = await readJson(req);
      return [200, auth.login(json.username, json.password)];
    },
    'POST /api/logout': async (req) => {
      auth.logout(bearer(req));
      return [200, { ok: true }];
    },
    'GET /api/me': async (req, url) => [200, requireUser(req, url)],
    'GET /api/users': async (req, url) => {
      requireUser(req, url);
      return [200, { users: repo.listUsers(), online: chat.onlineUsernames() }];
    },
    'GET /api/conversations': async (req, url) => [200, chat.listConversations(requireUser(req, url))],
    'POST /api/conversations': async (req, url) => {
      const user = requireUser(req, url);
      const { json } = await readJson(req);
      const conv = json.kind === 'group' ? chat.createGroup(user, json.name, json.members) : chat.createDirect(user, json.username);
      return [201, conv];
    },

    // Protocol #2 upstream: send a message
    'POST /api/messages': async (req, url) => {
      const user = requireUser(req, url);
      const { json, size } = await readJson(req);
      const t0 = performance.now();
      metrics.bytesIn('sse', size);
      metrics.messageIn('sse');
      const { message, duplicate } = chat.sendMessage(user, {
        uuid: json.id,
        convId: json.convId,
        body: json.body,
        clientTs: json.clientTs,
      });
      metrics.processingTime(performance.now() - t0);
      return [200, { id: message.id, seq: message.seq, serverTs: message.serverTs, duplicate }, 'sse'];
    },
    // Pull-style sync (used by the benchmark and as a fallback)
    'GET /api/sync': async (req, url) => [200, chat.syncPage(requireUser(req, url), url.searchParams.get('since')), 'sse'],

    'GET /api/metrics': async () => [200, snapshot()],
    'POST /api/metrics/rtt': async (req, url) => {
      const user = requireUser(req, url);
      const { json } = await readJson(req);
      metrics.reportClientRtt(user.username, String(json.protocol), Number(json.rtt));
      return [204, null];
    },
  };

  /** Returns true if the request was an /api request (handled here). */
  return async function handleApi(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    try {
      if (req.method === 'GET' && url.pathname === '/api/stream') {
        handleStream(req, res, url);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/metrics/stream') {
        handleMetricsStream(req, res);
        return true;
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) throw new HttpError(404, 'Not found');
      const [status, data, protocol] = await route(req, url);
      if (status === 204) {
        res.writeHead(204).end();
      } else {
        sendJson(res, status, data, protocol);
      }
    } catch (err) {
      const status = err.status ?? (err instanceof ChatError ? 400 : 500);
      if (status === 500) console.error('API error:', err);
      metrics.error(url.pathname === '/api/messages' || url.pathname === '/api/stream' ? 'sse' : 'rest');
      if (!res.headersSent) sendJson(res, status, { error: err.message, code: err.code });
      else res.end();
    }
    return true;
  };
}
