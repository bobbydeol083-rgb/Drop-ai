// Drop AI — relay <-> CEP panel wire protocol.
// Copyright by Dork Industry.
//
// All messages are JSON objects with an `id` (string, request correlation)
// and a `type` discriminator:
//
//   { id, type: "exec", jsx: string, timeoutMs?: number, hostId?: string,
//     engine?: "extendscript" | "jsfl" }
//     -> { id, type: "execResult", status: "ok", result: string }
//     -> { id, type: "execResult", status: "error", error: string }
//
//   { id, type: "ping", hostId?: string }
//     -> { id, type: "pong", busy: boolean, version: string|null,
//          hostId?: string, premiere?: boolean (legacy identity, optional),
//          state?: string, hosts?: object }
//
// `result` is always a string (ExtendScript helpers JSON.stringify their
// payloads; the relay passes it through untouched).
//
// `hostId` identifies which host app a message is for/from ('premiere',
// 'animate', ...). It is optional on the wire; when absent the relay treats
// the message as premiere traffic, exactly like the pre-plugin protocol.
// Unknown fields are tolerated everywhere (validateMessage only checks
// hostId/engine when they are present).

export const DEFAULT_RELAY_PORT = 3040;
export const RELAY_PORT_ENV = 'DORK_PREMIERE_RELAY_PORT';
export const DEFAULT_EXEC_TIMEOUT_MS = 30000;
export const EXEC_TIMEOUT_ENV = 'DORK_PREMIERE_EXEC_TIMEOUT_MS';
export const HEARTBEAT_INTERVAL_MS = 5000;
export const HEARTBEAT_TIMEOUT_MS = 15000;

export function getRelayPort() {
  const raw = process.env[RELAY_PORT_ENV];
  const n = raw !== undefined ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_RELAY_PORT;
}

export function getExecTimeoutMs() {
  const raw = process.env[EXEC_TIMEOUT_ENV];
  const n = raw !== undefined ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_EXEC_TIMEOUT_MS;
}

export function createExecMessage(
  id,
  jsx,
  { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, hostId = 'premiere', engine = 'extendscript' } = {}
) {
  return {
    id: String(id),
    type: 'exec',
    jsx: String(jsx),
    timeoutMs,
    hostId: String(hostId),
    engine: String(engine),
  };
}

export function createExecResult(id, status, payload) {
  if (status === 'ok') {
    return { id: String(id), type: 'execResult', status: 'ok', result: String(payload ?? '') };
  }
  return { id: String(id), type: 'execResult', status: 'error', error: String(payload ?? 'unknown error') };
}

export function createPing(id, { hostId } = {}) {
  const msg = { id: String(id), type: 'ping' };
  // Optional and passed through only when given, so legacy callers that
  // inspect the exact message shape see no change.
  if (hostId !== undefined && hostId !== null) msg.hostId = String(hostId);
  return msg;
}

export function createPong(id, { premiere = false, busy = false, version = null, hostId } = {}) {
  const msg = {
    id: String(id),
    type: 'pong',
    premiere: Boolean(premiere),
    busy: Boolean(busy),
    version: version === null || version === undefined ? null : String(version),
  };
  if (hostId !== undefined && hostId !== null) msg.hostId = String(hostId);
  return msg;
}

export const HOST_ENGINES = ['extendscript', 'jsfl'];

function checkHostId(value, where) {
  if (value === undefined) return null; // absent is fine (legacy default)
  if (typeof value !== 'string' || value.length === 0) {
    return `${where}.hostId must be a non-empty string when present`;
  }
  return null;
}

