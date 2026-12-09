# Benchmark results

Generated 2026-11-25T13:46:09.299Z against http://localhost:3999.
30 messages per client, one every 10 ms, all clients in one group (full fan-out).

| Protocol | Clients | Msgs sent | Deliveries | Avg latency (ms) | p50 | p95 | Max | Delivered msg/s | Lost | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MCP/1.0 (WebSocket) | 2 | 60 | 120 | 1.09 | 1.07 | 1.56 | 1.90 | 128 | 0 | 0 |
| MCP/1.0 (WebSocket) | 4 | 120 | 480 | 1.01 | 0.97 | 1.43 | 2.12 | 257 | 0 | 0 |
| MCP/1.0 (WebSocket) | 8 | 240 | 1920 | 1.02 | 0.91 | 1.42 | 10.29 | 514 | 0 | 0 |
| MCP/1.0 (WebSocket) | 16 | 480 | 7680 | 1.10 | 0.99 | 1.61 | 9.87 | 1026 | 0 | 0 |
| JSON (HTTP + SSE) | 2 | 60 | 120 | 11.14 | 16.84 | 18.31 | 19.34 | 120 | 0 | 0 |
| JSON (HTTP + SSE) | 4 | 120 | 480 | 10.53 | 16.58 | 18.43 | 19.74 | 248 | 0 | 0 |
| JSON (HTTP + SSE) | 8 | 240 | 1920 | 10.37 | 16.44 | 18.41 | 19.84 | 505 | 0 | 0 |
| JSON (HTTP + SSE) | 16 | 480 | 7680 | 10.15 | 16.01 | 18.39 | 29.82 | 1026 | 0 | 0 |
