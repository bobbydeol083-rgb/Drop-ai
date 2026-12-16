# Drop AI

**Copyright by Dork Industry**

Drop AI is a production-ready, fully local MCP agent for Adobe Premiere Pro. An LLM client
(Claude Desktop, or any MCP-capable host) drives Premiere through nineteen carefully-scoped
tools: heartbeat, project/sequence inspection, timeline queries, media import, clip
insertion, a guarded ExtendScript escape hatch, a local knowledge base (Premiere
ExtendScript reference + your own rulebooks, searched semantically), an asset
library (.mogrt templates, .cube LUTs, b-roll) that can be placed onto the timeline
at exact tracks and timecodes, and job-based Adobe Media Encoder export with
polling, cancellation, and disconnect detection.

## Architecture

```
LLM client ──stdio──▶ mcp-server ──WebSocket (localhost:3040)──▶ relay
                                                              │
                              CEP panel inside Premiere Pro ◀─┘
                                                              │
                        launcher (Electron) supervises relay + mcp-server
```

- **`packages/relay/`** — WebSocket hub on `localhost:3040` (override with
  `DORK_PREMIERE_RELAY_PORT`). Routes `exec` requests to the CEP panel, answers
  heartbeats, enforces per-exec timeouts. Never blocks indefinitely.
- **`packages/mcp-server/`** — Node.js MCP server (stdio). Nineteen tools; talks to the
  relay over WebSocket. The only piece the LLM client launches.
- **`packages/knowledge/`** — local RAG: LanceDB vector store plus on-device embeddings
  (transformers.js). Indexes the bundled Premiere ExtendScript reference and the user's
  own rulebooks. See [`docs/KNOWLEDGE.md`](docs/KNOWLEDGE.md).
- **`packages/assets/`** — asset manifest: `.mogrt` templates, `.cube` LUTs, b-roll
  clips with tag search and timeline placement. See [`docs/ASSETS.md`](docs/ASSETS.md).
- **`packages/common/`** — shared protocol, timecode (ticks ↔ timecode), path
  utilities, and private app-data directory resolution used by every package.
- **`plugins/premiere/cep/`** — Adobe CEP extension that lives inside Premiere Pro. Maintains the
  WebSocket connection, executes JSX, answers heartbeats.
- **`launcher/`** — Electron desktop app. Detects Premiere, supervises the relay and
  MCP server (restart on crash, log capture), shows Connected/Disconnected status dots,
  Start/Stop/Retry, a log viewer, and the future remote-access token panel.

## Requirements

- Node.js 20+ (developed and tested on Node 24)
- Adobe Premiere Pro 2024+ (for the CEP panel)
- macOS or Windows (the CEP panel and launcher target both)

## Install & run

```bash
cd ~/workspace/drop-ai
npm install            # install all workspace dependencies
npm test               # run the full test suite (190 tests)
```

### 1. Start the relay

```bash
node packages/relay/index.js
# or on a custom port:
DORK_PREMIERE_RELAY_PORT=4040 node packages/relay/index.js
```

### 2. Start the MCP server (stdio — launched by your MCP client)

Add to your MCP client's config (e.g. Claude Desktop `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "drop-ai": {
      "command": "node",
      "args": ["/path/to/drop-ai/packages/mcp-server/index.js"]
    }
  }
}
```

Run manually for debugging (sends MCP JSON-RPC on stdin, responses on stdout):

```bash
node packages/mcp-server/index.js
```

### 3. Install the CEP panel

See [plugins/premiere/cep/INSTALL.md](plugins/premiere/cep/INSTALL.md): copy the extension into the CEP
extensions folder, enable PlayerDebugMode for unsigned extensions, restart Premiere.
The panel connects to `ws://localhost:3040` automatically with reconnect backoff.

### 4. Launcher (optional, one-click)

```bash
npm run dev:launcher
```

The launcher detects Premiere, starts the relay, and shows live status dots for
relay / Premiere / MCP, plus **Knowledge** (upload and search rulebooks) and
**Assets** (register, tag, and place media on the timeline) screens.
The **API token** card starts/stops a bearer-gated **remote HTTP server**
(`http://127.0.0.1:3100/mcp`) so web LLMs can drive the same tools —
see [`docs/REMOTE_HTTP.md`](docs/REMOTE_HTTP.md).
End users never need a terminal: **Start → READY.**

### 5. Remote HTTP transport (optional, for web LLMs)

```bash
npm run start:http
# DORK_DROP_AI_HTTP_PORT=3100 DORK_DROP_AI_HTTP_TOKEN=<token> npm run start:http
```

Serves all MCP tools over bearer-gated Streamable HTTP on `127.0.0.1:3100`
(`POST /mcp`). Binds loopback only; reach it from another machine solely
through an encrypted tunnel. Full setup, token management, and Cloudflare
Tunnel instructions: [`docs/REMOTE_HTTP.md`](docs/REMOTE_HTTP.md).

## Documentation

- [`docs/PROTOCOL.md`](docs/PROTOCOL.md) — the WebSocket message protocol
- [`docs/TOOLS.md`](docs/TOOLS.md) — all nineteen MCP tools, schemas, and the
  `execute_extendscript` danger-scan policy
- [`docs/EXPORT.md`](docs/EXPORT.md) — job-based AME export: polling model,
  preset requirements, verified Encoder API facts, and honest limits
- [`docs/KNOWLEDGE.md`](docs/KNOWLEDGE.md) — local RAG: embeddings, chunking,
  rulebook uploads, privacy
- [`docs/ASSETS.md`](docs/ASSETS.md) — asset manifest schema, tagging, LUT
  application, timeline placement
- [`docs/REMOTE_HTTP.md`](docs/REMOTE_HTTP.md) — bearer-gated Streamable HTTP
  transport for web LLMs: setup, token management, tunnel path, security

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `premiere_ping` → `premiere: false` | CEP panel not loaded or not connected | Open Window → Extensions → Drop AI in Premiere; check the relay log for a panel connection |
| `error: premiere-not-connected` | Relay has no panel | Start Premiere with the panel installed |
| Exec hangs then errors `timed out` | Premiere busy/frozen on a modal dialog | Dismiss the dialog in Premiere; busy panels are dropped after missed heartbeats |
| Port 3040 already in use | Another relay instance | Set `DORK_PREMIERE_RELAY_PORT` and point the panel/MCP server at it |
| CEP panel shows a blank panel | Unsigned-extension blocking | Enable PlayerDebugMode (see plugins/premiere/cep/INSTALL.md) and restart Premiere |

## License

Copyright by Dork Industry. All rights reserved.
