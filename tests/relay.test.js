// Drop AI — relay integration tests (real relay process + fake CEP panel).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13040;
let relayProc;

function waitForPort(port, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.on('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`port ${port} never opened`));
        else setTimeout(tryOnce, 100);
      });
    };
    tryOnce();
  });
}

// Fake CEP panel: answers relay pings with pong, execs with canned results.
function startFakePanel({ silentExec = false } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') {
      ws.send(JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: false, version: '25.1' }));
    } else if (m.type === 'exec' && !silentExec) {
      ws.send(
        JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: `echo:${m.jsx}` })
      );
    }
  });
  return ws;
}

const onceOpen = (ws) => new Promise((res, rej) => {
  ws.on('open', res);
  ws.on('error', rej);
});

beforeAll(async () => {
  relayProc = spawn('node', ['packages/relay/index.js'], {
    env: { ...process.env, DORK_PREMIERE_RELAY_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForPort(PORT);
}, 30000);

afterAll(() => {
  relayProc?.kill('SIGTERM');
});

describe('relay routing', () => {
  it('errors exec when no panel is connected', async () => {
    const client = createRelayClient({ port: PORT });
    await client.connect();
    await expect(client.exec('app.version')).rejects.toThrow(/premiere-not-connected/);
    await client.close();
  });

  it('forwards exec to the panel and routes the result back', async () => {
    const panel = startFakePanel();
    await onceOpen(panel);
    await new Promise((r) => setTimeout(r, 700)); // heartbeat registration
    const client = createRelayClient({ port: PORT });
    await client.connect();
    const res = await client.exec('app.version');
    expect(res).toBe('echo:app.version');
    await client.close();
    panel.close();
  });

  it('answers ping from tracked panel state', async () => {
    const panel = startFakePanel();
    await onceOpen(panel);
    await new Promise((r) => setTimeout(r, 700));
    const client = createRelayClient({ port: PORT });
    await client.connect();
    const pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.version).toBe('25.1');
    await client.close();
    panel.close();
  });

  it('times out exec when the panel goes silent (per-message timeout)', async () => {
    const panel = startFakePanel({ silentExec: true });
    await onceOpen(panel);
    await new Promise((r) => setTimeout(r, 700));
    const client = createRelayClient({ port: PORT });
    await client.connect();
    await expect(client.exec('app.version', { timeoutMs: 400 })).rejects.toThrow(/timed out/);
    await client.close();
    panel.close();
  });

  it('survives garbage input and stays responsive', async () => {
    const raw = new WebSocket(`ws://127.0.0.1:${PORT}`);
    await onceOpen(raw);
    raw.send('this is not json {{{');
    raw.send(JSON.stringify({ type: 'bogus' }));
    await new Promise((r) => setTimeout(r, 300));
    const client = createRelayClient({ port: PORT });
    await client.connect();
    const pong = await client.ping();
    expect(pong.premiere).toBe(false); // no panel in this test
    await client.close();
    raw.close();
  });
});
