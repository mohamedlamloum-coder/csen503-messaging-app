# LAN Chat — Real-Time Client-Server Messaging (CSEN 503, Winter 2026)

A laptop runs the server; each team member's phone opens the client in its browser over the same Wi-Fi.
Two application-layer protocols are implemented and can be switched live from the app:
**MCP/1.0** (our custom text protocol over WebSocket) and **JSON over HTTP + Server-Sent Events**.
Design document: [LAN-Chat-Design-Document.pdf](LAN-Chat-Design-Document.pdf).
Additional features: **(1) user registration + persistent SQLite history** and **(2) group chats**.

## 1. How to run

- Requires Node.js ≥ 22.13 (uses the built-in `node:sqlite`).
- `npm install` → `npm start` → the server prints its LAN address, e.g. `http://192.168.1.105:3000`.
- Phones: join the same Wi-Fi and open that address. Each member registers an account.
- Dashboard (metrics): `http://<laptop-ip>:3000/dashboard`.
- Benchmark (server running): `npm run bench` → writes `docs/benchmark-results.md`.
- Windows: allow Node.js through the firewall on **Private** networks, otherwise phones cannot connect.

## 2. Directory structure

| Path | Responsibility |
| --- | --- |
| `server/index.js` | Starts HTTP server on `0.0.0.0`, wires modules, prints LAN IPs |
| `server/protocols/mcp-ws.js` | Protocol 1 — MCP/1.0 frames over WebSocket (`/mcp`) |
| `server/protocols/http-api.js` | Protocol 2 — JSON over HTTP POST + SSE stream; shared REST endpoints |
| `server/chat-service.js` | Protocol-independent core: validation, storage, fan-out, presence |
| `server/db.js` | SQLite schema + queries (users, sessions, conversations, members, messages) |
| `server/auth.js` | Registration/login, scrypt password hashing, session tokens |
| `server/metrics.js` | Counters, per-second rates, processing time, client RTT reports |
| `shared/mcp-codec.js` | MCP/1.0 encoder/decoder — **same file** used by server and browser |
| `client/` | Mobile-first web UI (`js/transports/` = one file per protocol, `store.js` = local cache/outbox) |
| `bench/bench.js` | Latency / scalability / protocol-comparison benchmark |

## 3. Network & link layer

- All devices join one Wi-Fi access point (802.11 link layer); the router's DHCP gives each one an IPv4 address in the same subnet, so they reach each other directly with no routing through the internet.
- The server binds to `0.0.0.0:3000` (every interface) and lists its non-internal IPv4 addresses at start-up. That is how phones discover it.
- Phones only need a browser: the laptop serves the client app itself, so there is nothing to install.
- Presence (who is online) is pushed to every client whenever a connection opens or closes.

## 4. Transport layer

- Everything runs over **TCP**: reliable, ordered byte streams with congestion control.
- **MCP:** one long-lived TCP connection per phone, upgraded from HTTP to WebSocket (full duplex: the server can push at any time).
- **SSE:** one long-lived TCP connection for the downstream stream, plus short HTTP requests (reused through keep-alive) for upstream messages.
- `TCP_NODELAY` is enabled on SSE sockets (and by default in `ws`), so small chat messages are not delayed by Nagle's algorithm.
- **Dead connections** (*half-open* TCP, e.g. a phone switched to airplane mode without closing its socket):
  - MCP: the server pings every WebSocket every 4 s and terminates a socket that missed the previous ping → dropped within ~6 s (measured).
  - SSE: the phone POSTs `/api/ping` every 3 s; the server closes a stream that has been silent for 7 s → dropped within ~7 s (measured).
  - Clients: MCP sends `PING` every 3 s and reconnects if no `PONG` for 9 s; SSE reopens if no `hb` event for 10 s. Both also react at once to the browser's `offline`/`online` events.
- **Graceful closing:** each socket has its own `close`/`error` handlers, and fan-out wraps every delivery in `try/catch`. A crashed or closed client only removes itself and never disrupts the others.
- **Reconnects:** clients reconnect automatically with exponential back-off (0.5 s → 5 s), and immediately when the browser fires its `online` event.

