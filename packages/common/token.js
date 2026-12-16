// Drop AI — shared API-token primitives.
// Copyright by Dork Industry.
//
// ONE implementation of the file-token logic, shared by the Electron
// launcher (packages/launcher/lib/token-store.js) and the Streamable HTTP
// MCP transport (packages/mcp-server/http-server.js) so both always agree
// on where the token lives and what a valid token looks like.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getTokenFilePath } from './paths.js';

export const TOKEN_BYTES = 32; // 64 hex chars
export const TOKEN_RE = /^[0-9a-f]{64}$/;

/** True when value is a well-formed token (64 lowercase hex chars). */
export function isValidToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

/** Mask a token for display: first 4 chars + "…" + last 2. Never throws. */
export function maskToken(token) {
  const t = String(token ?? '');
  if (!TOKEN_RE.test(t)) return '••••••••';
  return `${t.slice(0, 4)}…${t.slice(-2)}`;
}

/**
 * Read a token from a JSON token file ({ token }).
 * @returns {string|null} The token when the file exists and is valid, else null.
 */
export function readTokenFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const token = parsed && parsed.token;
    return isValidToken(token) ? token : null;
  } catch {
    // Missing, unreadable, or corrupt — callers mint a fresh one.
    return null;
  }
}

/**
 * Persist a token to a JSON token file ({ token }), creating parent
 * directories with mode 0o700 and the file with mode 0o600.
 * @throws {Error} When the token is not a valid 64-hex token.
 */
export function writeTokenFile(filePath, token) {
  if (!isValidToken(token)) {
    throw new Error('refusing to write an invalid token');
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort: some filesystems don't support chmod.
  }
  fs.writeFileSync(filePath, JSON.stringify({ token }), { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on filesystems without chmod.
  }
  return token;
}

/**
 * Read the token file, minting and persisting a fresh 32-byte hex token
 * when it is missing, unreadable, or invalid.
 * @param {string} [filePath] Defaults to getTokenFilePath().
 */
export function readOrCreateTokenFile(filePath = getTokenFilePath()) {
  const existing = readTokenFile(filePath);
  if (existing) return existing;
  return writeTokenFile(filePath, crypto.randomBytes(TOKEN_BYTES).toString('hex'));
}
