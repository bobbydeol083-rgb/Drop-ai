// Drop AI — regression: Animate-panel pong without the legacy `premiere`
// boolean must register the panel (host-aware identity).
//
// The real Animate CEP panel (plugins/animate/cep/js/main.js) sends pongs shaped
// exactly like:
//   { id, type: 'pong', hostId: 'animate', animate: true, busy, version }
// — it never sends the legacy `premiere: true` boolean. The pre-plugin wire
// validator required `pong.premiere` to be a boolean, so the relay rejected
// every Animate pong with "invalid message" and the panel could never
// register: every `animate_*` tool failed with `animate-not-connected` and
// the launcher's Animate plugin status stayed "waiting for the CEP panel…"
// forever. The existing host-routing tests used a fake panel that (wrongly)
// also sent `premiere: true`, so they never caught it.
//
// These tests drive a REAL relay with fake panels whose pong bytes match the
// real panels byte-for-shape, and assert registration, per-host exec
// routing, and NO cross-talk between hosts.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13051;
let relayProc;

// Every socket opened by a test is tracked here and force-closed after each
// test, so a failing assertion can never leak a live panel into the next
// test's shared relay.
const openSockets = new Set();
function track(ws) {
  openSockets.add(ws);
  ws.on('close', () => openSockets.delete(ws));
  return ws;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function spawnRelay(port, extraEnv = {}) {
  const child = spawn('node', ['packages/relay/index.js'], {
    env: { ...process.env, DORK_PREMIERE_RELAY_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errOut = '';
  child.stderr.on('data', (d) => {
    errOut += d.toString();
  });
  const died = new Promise((_, reject) => {
    child.on('exit', (code) =>
      reject(new Error(`relay on port ${port} exited (code ${code}): ${errOut.trim().slice(-400)}`))
    );
  });
  await Promise.race([waitForPort(port), died]);
  return child;
}

// Fake panel whose pong bytes match a REAL panel exactly:
//  - 'premiere': the real Premiere panel sends { premiere: true, busy, version } (no hostId)
//  - 'animate':  the real Animate panel sends { hostId: 'animate', animate: true, busy, version }
//    (NO `premiere` field at all)
function startExactPanel({ kind = 'premiere', version = '25.1' } = {}) {
  const hostId = kind;
  const ws = track(new WebSocket(`ws://127.0.0.1:${PORT}`));
  const pong = (id) =>
    kind === 'animate'
      ? { id, type: 'pong', hostId, animate: true, busy: false, version }
      : { id, type: 'pong', premiere: true, busy: false, version };
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') {
      ws.send(JSON.stringify(pong(m.id)));
    } else if (m.type === 'exec') {
      // Defense in depth, exactly like the real panels: ignore execs not
      // addressed to this host.
      if ((m.hostId || 'premiere') !== hostId) return;
      ws.send(
        JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: `echo-${hostId}:${m.jsx}` })
      );
    }
  });
  return ws;
}

const onceOpen = (ws) =>
  new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });

beforeAll(async () => {
  relayProc = await spawnRelay(PORT);
}, 30000);

afterAll(() => {
  relayProc?.kill('SIGTERM');
});

afterEach(async () => {
  for (const ws of [...openSockets]) {
    try {
      ws.terminate();
    } catch {
      // already gone
    }
  }
  openSockets.clear();
  await sleep(400); // let the relay process the closes before the next test
});

describe('animate panel registration (host-aware pong identity)', () => {
  it('registers a panel whose pong carries hostId but no premiere boolean', async () => {
    const animate = startExactPanel({ kind: 'animate', version: '26.0' });
    await onceOpen(animate);
    await sleep(800); // registration via relay heartbeat ping + pong reply

    const client = createRelayClient({ port: PORT });
    await client.connect();
    const status = await client.ping('animate');
    // The top-level `premiere` field answers the REQUESTED host (the name is
    // legacy); the per-host map is authoritative.
    expect(status.premiere).toBe(true);
    expect(status.state).toBe('ready');
    expect(status.hosts.animate.connected).toBe(true);
    expect(status.hosts.animate.state).toBe('ready');
    expect(status.hosts.animate.version).toBe('26.0');
    // …and no phantom premiere entry appears in the hosts map (only tracked
    // hosts plus the requested one are listed).
    expect(status.hosts.premiere).toBeUndefined();

    // Execs route to the animate panel.
    await expect(client.exec('fl.getDocumentDOM()', { hostId: 'animate' })).resolves.toBe(
      'echo-animate:fl.getDocumentDOM()'
    );

    await client.close();
  });

  it('legacy premiere panel (premiere:true, no hostId) still registers as premiere', async () => {
    const premiere = startExactPanel({ kind: 'premiere', version: '25.1' });
    await onceOpen(premiere);
    await sleep(800);

    const client = createRelayClient({ port: PORT });
    await client.connect();
    const status = await client.ping(); // legacy default host
    expect(status.premiere).toBe(true);
    expect(status.hosts.premiere.connected).toBe(true);
    expect(status.hosts.premiere.state).toBe('ready');

    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');

    await client.close();
  });

  it('no cross-talk: a premiere exec never reaches the animate panel and vice versa', async () => {
    const premiere = startExactPanel({ kind: 'premiere', version: '25.1' });
    const animate = startExactPanel({ kind: 'animate', version: '26.0' });
    await Promise.all([onceOpen(premiere), onceOpen(animate)]);
    await sleep(800);

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Each exec lands on the panel for its own host (the echo is host-stamped
    // by the answering panel itself — a misrouted exec would echo the wrong
    // host and fail the assertion).
    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');
    await expect(client.exec('fl.version', { hostId: 'animate' })).resolves.toBe(
      'echo-animate:fl.version'
    );

    // With the animate panel disconnected, animate execs fail instead of
    // falling through to the premiere panel.
    animate.terminate();
    await sleep(800); // relay notices the closed socket
    await expect(client.exec('fl.version', { hostId: 'animate' })).rejects.toThrow(
      /animate-not-connected/
    );
    // ...while premiere execs keep working on the premiere panel.
    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');

    await client.close();
  });
});
