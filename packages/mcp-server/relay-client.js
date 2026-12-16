// Drop AI — WebSocket client from the MCP server to the relay.
// Copyright by Dork Industry.
//
// Speaks the @drop-ai/common wire protocol (exec/execResult, ping/pong).
// Auto-reconnects with exponential backoff (1s -> 30s) plus jitter.
// Pending exec/ping calls are rejected on timeout or on disconnect.

import WebSocket from 'ws';
import {
  getRelayPort,
  getExecTimeoutMs,
  createExecMessage,
  createPing,
  parseMessage,
} from '@drop-ai/common';

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const JITTER_MS = 1000;
const DEFAULT_PING_TIMEOUT_MS = 10000;

let idSeq = 0;
function nextId(prefix) {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

function logError(...args) {
  console.error('[drop-ai relay-client]', ...args);
}

/**
 * @param {{ port?: number, host?: string, pingTimeoutMs?: number }} opts
 * @returns {{ connect(): Promise<void>, on(event: 'state', cb: (state: string) => void): () => void,
 *   exec(jsx: string, opts?: { timeoutMs?: number, hostId?: string, engine?: string }): Promise<string>,
 *   ping(hostId?: string): Promise<{ premiere: boolean, busy: boolean, version: string|null, state: string|null, hosts: object|null }>,
 *   forHost(hostId: string, opts?: { engine?: string }): { exec(jsx: string, opts?: { timeoutMs?: number, engine?: string }): Promise<string>, ping(): Promise<{ premiere: boolean, busy: boolean, version: string|null, state: string|null, hosts: object|null }> },
 *   getState(): string, close(): Promise<void> }}
 */
export function createRelayClient({
  port = getRelayPort(),
  host = '127.0.0.1',
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
} = {}) {
  const url = `ws://${host}:${port}`;
  const stateListeners = new Set();
  const connectWaiters = new Map(); // resolve -> state-listener callback

  let ws = null;
  let state = 'disconnected'; // connecting | connected | disconnected
  let closed = false;
  let connecting = false;
  let backoffAttempt = 0;
  let reconnectTimer = null;
  const pending = new Map(); // id -> { resolve, reject, timer, kind }

  function setState(next) {
    if (state === next) return;
    state = next;
    for (const cb of [...stateListeners]) {
      try {
        cb(next);
      } catch (e) {
        logError('state listener threw:', e?.message ?? e);
      }
    }
  }

  function finish(id, fn) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    fn(p);
  }

  function rejectAll(err) {
    for (const id of [...pending.keys()]) {
      finish(id, (p) => p.reject(err));
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    setState('disconnected');
    const backoff = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** backoffAttempt);
    backoffAttempt += 1;
    const delay = backoff + Math.random() * JITTER_MS;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  }

  function handleMessage(data) {
    const parsed = parseMessage(data.toString());
    if (!parsed.ok) {
      logError('ignoring malformed relay message:', parsed.error);
      return;
    }
    const msg = parsed.message;
    const p = pending.get(msg.id);
    if (!p) return; // stale or unsolicited
    if (msg.type === 'execResult' && p.kind === 'exec') {
      finish(msg.id, ({ resolve, reject }) => {
        if (msg.status === 'ok') resolve(msg.result);
        else reject(new Error(msg.error || 'ExtendScript execution reported an error'));
      });
    } else if (msg.type === 'pong' && p.kind === 'ping') {
      finish(msg.id, ({ resolve }) => {
        resolve({
          // Top-level fields describe the REQUESTED host (hostId sent with
          // the ping, default 'premiere'); legacy callers reading these see
          // the same shape as before the plugin split.
          premiere: msg.premiere,
          busy: msg.busy,
          version: msg.version ?? null,
          // Relay-side panel state machine (ready|busy|stale|dead); null
          // when talking to an older relay that does not send it.
          state: typeof msg.state === 'string' ? msg.state : null,
          // Per-host status map from newer relays; null on older relays.
          hosts: msg.hosts !== null && typeof msg.hosts === 'object' ? msg.hosts : null,
        });
      });
    }
    // type/kind mismatch: ignore, the pending call keeps waiting for its timeout.
  }

  function open() {
    if (closed || connecting) return;
    if (ws && ws.readyState === WebSocket.OPEN) return;
    connecting = true;
    setState('connecting');
    let sock;
    try {
      sock = new WebSocket(url);
    } catch (err) {
      connecting = false;
      logError('failed to create socket:', err?.message ?? err);
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.on('open', () => {
      connecting = false;
      backoffAttempt = 0;
      setState('connected');
    });
    sock.on('message', handleMessage);
    sock.on('error', (err) => {
      // 'close' always follows an error; keep this quiet-ish.
      logError('socket error:', err?.message ?? err);
    });
    sock.on('close', () => {
      connecting = false;
      if (ws === sock) ws = null;
      // In-flight exec/ping promises must never hang on a dropped relay
      // connection: reject them with a clearly-prefixed error so callers
      // can distinguish "relay went away" from a Premiere-side failure.
      rejectAll(
        new Error('relay-unavailable: connection to the Drop AI relay was lost before a response arrived')
      );
      if (!closed) scheduleReconnect();
      else setState('disconnected');
    });
  }

  function ensureUsable() {
    if (closed) throw new Error('relay client is closed');
    if (state !== 'connected' || !ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        'not connected to the Drop AI relay — is the relay running and a host panel connected?'
      );
    }
  }

  function sendRequest(kind, message, timeoutMs) {
    return new Promise((resolve, reject) => {
      let entry;
      try {
        ensureUsable();
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(message.id);
        reject(
          new Error(
            kind === 'exec'
              ? `ExtendScript execution timed out after ${timeoutMs}ms`
              : `relay ping timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);
      entry = { resolve, reject, timer, kind };
      pending.set(message.id, entry);
      ws.send(JSON.stringify(message), (err) => {
        if (err) {
          finish(message.id, (p) => p.reject(new Error(`failed to send to relay: ${err.message}`)));
        }
      });
    });
  }

  /**
   * Start (or restart) the connection loop. Resolves when the client first
   * reaches 'connected', or immediately if the client is closed.
   */
  function connect() {
    if (closed) return Promise.resolve();
    open();
    if (state === 'connected') return Promise.resolve();
    return new Promise((resolve) => {
      const cb = (next) => {
        if (next === 'connected') {
          stateListeners.delete(cb);
          connectWaiters.delete(resolve);
          resolve();
        }
      };
      connectWaiters.set(resolve, cb);
      stateListeners.add(cb);
    });
  }

  function on(event, cb) {
    if (event !== 'state') throw new Error(`unsupported event: ${event} (only 'state' is emitted)`);
    if (typeof cb !== 'function') throw new Error('listener must be a function');
    stateListeners.add(cb);
    return () => stateListeners.delete(cb);
  }

  function exec(jsx, { timeoutMs = getExecTimeoutMs(), hostId = 'premiere', engine } = {}) {
    if (typeof jsx !== 'string' || jsx.length === 0) {
      return Promise.reject(new Error('jsx must be a non-empty string'));
    }
    // engine defaults to 'extendscript' inside createExecMessage; callers
    // targeting a JSFL host (e.g. Animate) pass engine: 'jsfl', or use
    // forHost() which picks it for them.
    return sendRequest(
      'exec',
      createExecMessage(nextId('exec'), jsx, { timeoutMs, hostId, engine }),
      timeoutMs
    );
  }

  function ping(hostId = 'premiere', opts = {}) {
    // Tolerate the legacy ping({ timeoutMs }) call shape.
    if (hostId !== null && typeof hostId === 'object') {
      opts = hostId;
      hostId = 'premiere';
    }
    const { timeoutMs = pingTimeoutMs } = opts;
    return sendRequest('ping', createPing(nextId('ping'), { hostId }), timeoutMs);
  }

  // Host-scoped client bound to one host app: every exec/ping is tagged
  // with its hostId, and execs default to the host's script engine
  // ('jsfl' for Animate, 'extendscript' everywhere else) unless the caller
  // overrides engine per call.
  function forHost(hostId, { engine } = {}) {
    if (typeof hostId !== 'string' || hostId.length === 0) {
      throw new Error('forHost requires a non-empty hostId string');
    }
    const defaultEngine = engine ?? (hostId === 'animate' ? 'jsfl' : 'extendscript');
    return {
      exec: (jsx, opts = {}) =>
        exec(jsx, { ...opts, hostId, engine: opts.engine ?? defaultEngine }),
      ping: () => ping(hostId),
    };
  }

  function getState() {
    return state;
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    for (const [resolve, cb] of [...connectWaiters]) {
      stateListeners.delete(cb);
      resolve();
    }
    connectWaiters.clear();
    rejectAll(new Error('relay client closed'));
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    connecting = false;
    setState('disconnected');
  }

  return { connect, on, exec, ping, forHost, getState, close };
}
