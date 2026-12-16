// Drop AI — integration tests for the bearer-gated Streamable HTTP transport.
// Boots the REAL packages/mcp-server/http-server.js on an ephemeral port
// with a known token and exercises auth, method handling, and log hygiene.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const HTTP_ENTRY = path.join(REPO_ROOT, 'packages', 'mcp-server', 'http-server.js');

// A fixed, valid 64-hex token for the whole suite.
const TOKEN = '0123456789abcdef'.repeat(4);
const BAD_TOKEN = 'fedcba9876543210'.repeat(4);

let port;
let child;
let stderrText = '';
let dataDir;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function waitForTcp(host, p, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = new net.Socket();
      socket.setTimeout(500);
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      const fail = () => {
        socket.destroy();
        if (Date.now() >= deadline) reject(new Error(`port ${p} never opened`));
        else setTimeout(attempt, 150);
      };
      socket.once('timeout', fail);
      socket.once('error', fail);
      socket.connect(p, host);
    };
    attempt();
  });
}

function request({ method = 'POST', path = '/mcp', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Accept: 'application/json, text/event-stream',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const authHeaders = (token) => ({ Authorization: `Bearer ${token}` });
const initializeBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'drop-ai-http-test', version: '1.0' },
  },
};

beforeAll(async () => {
  port = await freePort();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-http-test-'));
  child = spawn(process.execPath, [HTTP_ENTRY], {
    env: {
      ...process.env,
      DORK_DROP_AI_HTTP_TOKEN: TOKEN,
      DORK_DROP_AI_HTTP_PORT: String(port),
      DORK_DROP_AI_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });
  child.on('error', (err) => {
    throw err;
  });
  await waitForTcp('127.0.0.1', port);
}, 30000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('HTTP bearer auth', () => {
  it('200s a valid MCP initialize with the correct bearer token', async () => {
    const res = await request({ headers: authHeaders(TOKEN), body: initializeBody });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.text);
    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.id).toBe(1);
    expect(parsed.result).toBeTruthy();
    expect(parsed.result.serverInfo.name).toBe('drop-ai-premiere');
  });

  it('401s an invalid bearer token', async () => {
    const res = await request({ headers: authHeaders(BAD_TOKEN), body: initializeBody });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text)).toEqual({ error: 'unauthorized' });
  });

  it('401s a missing Authorization header', async () => {
    const res = await request({ body: initializeBody });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text)).toEqual({ error: 'unauthorized' });
  });

  it('401s a malformed Authorization header', async () => {
    const res = await request({ headers: { Authorization: 'Token abc123' }, body: initializeBody });
    expect(res.status).toBe(401);
  });

  it('rejects a truncated token that only matches a prefix', async () => {
    const res = await request({ headers: authHeaders(TOKEN.slice(0, 32)), body: initializeBody });
    expect(res.status).toBe(401);
  });

  it('never leaks the token into stderr logs', async () => {
    // The auth middleware must log only "auth ok" / "auth failed" — no values.
    // Stderr arrives over a pipe, so wait for the expected lines first.
    const deadline = Date.now() + 8000;
    while (
      Date.now() < deadline &&
      (!stderrText.includes('auth ok') || !stderrText.includes('auth failed'))
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(stderrText).toContain('auth ok');
    expect(stderrText).toContain('auth failed');
    expect(stderrText).not.toContain(TOKEN);
    expect(stderrText).not.toContain(BAD_TOKEN);
  });
});

describe('HTTP method and path handling', () => {
  it('405s an unsupported method on /mcp', async () => {
    const res = await request({ method: 'PUT', headers: authHeaders(TOKEN) });
    expect(res.status).toBe(405);
  });

  it('404s an unknown path', async () => {
    const res = await request({ method: 'GET', path: '/nope', headers: authHeaders(TOKEN) });
    expect(res.status).toBe(404);
  });

  it('401s an unauthenticated GET on /mcp before touching the transport', async () => {
    const res = await request({ method: 'GET', path: '/mcp' });
    expect(res.status).toBe(401);
  });

  it('answers tools/list through the full MCP stack with a valid token', async () => {
    // initialize first (stateless server: each request stands alone)
    const init = await request({ headers: authHeaders(TOKEN), body: initializeBody });
    expect(init.status).toBe(200);
    const res = await request({
      headers: authHeaders(TOKEN),
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.text);
    const names = (parsed.result?.tools ?? []).map((t) => t.name);
    // Phase 1+2 tools must all be present over HTTP.
    for (const expected of ['execute_extendscript', 'knowledge_search', 'asset_place', 'asset_search']) {
      expect(names).toContain(expected);
    }
  });
});
