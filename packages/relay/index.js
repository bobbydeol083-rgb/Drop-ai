#!/usr/bin/env node
// Drop AI — WebSocket relay hub between the MCP server and host-app CEP
// panels (Premiere Pro, Animate, ...). Copyright by Dork Industry.
//
// The relay is the hub: the MCP server and every CEP panel connect here as
// plain WS clients. The relay routes `exec` requests to the first live panel
// OF THE REQUESTED HOST (msg.hostId, default 'premiere'), routes
// `execResult`/`pong` replies back to the requesting origin by id, and
// answers `ping` queries itself from its tracked panel state (pings are never
// forwarded to the panel).
//
// A socket counts as a "panel" once it has sent a valid pong with
// premiere:true; its host is msg.hostId when present, else 'premiere' for
// legacy panels. Sockets that have ponged but report premiere:false are
// still tracked (so pings report an honest state) but never receive execs.

import { WebSocketServer, WebSocket } from 'ws';
import {
  getRelayPort,
  getExecTimeoutMs,
  parseMessage,
  createExecResult,
  createPing,
  createPong,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
} from '@drop-ai/common';

// ---------------------------------------------------------------------------
// Tunables (env-overridable for tests; production defaults from the wire
// protocol). These MUST be read before the heartbeat timer below is created.
// ---------------------------------------------------------------------------

function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  const n = raw !== undefined ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// How often the relay pings tracked panels, and how long a panel may go
// without a pong before it is considered stale.
const HB_INTERVAL_MS = readPositiveIntEnv('DORK_PREMIERE_HEARTBEAT_INTERVAL_MS', HEARTBEAT_INTERVAL_MS);
const HB_TIMEOUT_MS = readPositiveIntEnv('DORK_PREMIERE_HEARTBEAT_TIMEOUT_MS', HEARTBEAT_TIMEOUT_MS);
// A stale panel is kept (not reaped) for this multiple of HB_TIMEOUT_MS so a
// long ExtendScript call (e.g. an export) that wedges the panel's heartbeat
// does not kill in-flight work. Busy panels are NEVER reaped before this.
const STALE_GRACE_FACTOR = 3;

// Reconnect-storm protection: at most STORM_MAX_CONNECTS new connections per
// STORM_WINDOW_MS from a single IP; the excess sockets are terminated.
const STORM_MAX_CONNECTS = readPositiveIntEnv('DORK_RELAY_STORM_MAX_CONNECTS', 20);
const STORM_WINDOW_MS = readPositiveIntEnv('DORK_RELAY_STORM_WINDOW_MS', 10_000);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// ws -> { lastPongAt, hostId, busy, version, clientId } for every socket
// that has sent at least one valid pong. hostId is the panel's claimed host
// ('premiere', 'animate', ...), or null for tracked non-panel sockets.
// clientId is a stable per-page-load id sent by newer panels so the relay
// can spot a reconnecting panel and drop its old half-open socket entry;
// legacy pongs carry no clientId (null).
// Only entries with a non-null hostId and a fresh heartbeat are "alive"
// and eligible to receive execs.
const panels = new Map();

// ip -> [ epochMs, ... ] of recent inbound connections (sliding window).
const connAttempts = new Map();

// exec id -> { origin, panel, timer, startedAt }
const pending = new Map();

// Launcher socket (registered via launcher-hello) + in-flight panel chats:
// chat id -> { panelWs, timer }.
let launcherWs = null;
const chatPending = new Map();
const CHAT_TIMEOUT_MS = 120000;

let pingSeq = 0;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const ts = () => new Date().toISOString();
const log = (msg) => console.log(`[relay] ${ts()} ${msg}`);
const warn = (msg) => console.log(`[relay] ${ts()} WARN ${msg}`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function send(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    warn(`not sending ${obj?.type ?? '?'}: socket not open`);
    return false;
  }
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (e) {
    warn(`send failed (${obj?.type ?? '?'}): ${e.message}`);
    return false;
  }
}

// First panel for `hostId` that has a fresh heartbeat. Defaults to
// 'premiere' so legacy execs (no hostId) keep their old routing.
function firstAlivePanel(hostId = 'premiere') {
  const now = Date.now();
  for (const [ws, info] of panels) {
    if (info.hostId === hostId && now - info.lastPongAt <= HB_TIMEOUT_MS) {
      return [ws, info];
    }
  }
  return null;
}

// First tracked socket claiming `hostId`, regardless of heartbeat
// freshness. Used for status answers (ping) so callers can distinguish a
// wedged panel (stale) from no panel at all (dead).
function firstPanel(hostId = 'premiere') {
  for (const [ws, info] of panels) {
    if (info.hostId === hostId) {
      return [ws, info];
    }
  }
  return null;
}