## 5. Application layer — Protocol 1: MCP/1.0 (custom)

- **Text format** inspired by HTTP/STOMP. One WebSocket message carries exactly one frame:
  `MCP/1.0 <VERB>\n` + `Header: value\n`… + `Length: <bytes>\n` + `\n` + body.
- **`Length` is mandatory.** The decoder rejects frames whose body size does not match, that use an unknown version or verb, have malformed header lines, or miss a header the verb requires. Malformed input therefore never reaches the application logic: the server answers `ERR` and the socket stays open.
- **Client → server verbs:** `AUTH(Token)`, `SYNC(Since)`, `SEND(Id, Conv, Ts)`, `PING(Ts, Rtt)`, `TYPING(Conv, State)` (1 = started, 0 = stopped; not stored), `RECEIPT(Conv, Kind, Seq)` (Kind = `delivered` | `read`: "I have every message of Conv up to Seq").
- **Server → client verbs:** `AUTH-OK`, `MSG(Seq, Id, Conv, From, Ts)`, `ACK(Id, Seq)`, `SYNC-END(Last, More)`, `PONG(Ts)`, `EVENT(Type)` (JSON body; Type = `presence` | `conversation` | `typing` | `receipt`), `ERR(Code, Id)`.
- **Session flow:**
  - `AUTH` → `AUTH-OK`
  - `SYNC Since: n` → missed `MSG`s, then `SYNC-END` (paged in batches of 500; `More: 1` means ask again)
  - live `SEND` → `ACK` to the sender, plus `MSG` to every member's device
- **Pros:** very small headers, true full duplex, and one connection per phone.

## 6. Application layer — Protocol 2: JSON over HTTP + SSE

- **Upstream:** `POST /api/messages` with `{id, convId, body, clientTs}`. The HTTP response is the ACK: `{id, seq, serverTs, duplicate}`. Also `POST /api/typing {convId, typing}`, `POST /api/receipts {convId, kind, seq}` and `POST /api/ping {conn, rtt}` (keep-alive + RTT).
- **Downstream:** `GET /api/stream` returns a `text/event-stream`. Each message is sent as `id: <seq>`, `event: message`, `data: <JSON>`. Other events are `hello` (carries the connection id), `synced`, `presence`, `conversation`, `typing`, `receipt` and `hb` (heartbeat every 4 s).
- **Offline sync comes from the standard:** when the stream drops, the browser's `EventSource` reconnects by itself and sends `Last-Event-ID: <seq>`, and the server replays everything after that seq.
- **Pros:** plain HTTP, easy to debug with any HTTP tool, and works through proxies.
- **Cons:** each message pays for a full HTTP request (headers plus a round trip), so latency is higher (§9).
- Both protocols feed the same `ChatService`, so a phone on MCP and a phone on SSE can chat with each other.

## 7. Reliability: no loss, no duplication, instant sync

- **Global sequence number:** every stored message gets a strictly increasing `seq` (SQLite `AUTOINCREMENT`). Clients only remember the last seq they received *from the ordered stream*; a seq from an ACK is not used as the cursor, because over SSE an ACK can overtake an earlier message.
- **No loss:**
  - A typed message is first saved to an outbox in `localStorage` and shown with 🕓.
  - It stays in the outbox until the server ACKs it, and is re-sent on reconnect or after 4 s without an ACK. This survives page reloads and server restarts (tested).
- **No duplication:**
  - Every message carries a client-generated UUID, and `messages.uuid` is `UNIQUE`. A retried send returns the stored row and is not fanned out again (it is counted as "duplicates suppressed" on the dashboard).
  - The client also stores messages keyed by UUID, so a message that arrives twice (ACK + MSG, or replay + live) is still shown once.
