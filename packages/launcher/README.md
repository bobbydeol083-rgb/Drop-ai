# Drop AI — desktop launcher

Copyright by Dork Industry.

One-click Electron app that runs the Drop AI stack locally. The end user never
touches a terminal: **Start** spawns the relay and the MCP server as supervised
child processes, status dots turn green, and the banner reads **READY**.

## Run

From the repo root:

```bash
npm run dev --workspace @drop-ai/launcher
```

(Production builds via `electron-builder` are Phase-2 packaging; `npm start`
in this workspace runs the same dev entrypoint.)

## What each file does

| File | Role |
|---|---|
| `main.js` | Electron main process: single-instance lock, tray, window, IPC handlers, process supervision, heartbeat. |
| `preload.js` | `contextBridge` expose of **only** the allow-listed API (`dropai.start/stop/retry/getStatus/getLogs/clearLogs/onStatus/onLog`, `dropai.token.*`). No Node globals leak to the renderer. |
| `lib/premiere-detector.js` | Pure `PremiereDetector` logic: probes standard install paths for Premiere Pro 2025/2024/2023 on win32 and darwin via `fs.existsSync` — never executes anything. Platform is injectable for tests. |
| `lib/token-store.js` | `TokenStore` for the Phase-3 HTTP transport API token: `userData/drop-ai-token.json` at mode `0o600` (dir `0o700`), `getOrCreate()` mints a 64-hex-char token, `rotate()` replaces it, plus the display `maskToken()` helper. |
| `lib/ring-buffer.js` | Fixed-capacity (500-line) in-memory log ring buffer shared by both child processes. |
| `renderer/index.html` | Light SaaS dashboard markup: header, READY banner, three status cards, controls, log viewer, token card, footer. |
| `renderer/styles.css` | Original light theme: white cards on `#f6f7f9`, one restrained blue accent. |
| `renderer/renderer.js` | DOM-only UI logic: status dots, auto-tailing logs, token reveal auto-remask (10 s). |
| `assets/tray.png` | 32×32 tray icon (dark rounded badge + play triangle), generated with PIL. |

## Behaviour notes

- **Start order:** relay first; the launcher polls TCP `127.0.0.1:3040` for up to 10 s, then spawns the MCP server (stdin/stdout ignored, stderr piped for logs).
- **Supervision:** restart-on-crash with backoff 1 s → 2 s → 4 s → 8 s (capped 30 s); after 10 consecutive crashes the launcher stops retrying and surfaces the last log lines in the error state. One minute of stable uptime forgives earlier crashes.
- **Heartbeat:** every 5 s the launcher opens a `ws` client to the relay, sends `{type:"ping"}`, and updates the Premiere status from the `pong` (`premiere`/`busy`/`version`). Relay health = TCP connectable; MCP health = child process alive.
- **Logs:** stdout+stderr of both children feed a 500-line ring buffer (live in the Log viewer card) and append to `userData/logs/drop-ai-<YYYY-MM-DD>.log`.
- **Token card:** masked by default (`abcd…ef`); Copy writes via the main process clipboard; Reveal shows it for 10 s then auto-remasks; Rotate mints a fresh one.
- **Quit:** tray menu → Quit sends SIGTERM to the children and closes the tray. Closing the window just hides it back to the tray.
