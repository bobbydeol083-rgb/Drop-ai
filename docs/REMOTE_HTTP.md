# Drop AI — Remote HTTP transport

Lets a remote web LLM (or any MCP client that speaks Streamable HTTP) drive
Premiere Pro through the same relay as the stdio server — every MCP tool
(core, knowledge, assets, and the AME export tools) is served over
`POST /mcp`, gated by a bearer token.

Copyright by Dork Industry.

## What it is

`packages/mcp-server/http-server.js` is a second entry point next to the
stdio server (`index.js`). It speaks the
[MCP Streamable HTTP transport](https://spec.modelcontextprotocol.io/specification/basic/transports/)
in **stateless mode** (a fresh transport + server per request, plain JSON
responses), so any client that can POST JSON-RPC works — no session affinity
needed.

```
web LLM ──HTTPS──▶ cloudflared ──localhost──▶ http-server.js ──ws──▶ relay ──ws──▶ CEP panel ──▶ Premiere Pro
                    (tunnel)                  :3100  ▲ bearer token required
```

## Setup

### Option A — from the launcher (recommended)

Open the **API token** card in the launcher and press **Start remote server**.
The launcher supervises the HTTP child like the relay and the stdio server:
crash-restart with backoff, independent start/stop, live dot + URL
(`http://127.0.0.1:3100/mcp`) in the card.

### Option B — standalone

```bash
npm run start:http
# or directly:
node packages/mcp-server/http-server.js
```

The standalone server needs the relay running too:

```bash
node packages/relay/index.js   # terminal 1
node packages/mcp-server/http-server.js   # terminal 2
```

## Token management

Resolution order, first hit wins:

1. **`DORK_DROP_AI_HTTP_TOKEN`** — explicit bearer token for this run.
2. **Shared token file** — read (or minted on first run) at
   `DORK_DROP_AI_TOKEN_FILE` when set, otherwise
   `<dataDir>/drop-ai-token.json` (e.g. `~/.config/dropai/drop-ai-token.json`
   on Linux, `%APPDATA%/DropAI` on Windows,
   `~/Library/Application Support/DropAI` on macOS). Stored `0600`,
   parent directory `0700`.

The launcher always points the HTTP child at its own
`userData/drop-ai-token.json` via `DORK_DROP_AI_TOKEN_FILE`, so the token you
see in the **API token** card is exactly the token the remote server expects.
**Rotate** in the launcher to invalidate every remote client at once — the
child reads the file on each request, so rotation takes effect immediately
with no restart.

Client usage:

```bash
curl -s http://127.0.0.1:3100/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize",
       "params":{"protocolVersion":"2025-03-26","capabilities":{},
                 "clientInfo":{"name":"my-client","version":"1.0"}}}'
```

Missing or wrong tokens get `401 {"error": "unauthorized"}`. The token value
is never written to logs — only `auth ok` / `auth failed`.

## Binding

| Variable | Default | Meaning |
|---|---|---|
| `DORK_DROP_AI_HTTP_PORT` | `3100` | Listen port |
| `DORK_DROP_AI_HTTP_HOST` | `127.0.0.1` | Listen address |

The server binds **loopback only** by default. If you bind a non-loopback
address it prints a loud stderr warning: the bearer token grants **full
control of Premiere Pro** (`execute_extendscript` runs arbitrary JSX) to
anyone who can reach the port. Never expose the port directly to a LAN or
the internet — reach it from outside this machine **only through an
encrypted tunnel**.

## Cloudflare Tunnel path (HTTPS for web LLMs)

The supported way to give a hosted LLM HTTPS access without opening any
inbound port:

```bash
# 1. Start the HTTP server bound to loopback (default)
node packages/mcp-server/http-server.js

# 2. Expose it over an encrypted tunnel (no open ports, TLS terminated by Cloudflare)
cloudflared tunnel --url http://127.0.0.1:3100
# → https://<random>.trycloudflare.com  (or your named tunnel hostname)
```

Your MCP client then points at `https://<tunnel-host>/mcp` with
`Authorization: Bearer <token>`. For a stable hostname, create a named
tunnel once:

```bash
cloudflared tunnel login
cloudflared tunnel create dropai-remote
cloudflared tunnel route dns dropai-remote mcp.example.com
cloudflared tunnel run --url http://127.0.0.1:3100 dropai-remote
```

## Security warnings

- **The token is the whole lock.** Anyone with the bearer token can run
  arbitrary ExtendScript in your Premiere Pro session, read your knowledge
  base, and place/export media. Treat it like a password: never paste it
  into chat logs, screenshots, or version control.
- **Rotate after any suspected leak** (launcher → API token → Rotate).
  Old tokens stop working immediately.
- **Never bind `0.0.0.0` / expose the port directly.** The transport has no
  TLS of its own; the tunnel provides encryption and keeps the port off the
  public internet.
- The HTTP server and the stdio server are independent entry points —
  running both at once is fine; they share the relay.