- **Instant sync:** on every (re)connect the client sends its cursor (`SYNC Since` or `Last-Event-ID`), and missed messages appear without any manual refresh. Delivery is synchronous in Node's event loop, so no message can slip between the replay and the live subscription.
- **Ordering:** the server assigns seq numbers and the client renders confirmed messages in seq order.

## 8. Additional features

- **Registration + persistent storage (feature 1):**
  - Passwords are hashed with scrypt and a per-user salt, and compared in constant time.
  - Sessions use random 192-bit tokens.
  - All users, conversations and messages live in SQLite (WAL mode). History survives restarts, and logging in on a new device downloads the full history through sync.
- **Group chats (feature 2):**
  - A conversation is `direct` (unique pair, enforced through `direct_key`) or `group` (any members).
  - The server fans messages out to every member's devices.
  - Online members see a new conversation appear immediately (a `conversation` event).
- **User interface extras** (not graded features, they make the protocol behaviour visible):
  - Ticks: 🕓 queued offline · ✓ stored on the server (ACK) · ✓✓ on every recipient's device · gold ✓✓ read. Receipts are one cursor per member per conversation (`members.delivered_seq` / `read_seq`), not one row per message, because seq numbers are ordered.
  - Typing indicator, online dots and "last seen", connection banner ("offline — N messages will send", "back online · N missed messages synced").
  - In-app alerts: pop-up, sound and vibration, unread count in the tab title. System notifications need HTTPS, so they are not used over plain `http://`.
  - Installable on the home screen (web app manifest + icons; full screen, no browser bar).
  - "Scan to join" QR code on the dashboard; date separators, grouped bubbles, "↓ new messages" button, live latency badge.
  - Phones: Enter inserts a new line, the ➤ button sends (multi-line messages); desktop: Enter sends, Shift+Enter new line.
- **Security note:** traffic is unencrypted HTTP on the LAN. Tokens are sent in an `Authorization` header, or in the query string for `EventSource`, which cannot set headers.

## 9. Monitoring & performance evaluation

- **Live dashboard** (`/dashboard`, updated every second over SSE) shows:
  - active connections per protocol
  - messages and bytes in/out, and their rates per second
  - errors
  - average and maximum server processing time
  - stored messages and duplicates suppressed
  - online users
  - each phone's measured round-trip time
- **Benchmark method:** N clients in one group, each sending 30 messages 10 ms apart. Every delivery to every member counts, and all clients share one clock, so latency is exact. Messages have 50 characters, and each row is the median of 5 runs. The table below is from the laptop alone (localhost); full results are in `docs/benchmark-results.md`.

| Protocol | Clients | Deliveries | Avg latency (ms) | p95 (ms) | Delivered msg/s | Lost | Dup |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MCP/1.0 (WebSocket) | 2 | 120 | 1.26 | 2.53 | 128 | 0 | 0 |
| MCP/1.0 (WebSocket) | 16 | 7680 | 1.90 | 2.80 | 1024 | 0 | 0 |
| JSON (HTTP + SSE) | 2 | 120 | 2.20 | 4.21 | 128 | 0 | 0 |
| JSON (HTTP + SSE) | 16 | 7680 | 2.96 | 4.31 | 1020 | 0 | 0 |

- **Metric 1 — Protocol comparison / latency:** MCP is 1.3 to 1.7 times faster end to end. SSE pays for a separate HTTP request per message (header parsing plus request/response), while MCP reuses one open full-duplex socket.
- **Metric 2 — Scalability:** average latency rises by less than 1 ms from 2 to 16 clients (8× more connections, 64× more deliveries) with zero loss and zero duplicates. Throughput grows linearly with the fan-out.
- **Metric 3 — Message size (4 clients):** going from 50 to 4,000 characters raises average latency from 1.23 to 2.31 ms on MCP and from 2.01 to 2.64 ms on SSE. Most of the time is a fixed cost per message.
- **Additional-feature comparison:** cost of persistence. Switching SQLite from `synchronous=FULL` to `NORMAL` (WAL) cut MCP p50 latency from about 4.7 ms to about 1.0 ms (an fsync on every commit versus at checkpoints).
