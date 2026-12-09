/**
 * Entry point — run on the laptop that acts as the server.
 *
 *   npm start                (PORT=3000 by default)
 *
 * Network/link layer: the server binds to 0.0.0.0 so it accepts connections
 * on every network interface. Phones on the same Wi-Fi get an IP from the
 * router (DHCP) in the same subnet, so they can reach the laptop directly at
 * http://<laptop-LAN-IP>:3000 — the address is printed at start-up.
 */
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { Repository } from './db.js';
import { AuthService } from './auth.js';
import { ChatService } from './chat-service.js';
import { Metrics } from './metrics.js';
import { createApiHandler } from './protocols/http-api.js';
import { attachMcpProtocol } from './protocols/mcp-ws.js';
import { createStaticHandler } from './static.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DB_FILE = process.env.DB_FILE || resolve(ROOT, 'data', 'chat.db');

const repo = new Repository(DB_FILE);
const metrics = new Metrics();
const auth = new AuthService(repo);
const chat = new ChatService(repo, metrics);

const handleApi = createApiHandler({ chat, auth, metrics, repo });
const handleStatic = createStaticHandler(ROOT);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (await handleApi(req, res, url)) return;
    if (await handleStatic(req, res, url)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  } catch (err) {
    console.error('Unhandled request error:', err);
    if (!res.headersSent) res.writeHead(500).end('Internal error');
  }
});

// A broken client TCP connection must never take the server down.
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

attachMcpProtocol(server, { chat, auth, metrics });

/** IPv4 addresses of this machine on the local network(s). */
function lanAddresses() {
  return Object.entries(networkInterfaces())
    .flatMap(([name, list]) => (list ?? []).map((a) => ({ name, ...a })))
    .filter((a) => a.family === 'IPv4' && !a.internal);
}

server.listen(PORT, HOST, () => {
  console.log(`\nCSEN 503 messaging server running on port ${PORT}`);
  console.log(`  this laptop:  http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  phones (${a.name}): http://${a.address}:${PORT}`);
  console.log(`  dashboard:    http://localhost:${PORT}/dashboard\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\nShutting down...');
    server.close();
    process.exit(0);
  });
}
