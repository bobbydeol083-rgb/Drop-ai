#!/usr/bin/env node
// Drop AI — MCP server over bearer-gated Streamable HTTP.
// Copyright by Dork Industry.
//
// Lets remote web LLMs drive Premiere Pro through the same relay as the
// stdio server (packages/mcp-server/index.js). Binds 127.0.0.1 by default;
// reach it from outside this machine ONLY through an encrypted tunnel
// (see docs/REMOTE_HTTP.md).
//
//   DORK_DROP_AI_HTTP_TOKEN   Bearer token override (else the shared token file).
//   DORK_DROP_AI_TOKEN_FILE   Token-file location override (else <dataDir>/drop-ai-token.json).
//   DORK_DROP_AI_HTTP_PORT    Listen port (default 3100).
//   DORK_DROP_AI_HTTP_HOST    Listen address (default 127.0.0.1; a non-loopback
//                             address prints a LOUD warning and requires a tunnel).

import http from 'node:http';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createRelayClient } from './relay-client.js';
import { registerTools } from '../../plugins/premiere/mcp/tools.js';
import { registerKnowledgeTools } from './knowledge-tools.js';
import { registerAssetTools } from './asset-tools.js';
import { registerAssetPlaceTools } from '../../plugins/premiere/mcp/asset-place.js';
import { registerCuaTools } from './cua-tools.js';
import { getTokenFilePath } from '@drop-ai/common/paths';
import { isValidToken, readOrCreateTokenFile } from '@drop-ai/common/token';

const SERVER_NAME = 'drop-ai-premiere';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PORT = 3100;
const DEFAULT_HOST = '127.0.0.1';

function log(...args) {
  // Diagnostics go to stderr; stdout is left alone.
  console.error(`[${SERVER_NAME}-http]`, ...args);
}

function fail(message) {
  log(`FATAL: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Token resolution order: DORK_DROP_AI_HTTP_TOKEN env → shared token file. */
function resolveToken() {
  const envToken = process.env.DORK_DROP_AI_HTTP_TOKEN;
  if (typeof envToken === 'string' && envToken.trim().length > 0) {
    const token = envToken.trim();
    if (!isValidToken(token)) {
      fail('DORK_DROP_AI_HTTP_TOKEN is set but is not a valid 64-hex token.');
    }
    return token;
  }
  return readOrCreateTokenFile(getTokenFilePath());
}

function resolvePort() {
  const raw = process.env.DORK_DROP_AI_HTTP_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    fail(`DORK_DROP_AI_HTTP_PORT is not a valid port: ${JSON.stringify(raw)}`);
  }
  return n;
}

function isLoopback(host) {
  return host === '127.0.0.1' || host === '::1' || host.toLowerCase() === 'localhost';
}

const TOKEN = resolveToken();
const PORT = resolvePort();
const HOST = (process.env.DORK_DROP_AI_HTTP_HOST ?? '').trim() || DEFAULT_HOST;

// ---------------------------------------------------------------------------
// Bearer auth — checked FIRST on every request. The token value is never
// logged; only "auth ok" / "auth failed".
// ---------------------------------------------------------------------------

function checkAuth(req) {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return false;
  const match = /^[Bb]earer (.+)$/.exec(header);
  if (!match) return false;
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(TOKEN, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function unauthorized(res) {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

// ---------------------------------------------------------------------------
// MCP wiring — stateless Streamable HTTP: a fresh transport + McpServer per
// request, all four tool groups registered, relay client shared.
// ---------------------------------------------------------------------------

const relayClient = createRelayClient();
let registerExportTools = null;

try {
  // Worker A's contract: plugins/premiere/mcp/export-tools.js exports
  // registerExportTools(server, relayClient). Loaded dynamically so a missing
  // Phase-3 export module degrades loudly instead of killing the transport.
  const mod = await import('../../plugins/premiere/mcp/export-tools.js');
  if (typeof mod.registerExportTools === 'function') {
    registerExportTools = mod.registerExportTools;
  } else {
    log('WARNING: export-tools.js does not export registerExportTools; export tools unavailable.');
  }
} catch (err) {
  log(`WARNING: export tools unavailable (${err?.code ?? err?.message ?? err}); continuing without them.`);
}

function createMcpServer() {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, relayClient);
  registerKnowledgeTools(server, relayClient);
  registerAssetTools(server, relayClient);
  registerAssetPlaceTools(server, relayClient);
  if (registerExportTools) registerExportTools(server, relayClient);
  // Shared process-wide CUA context: per-request servers share one bridge
  // + runner, so stop/list see tasks started by earlier requests and
  // single-flight holds across requests.
  registerCuaTools(server, relayClient);
  return server;
}

async function handleMcpRequest(req, res) {
  if (!checkAuth(req)) {
    log('auth failed');
    unauthorized(res);
    return;
  }
  log('auth ok');
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless: one transport per request
    enableJsonResponse: true, // plain JSON responses instead of SSE
  });
  res.on('close', () => {
    transport.close().catch(() => {
      // Already torn down; nothing to do.
    });
  });
  const server = createMcpServer();
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    log('request error:', err?.message ?? err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal server error' }));
    }
  }
}

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  if (url.pathname !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }
  void handleMcpRequest(req, res);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

relayClient.on('state', (state) => {
  log(`relay state: ${state}`);
});
// Start the relay connection loop without blocking HTTP boot: the client
// auto-reconnects, so the server stays usable even if Premiere/the relay
// start later.
relayClient.connect().catch(() => {
  // connect() never rejects by design; kept for safety.
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, shutting down`);
  await new Promise((resolve) => httpServer.close(resolve));
  try {
    await relayClient.close();
  } catch (err) {
    log('relay close error:', err?.message ?? err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

httpServer.listen(PORT, HOST, () => {
  log(`MCP server listening on http://${HOST}:${PORT}/mcp (bearer auth required)`);
  if (!isLoopback(HOST)) {
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.error(`!!! WARNING: Drop AI HTTP server bound to non-loopback ${HOST}:${PORT} !!!`);
    console.error('!!! The bearer token grants FULL CONTROL of Premiere Pro   !!!');
    console.error('!!! to anyone who can reach this port.                    !!!');
    console.error('!!! Expose to the network ONLY behind an encrypted tunnel  !!!');
    console.error('!!! (see docs/REMOTE_HTTP.md). Never expose this port      !!!');
    console.error('!!! directly to the internet.                               !!!');
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  }
});