// Panel liveness state machine. Computed on demand from the tracked pong
// data — panels move between states automatically as heartbeats arrive or
// stop, no explicit transition bookkeeping needed.
//
//   ready: claims a host (hostId non-null), heartbeat fresh (lastPongAt
//          within HB_TIMEOUT_MS), not busy. The normal state; receives execs.
//   busy:  claims a host, fresh, busy=true (e.g. mid-export). Still receives
//          execs — callers decide whether to wait via premiere_ping.
//   stale: lastPongAt older than HB_TIMEOUT_MS but the socket is still OPEN
//          and within STALE_GRACE_FACTOR x HB_TIMEOUT_MS. The panel may be
//          wedged in a long host-app call; it is NOT reaped and its
//          in-flight execs keep their own timeouts, but it receives no new
//          execs until it pongs again.
//   dead:  beyond the grace window, or the socket is closed (or the entry
//          never claimed a host). Removed from the map on the next
//          heartbeat tick; pending execs fail fast at that point.
//
// A busy panel is NEVER reaped before its grace window expires, so exports
// and other long script runs survive a wedged heartbeat.
function panelState(ws, info, now = Date.now()) {
  if (info.hostId == null) return 'dead';
  if (ws.readyState !== WebSocket.OPEN) return 'dead';
  const age = now - info.lastPongAt;
  if (age <= HB_TIMEOUT_MS) return info.busy === true ? 'busy' : 'ready';
  if (age <= STALE_GRACE_FACTOR * HB_TIMEOUT_MS) return 'stale';
  return 'dead';
}

// Fail every pending exec that was routed to a dead panel so origins never
// hang forever.
function failPendingForPanel(panelWs, error) {
  for (const [id, entry] of pending) {
    if (entry.panel === panelWs) {
      clearTimeout(entry.timer);
      pending.delete(id);
      log(`exec ${id} failed: ${error}`);
      send(entry.origin, createExecResult(id, 'error', error));
    }
  }
}

// Reconnect-storm protection: sliding-window per-IP rate limit on new
// connections. Returns the number of connections from `ip` inside the
// current window (including this one).
function noteConnection(ip, now = Date.now()) {
  let arr = connAttempts.get(ip);
  if (!arr) {
    arr = [];
    connAttempts.set(ip, arr);
  }
  // Timestamps are pushed in order, so the front is always the oldest.
  while (arr.length > 0 && now - arr[0] > STORM_WINDOW_MS) arr.shift();
  arr.push(now);
  return arr.length;
}

