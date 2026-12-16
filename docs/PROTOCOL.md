# Drop AI — WebSocket Protocol

The relay (`packages/relay/`) speaks JSON over WebSocket on `localhost:3040`
(env: `DORK_PREMIERE_RELAY_PORT`). Two logical channels share one port:

1. **CEP panel channel** — the panel inside Premiere connects here and receives `exec`
   requests.
2. **Client channel** — the MCP server (and the Electron launcher) connect here to send
   `exec`/`ping` requests.

Every message is a JSON object with an `id` (string, echoed back on responses) and a
`type`.

## Messages

### `exec` (client → relay → panel)

```json
{ "id": "550e8400-…", "type": "exec", "jsx": "app.project.name", "timeoutMs": 30000 }
```

- `jsx` — ExtendScript source to evaluate in Premiere. Required, non-empty.
- `timeoutMs` — optional per-exec deadline. Defaults to the relay's configured timeout
  (`DORK_PREMIERE_EXEC_TIMEOUT_MS`, default 30000ms).

### `execResult` (panel → relay → client)

```json
{ "id": "550e8400-…", "type": "execResult", "status": "ok", "result": "{\"name\":\"…\"}" }
```

```json
{ "id": "550e8400-…", "type": "execResult", "status": "error", "error": "message" }
```

- On success `status` is `"ok"` and `result` carries whatever the JSX returned
  (the panel always returns a JSON **string**, produced by `JSON.stringify` inside the JSX).
- On failure `status` is `"error"` and `error` carries a human-readable message.
- If no panel is connected when the `exec` arrives, the relay answers immediately with
  `error: "premiere-not-connected"`.
- If the panel does not answer within the deadline, the relay answers
  `error: "exec <id> timed out after <ms>ms"` — it never blocks forever.

### `ping` / `pong` (heartbeat)

```json
{ "id": "…", "type": "ping" }
{ "id": "…", "type": "pong", "premiere": true, "busy": false, "version": "25.1", "state": "ready" }
```

The relay sends `ping` to the panel every 5 seconds. The panel replies `pong` with:

- `premiere` — whether ExtendScript is currently reachable (always `true` for a live panel).
- `busy` — whether Premiere is mid-operation and should not be interrupted.
- `version` — the Premiere version string (may be `null`).
- `state` — **added by the relay** on answers it generates itself (see below); the panel
  does not need to send it. One of `ready|busy|stale|dead` (see "Panel states").

**Clients may also send `ping` to the relay itself.** The relay answers from tracked
panel state without touching Premiere:

```json
// client → relay
{ "id": "…", "type": "ping" }
// relay → client (answered locally from heartbeat state)
{ "id": "…", "type": "pong", "premiere": true, "busy": false, "version": "25.1", "state": "ready" }
```

`premiere` is `true` only when a panel with a **fresh** heartbeat (ready or busy) is
tracked. `state` reports the full state machine: it can be `stale` while `premiere`
is `false` (the panel is wedged but not yet reaped), and `dead` when no panel is
known at all.

## Health semantics

### Panel states

The relay tracks every socket that has sent a valid `pong` and computes a
liveness state for each Premiere panel, on demand, from the last heartbeat:

| State  | Meaning |
|--------|---------|
| `ready` | Panel claims `premiere:true`, heartbeat fresh (last pong within `HEARTBEAT_TIMEOUT_MS`, default 15s), `busy:false`. Eligible for `exec` routing. |
| `busy`  | Same as `ready` but `busy:true` (e.g. mid-export). Still eligible for `exec` routing — callers use `premiere_ping` to decide whether to wait instead of stacking work. |
| `stale` | Last pong older than `HEARTBEAT_TIMEOUT_MS` but the socket is still **open** and within a 3× grace window. The panel may be wedged in a long ExtendScript call. It receives **no new execs** (routing requires a fresh heartbeat), but it is **not reaped** and its in-flight execs keep their own per-exec timeouts. |
| `dead`  | Beyond the 3× grace window, or the socket closed, or the entry never claimed `premiere:true`. Removed from the relay's map on the next heartbeat tick; pending execs routed to it fail fast with `premiere-not-connected` instead of hanging. |

Transitions are automatic: a panel that resumes ponging moves `stale → ready/busy`
on its next heartbeat; a panel that goes silent moves `ready/busy → stale → dead`.

### Busy grace rule

A `busy` panel is **never** reaped before its 3× grace window expires (default
45s = 3 × 15s), even if it stops answering heartbeats entirely — exports and
other long JSX runs must survive a wedged heartbeat. The same grace applies to
non-busy panels, so `stale` is always observable (via `premiere_ping`'s `state`
or the launcher's "Not responding" label) before the panel is dropped.

### Reconnect-storm protection

The relay rate-limits new connections per IP with a sliding window: more than
**20 connections in 10 seconds from one IP** causes the excess sockets to be
terminated immediately, with a `WARN` log line naming the offending IP. The
normal pattern (one CEP panel + one MCP server + the launcher's per-tick ping
socket, all from localhost) stays far below the limit. Tunables:

- `DORK_RELAY_STORM_MAX_CONNECTS` (default `20`)
- `DORK_RELAY_STORM_WINDOW_MS` (default `10000`)

### MCP client retry / backoff policy

The MCP server's relay client (`packages/mcp-server/relay-client.js`) reconnects
with exponential backoff: **1s → 2s → 4s → … capped at 30s, plus up to 1s of
jitter**; the backoff resets on a successful connection. `getState()` reports
`connecting | connected | disconnected` at all times.

If the relay connection drops while `exec`/`ping` calls are in flight, every
pending promise is rejected immediately with an error whose message starts with
`relay-unavailable:` — callers never hang waiting for a response that cannot
arrive. A deliberate client `close()` rejects leftovers with `relay client
closed` instead.

### Heartbeat tunables

- `DORK_PREMIERE_HEARTBEAT_INTERVAL_MS` — how often the relay pings tracked
  panels (default `5000`).
- `DORK_PREMIERE_HEARTBEAT_TIMEOUT_MS` — how long a panel may go without a pong
  before it is `stale` (default `15000`); the dead/reap grace is 3× this value.

### Malformed input and fail-fast behavior (unchanged)

- **Panel missed heartbeats**: see "Panel states" above — a silent panel goes
  `stale` after ~15s and is dropped after ~45s. Subsequent `exec` requests fail
  fast with `premiere-not-connected` instead of hanging.
- **Busy**: the panel sets `busy: true` while a long JSX runs; the MCP tools surface
  this so callers can wait instead of stacking work on a busy host.
- **Malformed input**: unparseable or schema-invalid frames are ignored with a warning
  logged server-side; they never take down the relay.

## Reference

The canonical TypeScript-flavored shapes, factories, and validators live in
[`packages/common/protocol.js`](../packages/common/protocol.js).