// Validate an inbound parsed message. Returns { valid: true } or
// { valid: false, error: string }. Never throws.
export function validateMessage(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { valid: false, error: 'message must be a JSON object' };
  }
  if (typeof msg.id !== 'string' || msg.id.length === 0) {
    return { valid: false, error: 'message.id must be a non-empty string' };
  }
  switch (msg.type) {
    case 'exec':
      if (typeof msg.jsx !== 'string' || msg.jsx.length === 0) {
        return { valid: false, error: 'exec.jsx must be a non-empty string' };
      }
      if (msg.timeoutMs !== undefined && (!Number.isInteger(msg.timeoutMs) || msg.timeoutMs <= 0)) {
        return { valid: false, error: 'exec.timeoutMs must be a positive integer when present' };
      }
      {
        const hostErr = checkHostId(msg.hostId, 'exec');
        if (hostErr) return { valid: false, error: hostErr };
        if (
          msg.engine !== undefined &&
          !HOST_ENGINES.includes(msg.engine)
        ) {
          return { valid: false, error: `exec.engine must be one of ${HOST_ENGINES.join('|')} when present` };
        }
      }
      return { valid: true };
    case 'execResult':
      if (msg.status !== 'ok' && msg.status !== 'error') {
        return { valid: false, error: 'execResult.status must be "ok" or "error"' };
      }
      if (msg.status === 'ok' && typeof msg.result !== 'string') {
        return { valid: false, error: 'execResult.result must be a string when status is "ok"' };
      }
      if (msg.status === 'error' && typeof msg.error !== 'string') {
        return { valid: false, error: 'execResult.error must be a string when status is "error"' };
      }
      return { valid: true };
    case 'ping': {
      const hostErr = checkHostId(msg.hostId, 'ping');
      if (hostErr) return { valid: false, error: hostErr };
      return { valid: true };
    }
    case 'launcher-hello':
      // The launcher main process registers itself so the relay can route
      // panel chat requests (from CEP panels, which hold no backend token)
      // to it. No extra fields.
      return { valid: true };
    case 'panel-chat':
      // CEP panel -> relay -> launcher. The launcher calls /api/chat with the
      // user's token and answers with panel-chat-reply.
      if (typeof msg.message !== 'string' || msg.message.length === 0) {
        return { valid: false, error: 'panel-chat.message must be a non-empty string' };
      }
      if (msg.history !== undefined && !Array.isArray(msg.history)) {
        return { valid: false, error: 'panel-chat.history must be an array when present' };
      }
      return { valid: true };
    case 'panel-chat-reply':
      // Launcher -> relay -> originating panel.
      if (msg.reply !== undefined && typeof msg.reply !== 'string') {
        return { valid: false, error: 'panel-chat-reply.reply must be a string when present' };
      }
      if (msg.error !== undefined && typeof msg.error !== 'string') {
        return { valid: false, error: 'panel-chat-reply.error must be a string when present' };
      }
      return { valid: true };
    case 'pong':
      // Panel identity is host-aware: a pong that carries hostId (e.g. the
      // Animate panel) need not repeat the legacy `premiere` boolean. The
      // boolean stays required when present so legacy callers are unchanged,
      // and `busy` stays mandatory for both generations of panel.
      if (msg.premiere !== undefined && typeof msg.premiere !== 'boolean') {
        return { valid: false, error: 'pong.premiere must be a boolean when present' };
      }
      if (typeof msg.busy !== 'boolean') {
        return { valid: false, error: 'pong.busy must be a boolean' };
      }
      if (msg.version !== null && msg.version !== undefined && typeof msg.version !== 'string') {
        return { valid: false, error: 'pong.version must be a string or null' };
      }
      {
        const hostErr = checkHostId(msg.hostId, 'pong');
        if (hostErr) return { valid: false, error: hostErr };
      }
      return { valid: true };
    default:
      return { valid: false, error: `unknown message type: ${String(msg.type)}` };
  }
}

// Parse raw text into a validated message. Never throws.
// Returns { ok: true, message } or { ok: false, error }.
export function parseMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${e.message}` };
  }
  const v = validateMessage(msg);
  return v.valid ? { ok: true, message: msg } : { ok: false, error: v.error };
}
