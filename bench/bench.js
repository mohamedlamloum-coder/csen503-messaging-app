/**
 * Performance benchmark: latency, scalability and protocol comparison.
 *
 *   npm run bench                         (server must be running)
 *   node bench/bench.js --url http://localhost:3000 --clients 2,4,8,16 --messages 30
 *
 * For each protocol and each client count N it:
 *   1. registers N fresh users and puts them in one group chat,
 *   2. connects all N clients (MCP over WebSocket, or HTTP POST + SSE),
 *   3. lets random clients send M messages each (fan-out to all N members),
 *   4. measures end-to-end latency for every delivery (send -> received by a member).
 *
 * All clients run in this one process, so send and receive times come from the
 * same clock => latency numbers are exact (no clock-sync problem between phones).
 * Results are printed and written to docs/benchmark-results.md.
 */
import WebSocket from 'ws';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { encodeFrame, decodeFrame } from '../shared/mcp-codec.js';

// ---------------- arguments ----------------
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const BASE = args.url ?? 'http://localhost:3000';
const CLIENT_COUNTS = (args.clients ?? '2,4,8,16').split(',').map(Number);
const MESSAGES_PER_CLIENT = Number(args.messages ?? 30);
const PROTOCOLS = (args.protocols ?? 'mcp,sse').split(',');
const SEND_INTERVAL_MS = Number(args.interval ?? 10);
const RUN = Date.now().toString(36);

// ---------------- helpers ----------------
async function rest(method, path, token, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${data?.error ?? ''}`);
  return data;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);

/** Every bench client calls onDeliver(messageId) when a message reaches it. */
class McpClient {
  constructor(token, onDeliver) {
    this.token = token;
    this.onDeliver = onDeliver;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/mcp');
      this.ws.on('open', () => this.ws.send(encodeFrame('AUTH', { Token: this.token })));
      this.ws.on('error', reject);
      this.ws.on('message', (data) => {
        const f = decodeFrame(data.toString());
        if (f.verb === 'AUTH-OK') this.ws.send(encodeFrame('SYNC', { Since: 1e15 }));
        else if (f.verb === 'SYNC-END') resolve();
        else if (f.verb === 'MSG') this.onDeliver(f.headers.Id);
      });
    });
  }
  send(convId, id, body) {
    this.ws.send(encodeFrame('SEND', { Id: id, Conv: convId, Ts: Date.now() }, body));
  }
  close() {
    this.ws.close();
  }
}

class SseClient {
  constructor(token, onDeliver) {
    this.token = token;
    this.onDeliver = onDeliver;
    this.abort = new AbortController();
  }
  async connect() {
    const res = await fetch(`${BASE}/api/stream?token=${encodeURIComponent(this.token)}&since=1000000000000000`, {
      signal: this.abort.signal,
      headers: { Accept: 'text/event-stream' },
    });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let ready;
    const readyPromise = new Promise((r) => (ready = r));
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let i;
          while ((i = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (event === 'synced') ready();
            else if (event === 'message') this.onDeliver(JSON.parse(data).id);
          }
        }
      } catch {
        /* aborted */
      }
    })();
    return readyPromise;
  }
  send(convId, id, body) {
    rest('POST', '/api/messages', this.token, { id, convId, body, clientTs: Date.now() }).catch((e) => console.error(e.message));
  }
  close() {
    this.abort.abort();
  }
}

// ---------------- one scenario ----------------
async function scenario(protocol, n) {
  // users + group
  const users = [];
  for (let i = 0; i < n; i++) {
    users.push(await rest('POST', '/api/register', null, { username: `b${RUN}${protocol}${n}_${i}`.slice(0, 20), password: 'bench-pass' }));
  }
  const group = await rest('POST', '/api/conversations', users[0].token, {
    kind: 'group',
    name: `bench ${protocol} x${n}`,
    members: users.slice(1).map((u) => u.user.username),
  });

  // state shared by all clients
  const sentAt = new Map(); // message id -> performance.now() at send
  const seen = new Set(); // "client#id" pairs already received
  const latencies = [];
  let duplicates = 0;

  const clients = users.map((u, idx) => {
    const onDeliver = (id) => {
      const key = `${idx}#${id}`;
      if (seen.has(key)) return void duplicates++;
      seen.add(key);
      const t0 = sentAt.get(id);
      if (t0 !== undefined) latencies.push(performance.now() - t0);
    };
    return protocol === 'mcp' ? new McpClient(u.token, onDeliver) : new SseClient(u.token, onDeliver);
  });
  await Promise.all(clients.map((c) => c.connect()));
  await sleep(200);

  const total = n * MESSAGES_PER_CLIENT;
  const expected = total * n; // every member (sender included) receives every message
  const start = performance.now();
  for (let k = 0; k < total; k++) {
    const sender = clients[k % n];
    const id = randomUUID();
    sentAt.set(id, performance.now());
    sender.send(group.id, id, `bench message ${k} ${'x'.repeat(40)}`);
    if (SEND_INTERVAL_MS) await sleep(SEND_INTERVAL_MS);
  }
  // wait for everything to arrive (or give up after 10 s of silence)
  let last = -1;
  let quietSince = performance.now();
  while (seen.size < expected && performance.now() - quietSince < 10_000) {
    if (seen.size !== last) {
      last = seen.size;
      quietSince = performance.now();
    }
    await sleep(50);
  }
  const elapsed = (performance.now() - start) / 1000;
  clients.forEach((c) => c.close());

  latencies.sort((a, b) => a - b);
  const avg = latencies.reduce((s, x) => s + x, 0) / (latencies.length || 1);
  return {
    protocol,
    clients: n,
    sent: total,
    deliveries: expected,
    avg: avg.toFixed(2),
    p50: percentile(latencies, 50).toFixed(2),
    p95: percentile(latencies, 95).toFixed(2),
    max: (latencies[latencies.length - 1] ?? 0).toFixed(2),
    throughput: (seen.size / elapsed).toFixed(0),
    lost: expected - seen.size,
    duplicates,
  };
}