// Drop window bookkeeping for IPs that have gone quiet, so the map cannot
// grow without bound.
function sweepConnAttempts(now = Date.now()) {
  for (const [ip, arr] of connAttempts) {
    while (arr.length > 0 && now - arr[0] > STORM_WINDOW_MS) arr.shift();
    if (arr.length === 0) connAttempts.delete(ip);
  }
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

function handleExec(origin, msg) {
  if (pending.has(msg.id)) {
    // Correlation ids must be unique while in flight; silently overwriting
    // would strand the first origin with no reply ever.
    warn(`duplicate exec id already pending: ${msg.id}`);
    send(origin, createExecResult(msg.id, 'error', `duplicate exec id already pending: ${msg.id}`));
    return;
  }

  // Host-aware routing: execs go to a live panel of the requested host.
  // Absent hostId means 'premiere' (legacy callers), so old traffic is
  // routed exactly as before the plugin split.
  const hostId = typeof msg.hostId === 'string' && msg.hostId ? msg.hostId : 'premiere';
  const alive = firstAlivePanel(hostId);
  if (!alive) {
    send(
      origin,
      createExecResult(
        msg.id,
        'error',
        hostId === 'premiere'
          ? // Legacy literal: existing tests, the launcher's string parsing,
            // and field installs depend on this exact prefix.
            'premiere-not-connected: no live CEP panel'
          : `${hostId}-not-connected: no live panel for host '${hostId}'`
      )
    );
    return;
  }

  const [panelWs] = alive;
  const timeoutMs =
    Number.isInteger(msg.timeoutMs) && msg.timeoutMs > 0 ? msg.timeoutMs : getExecTimeoutMs();
  const startedAt = Date.now();

  const timer = setTimeout(() => {
    pending.delete(msg.id);
    log(`exec ${msg.id} timed out after ${timeoutMs}ms`);
    send(
      origin,
      createExecResult(
        msg.id,
        'error',
        hostId === 'premiere'
          ? `exec timed out after ${timeoutMs}ms (Premiere busy/frozen?)`
          : `exec timed out after ${timeoutMs}ms (${hostId} busy/frozen?)`
      )
    );
  }, timeoutMs);

  pending.set(msg.id, { origin, panel: panelWs, timer, startedAt });
  send(panelWs, msg); // forward the exec untouched; the panel honors timeoutMs
  log(`exec ${msg.id} forwarded to ${hostId} panel`);
}

function handlePanelReply(ws, msg) {
  // Only sockets that have registered as panels may resolve pending execs.
  if (!panels.has(ws)) {
    warn(`${msg.type} ${msg.id} from non-panel socket; ignoring`);
    return;
  }
  const entry = pending.get(msg.id);
  if (!entry) {
    warn(`${msg.type} ${msg.id} matches no pending exec; ignoring`);
    return;
  }
  clearTimeout(entry.timer);
  pending.delete(msg.id);
  log(`exec ${msg.id} ${msg.type} forwarded to origin in ${Date.now() - entry.startedAt}ms`);
  send(entry.origin, msg);
}

// Per-host status summary for one host: connected mirrors the top-level
// `premiere` boolean semantics (fresh panel, ready or busy).
//
// FLAP FIX: the freshest heartbeat wins. When the CEP panel's socket
// hiccups and reconnects, the server briefly holds the old half-open
// socket entry alongside the new live one; reporting the first-inserted
// (stale) entry made the status card lie ("Not responding") until the
// reaper cleaned it up ~45s later. The first-inserted entry is now
// consulted only when no fresh entry exists, to distinguish a wedged
// panel (stale) from no panel at all (dead).
function hostStatus(hostId, now = Date.now()) {
  const found = firstAlivePanel(hostId) || firstPanel(hostId);
  const state = found ? panelState(found[0], found[1], now) : 'dead';
  const connected = state === 'ready' || state === 'busy';
  return {
    connected,
    busy: state === 'busy',
    version: connected ? found[1].version : null,
    state,
  };
}

function handlePing(ws, msg) {
  // The relay answers from its own tracked state; pings are never forwarded.
  // The top-level `premiere` boolean and `state` field describe the
  // REQUESTED host (msg.hostId, default 'premiere'), so legacy ping callers
  // see exactly the reply shape they always did. The additive `hosts` map
  // reports every known host plus the requested one (even when dead), so
  // multi-host callers can read all states from one ping.
  const hostId = typeof msg.hostId === 'string' && msg.hostId ? msg.hostId : 'premiere';
  const now = Date.now();
  const status = hostStatus(hostId, now);
  // Additive wire field: validators tolerate unknown fields, and both the
  // relay-client and the launcher read it when present.
  const pong = createPong(msg.id, {
    premiere: status.connected,
    busy: status.busy,
    version: status.version,
    hostId,
  });
  pong.state = status.state;
  pong.hosts = {};
  const seen = new Set();
  for (const [, info] of panels) {
    if (info.hostId != null && !seen.has(info.hostId)) {
      seen.add(info.hostId);
      pong.hosts[info.hostId] = hostStatus(info.hostId, now);
    }
  }
  if (!seen.has(hostId)) {
    // The requested host has no tracked panel at all: report it dead so
    // the caller does not have to special-case a missing key.
    pong.hosts[hostId] = { ...status };
  }
  send(ws, pong);
}

function handlePong(ws, msg) {
  // hostId derivation (wire contract): explicit msg.hostId wins; legacy
  // panels that only send the premiere boolean register as 'premiere';
  // sockets that claim neither are tracked as non-panels (null) and stay
  // dead — they are never exec targets.
  const hostId = msg.hostId || (msg.premiere === true ? 'premiere' : null);
  // Additive wire field (pongs only): a stable id generated once per panel
  // page-load. Legacy pongs omit it (null) and behave exactly as before.
  const clientId = typeof msg.clientId === 'string' && msg.clientId ? msg.clientId : null;
  if (hostId !== null && clientId !== null) {
    // Reconnect dedup: when the SAME clientId pongs from a NEW socket, the
    // older same-host+same-clientId entry is a half-open duplicate of the
    // panel's previous socket — evict it so stale first-inserted entries
    // can never shadow the live panel again. NEVER evict a busy entry
    // mid-exec: it ages out through the normal stale/dead lifecycle.
    for (const [otherWs, otherInfo] of [...panels]) {
      const otherStale = Date.now() - (otherInfo.lastPongAt || 0) > 15000;
      if (
        otherWs !== ws &&
        otherInfo.hostId === hostId &&
        otherInfo.clientId === clientId &&
        otherInfo.busy !== true &&
        otherStale
      ) {
        panels.delete(otherWs);
        const pendHostId = otherInfo.hostId ?? 'premiere';
        failPendingForPanel(
          otherWs,
          pendHostId === 'premiere'
            ? 'premiere-not-connected: panel socket replaced by reconnect'
            : `${pendHostId}-not-connected: panel socket replaced by reconnect`
        );
        try {
          otherWs.terminate();
        } catch {
          // already gone
        }
        log(`replaced half-open duplicate panel (host '${hostId}', clientId ${clientId})`);
      }
    }
  }
  panels.set(ws, {
    lastPongAt: Date.now(),
    hostId,
    busy: msg.busy,
    version: msg.version ?? null,
    clientId,
  });
  log(
    `pong from ${hostId ?? 'non-panel client'} (busy=${msg.busy} version=${msg.version ?? 'null'})`
  );
  // A pong may also resolve a pending exec (route by id, per the wire
  // contract). A plain heartbeat reply that matches nothing is expected and
  // stays silent — no warning noise every 5 seconds.
  const entry = pending.get(msg.id);
  if (entry) {
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    log(`exec ${msg.id} pong forwarded to origin in ${Date.now() - entry.startedAt}ms`);
    send(entry.origin, msg);
  }
}

function onMessage(ws, raw) {
  const parsed = parseMessage(raw);
  if (!parsed.ok) {
    warn(`invalid message: ${parsed.error}`);
    // Best effort: if we can still extract a usable string id with type exec,
    // tell that origin what went wrong instead of leaving it hanging.
    try {
      const m = JSON.parse(String(raw));
      if (m && typeof m === 'object' && typeof m.id === 'string' && m.id && m.type === 'exec') {
        send(ws, createExecResult(m.id, 'error', `invalid exec message: ${parsed.error}`));
      }
    } catch {
      // not usable; the warning above is all we do
    }
    return;
  }

  const msg = parsed.message;
  switch (msg.type) {
    case 'exec':
      handleExec(ws, msg);
      break;
    case 'execResult':
      handlePanelReply(ws, msg);
      break;
    case 'pong':
      handlePong(ws, msg);
      break;
    case 'ping':
      handlePing(ws, msg);
      break;
    case 'launcher-hello':
      launcherWs = ws;
      log('launcher registered for panel chat');
      break;
    case 'panel-chat':
      handlePanelChat(ws, msg);
      break;
    case 'panel-chat-reply':
      handleChatReply(ws, msg);
      break;
    default:
      // Unreachable: parseMessage rejects unknown types, but stay total.
      warn(`unhandled message type: ${String(msg.type)}`);
  }
}

// Panel chat: CEP panels hold no backend token, so chat requests travel
// panel -> relay -> launcher (which owns the user token and calls /api/chat),
// and replies travel back by chat id.
function handlePanelChat(ws, msg) {
  if (ws === launcherWs) {
    warn('panel-chat from the launcher socket; ignoring');
    return;
  }
  if (!launcherWs || launcherWs.readyState !== WebSocket.OPEN) {
    send(ws, { type: 'panel-chat-reply', id: msg.id, error: 'chat unavailable: launcher not connected' });
    return;
  }
  if (chatPending.has(msg.id)) {
    warn(`duplicate panel-chat id already pending: ${msg.id}`);
    return;
  }
  const timer = setTimeout(() => {
    chatPending.delete(msg.id);
    send(ws, { type: 'panel-chat-reply', id: msg.id, error: 'chat timed out' });
    log(`panel-chat ${msg.id} timed out`);
  }, CHAT_TIMEOUT_MS);
  chatPending.set(msg.id, { panelWs: ws, timer });
  send(launcherWs, { type: 'panel-chat', id: msg.id, message: msg.message, history: msg.history || [] });
  log(`panel-chat ${msg.id} forwarded to launcher`);
}

function handleChatReply(ws, msg) {
  if (ws !== launcherWs) {
    warn(`panel-chat-reply from non-launcher socket; ignoring`);
    return;
  }
  const entry = chatPending.get(msg.id);
  if (!entry) {
    warn(`panel-chat-reply ${msg.id} matches no pending chat; ignoring`);
    return;
  }
  clearTimeout(entry.timer);
  chatPending.delete(msg.id);
  send(entry.panelWs, {
    type: 'panel-chat-reply',
    id: msg.id,
    // The CEP panel matches replies by requestId (it sends id == requestId).
    requestId: msg.id,
    ...(msg.error ? { error: msg.error } : { reply: msg.reply || '' }),
  });
}

function onSocketClose(ws) {
  // Read the tracked info BEFORE deleting: pending execs fail with the
  // host-specific not-connected error (the literal 'premiere-not-connected'
  // for premiere panels, preserving the legacy string exactly).
  const info = panels.get(ws);
  const hostId = info?.hostId ?? 'premiere';
  const wasTracked = panels.delete(ws);
  if (wasTracked) {
    log(`${info?.hostId ?? 'untracked'} panel disconnected`);
    failPendingForPanel(
      ws,
      hostId === 'premiere'
        ? 'premiere-not-connected: panel disconnected'
        : `${hostId}-not-connected: panel disconnected`
    );
  } else {
    log('client disconnected');
  }
  if (ws === launcherWs) {
    launcherWs = null;
    log('launcher disconnected; panel chat unavailable');
    for (const [id, entry] of chatPending) {
      clearTimeout(entry.timer);
      send(entry.panelWs, { type: 'panel-chat-reply', id, error: 'chat unavailable: launcher disconnected' });
    }
    chatPending.clear();
  }
  // Origins that went away: their execs can never be delivered; drop them.
  for (const [id, entry] of pending) {
    if (entry.origin === ws) {
      clearTimeout(entry.timer);
      pending.delete(id);
      log(`exec ${id} abandoned: origin disconnected`);
    }
  }
}

// ---------------------------------------------------------------------------
// Heartbeat: actively ping panels, reap the silent ones
// ---------------------------------------------------------------------------

function heartbeatTick() {
  const now = Date.now();
  sweepConnAttempts(now);
  for (const [ws, info] of [...panels]) {
    const state = panelState(ws, info, now);
    if (state === 'dead') {
      const cause =
        ws.readyState !== WebSocket.OPEN ? 'panel connection lost' : 'panel heartbeat timed out';
      const hostId = info.hostId ?? 'premiere';
      log(`panel dead (host '${hostId}'; ${cause}; last pong ${now - info.lastPongAt}ms ago); removing`);
      failPendingForPanel(
        ws,
        hostId === 'premiere'
          ? `premiere-not-connected: ${cause}`
          : `${hostId}-not-connected: ${cause}`
      );
      panels.delete(ws);
      try {
        ws.terminate();
      } catch {
        // already gone
      }
      continue;
    }
    if (state === 'stale' && info._lastState !== 'stale') {
      // Log the ready/busy -> stale transition once per episode so a wedged
      // panel is visible in the logs without spamming every tick.
      log(
        `panel stale (host '${info.hostId ?? 'unknown'}'; no pong for ${now - info.lastPongAt}ms; within ${STALE_GRACE_FACTOR}x grace, keeping)`
      );
    }
    info._lastState = state;
    send(ws, createPing(`hb-${++pingSeq}`));
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const port = getRelayPort();
const wss = new WebSocketServer({ port });

wss.on('listening', () => {
  log(`listening on ws://127.0.0.1:${port}`);
});

wss.on('error', (err) => {
  log(`server error: ${err.message}`);
  process.exit(1);
});

wss.on('connection', (ws, req) => {
  const ip = req?.socket?.remoteAddress ?? 'unknown';
  const recent = noteConnection(ip);
  if (recent > STORM_MAX_CONNECTS) {
    // Reconnect storm: drop the excess socket immediately instead of
    // letting a wedged client spin up unbounded connections.
    warn(
      `reconnect storm from ${ip}: ${recent} connections in the last ${STORM_WINDOW_MS}ms ` +
        `(limit ${STORM_MAX_CONNECTS}); terminating excess socket`
    );
    try {
      ws.terminate();
    } catch {
      // already gone
    }
    return;
  }
  log(`client connected (${ip})`);
  ws.on('message', (raw) => onMessage(ws, raw));
  ws.on('error', (err) => warn(`socket error: ${err.message}`));
  ws.on('close', () => onSocketClose(ws));
  // One ping right away so a genuine CEP panel registers promptly instead of
  // waiting for the first heartbeat interval.
  send(ws, createPing(`hb-${++pingSeq}`));
});

const hbTimer = setInterval(heartbeatTick, HB_INTERVAL_MS);

// Never crash on a stray exception; log it and keep serving.
process.on('uncaughtException', (err) => {
  warn(`uncaught exception: ${err?.message ?? err}`);
});
process.on('unhandledRejection', (reason) => {
  warn(`unhandled rejection: ${reason?.message ?? reason}`);
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}; shutting down`);
  clearInterval(hbTimer);
  for (const [, entry] of pending) clearTimeout(entry.timer);
  pending.clear();
  for (const ws of wss.clients) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  wss.close(() => {
    log('server closed');
    process.exit(0);
  });
  // Failsafe: never hang the process during shutdown either.
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
