# Drop AI load test — runs from YOUR machine

The VM can't do this (its proxy dies past ~1000 concurrent connections), so the
staged test runs from your Windows machine with the Node you already have.

## Files

- `loadtest.cjs` — zero-dependency runner (Node 18+ built in, no npm install)

## One command

Open PowerShell in this folder, then:

```powershell
node loadtest.cjs --stage 200
```

or the full staged run your boss spec'd (200 → 500 → 1000 → 3000 → 5000 → 10000),
with a 30-second cooldown between stages:

```powershell
node loadtest.cjs --all
```

Target is the real desktop download path for a small 88 KB SFX preset
(`Click 06`), so the test measures connection handling, not bandwidth:

```
https://mcpagent.cloud/api/presets/6ad4d9e00f9ef8736329e2fa/download
```

Test a bigger asset instead (drives more bytes through the pipe):

```powershell
node loadtest.cjs --stage 1000 --url "https://mcpagent.cloud/api/presets/<preset-id>/download"
```

## Before the big stages — one server tweak

`/api/presets` is currently rate-limited to **300 requests / 60s**. Every request
past that returns 429 — which is expected and counted separately by the script,
but it masks true capacity. For the 1000+ stages, the limiter should be
temporarily raised (or your IP whitelisted) for the test window, then restored.

## What the numbers mean

Each stage prints: `200 OK` count, `429 rate-limited` count, other errors,
requests/sec, MB downloaded, and latency p50/p95/p99/max.

After a same-file burst, the server side is checked separately (DownloadLog:
exactly one `cached:false` row for the file = the "one agent, one Drive fetch"
coalescing held; everything else served from cache).

## Windows tuning (only if the 5000/10000 stages error out)

10,000 simultaneous connections can exhaust default ephemeral ports. If you see
`ECONNREFUSED`/`ENOBUFS` (not 429s), raise the dynamic port range once as admin:

```powershell
netsh int ipv4 set dynamicport tcp start=1025 num=64511
```

then reboot and rerun.