// ---------------- main ----------------
const results = [];
console.log(`Benchmark against ${BASE} — ${MESSAGES_PER_CLIENT} messages per client, ${SEND_INTERVAL_MS} ms apart\n`);
for (const protocol of PROTOCOLS) {
  for (const n of CLIENT_COUNTS) {
    process.stdout.write(`  ${protocol.padEnd(4)} with ${String(n).padStart(2)} clients ... `);
    const r = await scenario(protocol, n);
    results.push(r);
    console.log(`avg ${r.avg} ms, p95 ${r.p95} ms, lost ${r.lost}, dup ${r.duplicates}`);
  }
}

const header = '| Protocol | Clients | Msgs sent | Deliveries | Avg latency (ms) | p50 | p95 | Max | Delivered msg/s | Lost | Duplicates |';
const rows = results.map(
  (r) => `| ${r.protocol === 'mcp' ? 'MCP/1.0 (WebSocket)' : 'JSON (HTTP + SSE)'} | ${r.clients} | ${r.sent} | ${r.deliveries} | ${r.avg} | ${r.p50} | ${r.p95} | ${r.max} | ${r.throughput} | ${r.lost} | ${r.duplicates} |`,
);
const table = [header, '|' + ' --- |'.repeat(11), ...rows].join('\n');
console.log('\n' + table);

await mkdir(new URL('../docs/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../docs/benchmark-results.md', import.meta.url),
  `# Benchmark results\n\nGenerated ${new Date().toISOString()} against ${BASE}.\n` +
    `${MESSAGES_PER_CLIENT} messages per client, one every ${SEND_INTERVAL_MS} ms, all clients in one group (full fan-out).\n\n${table}\n`,
);
console.log('\nSaved to docs/benchmark-results.md');
