# Benchmark results

Generated 2026-12-13T20:44:42.756Z against http://localhost:3998.
30 messages per client, one every 10 ms, all clients in one group (full fan-out).
Each row is the median of 5 runs; lost and duplicates are totals of all runs.

## Clients and protocols (50-character messages)

| Protocol | Clients | Msgs sent | Deliveries | Avg latency (ms) | p50 | p95 | Max | Delivered msg/s | Lost | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MCP/1.0 (WebSocket) | 2 | 60 | 120 | 1.26 | 1.15 | 2.53 | 2.82 | 128 | 0 | 0 |
| MCP/1.0 (WebSocket) | 4 | 120 | 480 | 1.49 | 1.50 | 2.08 | 4.46 | 256 | 0 | 0 |
| MCP/1.0 (WebSocket) | 8 | 240 | 1920 | 1.46 | 1.38 | 2.25 | 13.85 | 513 | 0 | 0 |
| MCP/1.0 (WebSocket) | 16 | 480 | 7680 | 1.90 | 1.52 | 2.80 | 39.88 | 1024 | 0 | 0 |
| JSON (HTTP + SSE) | 2 | 60 | 120 | 2.20 | 1.94 | 4.21 | 6.17 | 128 | 0 | 0 |
| JSON (HTTP + SSE) | 4 | 120 | 480 | 1.93 | 1.65 | 2.95 | 15.25 | 255 | 0 | 0 |
| JSON (HTTP + SSE) | 8 | 240 | 1920 | 2.53 | 2.21 | 3.69 | 32.70 | 513 | 0 | 0 |
| JSON (HTTP + SSE) | 16 | 480 | 7680 | 2.96 | 2.78 | 4.31 | 35.44 | 1020 | 0 | 0 |

## Message size

| Protocol | Message size (characters) | Clients | Deliveries | Avg latency (ms) | p95 | Lost | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MCP/1.0 (WebSocket) | 50 | 4 | 480 | 1.23 | 1.88 | 0 | 0 |
| JSON (HTTP + SSE) | 50 | 4 | 480 | 2.01 | 3.24 | 0 | 0 |
| MCP/1.0 (WebSocket) | 1000 | 4 | 480 | 1.38 | 1.88 | 0 | 0 |
| JSON (HTTP + SSE) | 1000 | 4 | 480 | 2.18 | 4.30 | 0 | 0 |
| MCP/1.0 (WebSocket) | 4000 | 4 | 480 | 2.31 | 3.35 | 0 | 0 |
| JSON (HTTP + SSE) | 4000 | 4 | 480 | 2.64 | 4.32 | 0 | 0 |
