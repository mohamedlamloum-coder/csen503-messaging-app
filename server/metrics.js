/**
 * Real-time server metrics for monitoring and debugging.
 *
 * Counters are kept per protocol ("mcp", "sse", "rest"). Once per second we
 * take a sample and compute rates (messages/s, bytes/s) averaged over the last
 * RATE_WINDOW seconds. The dashboard (/dashboard) streams snapshot() live.
 */

const PROTOCOLS = ['mcp', 'sse', 'rest'];
const RATE_WINDOW = 5; // seconds

function emptyCounters() {
  return { active: 0, totalConnections: 0, msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0, errors: 0 };
}

export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.counters = Object.fromEntries(PROTOCOLS.map((p) => [p, emptyCounters()]));
    this.duplicates = 0;
    this.processing = { count: 0, totalMs: 0, maxMs: 0 }; // server-side time to store + fan out
    this.clientRtt = new Map(); // "user/protocol" -> {rtt, at}  (reported by phones)
    this.samples = []; // ring buffer of per-second totals
    this.timer = setInterval(() => this.sample(), 1000);
    this.timer.unref();
  }

  c(protocol) {
    return this.counters[protocol] ?? this.counters.rest;
  }

  connOpened(p) { const c = this.c(p); c.active++; c.totalConnections++; }
  connClosed(p) { this.c(p).active = Math.max(0, this.c(p).active - 1); }
  bytesIn(p, n) { this.c(p).bytesIn += n; }
  bytesOut(p, n) { this.c(p).bytesOut += n; }
  messageIn(p) { this.c(p).msgsIn++; }
  messageOut(p) { this.c(p).msgsOut++; }
  error(p) { this.c(p).errors++; }
  duplicateSuppressed() { this.duplicates++; }

  processingTime(ms) {
    this.processing.count++;
    this.processing.totalMs += ms;
    this.processing.maxMs = Math.max(this.processing.maxMs, ms);
  }

  reportClientRtt(username, protocol, rtt) {
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > 60_000) return;
    this.clientRtt.set(`${username}/${protocol}`, { username, protocol, rtt: Math.round(rtt), at: Date.now() });
  }

  sample() {
    const totals = {};
    for (const p of PROTOCOLS) {
      const { msgsIn, msgsOut, bytesIn, bytesOut } = this.counters[p];
      totals[p] = { msgsIn, msgsOut, bytesIn, bytesOut };
    }
    this.samples.push({ t: Date.now(), totals });
    if (this.samples.length > RATE_WINDOW + 1) this.samples.shift();
  }

  rates(p) {
    if (this.samples.length < 2) return { msgsInPerSec: 0, msgsOutPerSec: 0, bytesInPerSec: 0, bytesOutPerSec: 0 };
    const a = this.samples[0];
    const b = this.samples[this.samples.length - 1];
    const dt = (b.t - a.t) / 1000 || 1;
    const d = (k) => +((b.totals[p][k] - a.totals[p][k]) / dt).toFixed(2);
    return { msgsInPerSec: d('msgsIn'), msgsOutPerSec: d('msgsOut'), bytesInPerSec: d('bytesIn'), bytesOutPerSec: d('bytesOut') };
  }

  /** Everything the dashboard shows. `extra` adds live info owned by other modules. */
  snapshot(extra = {}) {
    const now = Date.now();
    // forget RTT reports from clients that went quiet
    for (const [k, v] of this.clientRtt) if (now - v.at > 30_000) this.clientRtt.delete(k);
    return {
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      protocols: Object.fromEntries(PROTOCOLS.map((p) => [p, { ...this.counters[p], ...this.rates(p) }])),
      activeConnections: PROTOCOLS.reduce((s, p) => s + this.counters[p].active, 0),
      duplicatesSuppressed: this.duplicates,
      processing: {
        count: this.processing.count,
        avgMs: this.processing.count ? +(this.processing.totalMs / this.processing.count).toFixed(3) : 0,
        maxMs: +this.processing.maxMs.toFixed(3),
      },
      clientRtt: [...this.clientRtt.values()],
      ...extra,
    };
  }
}
