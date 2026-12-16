// Drop AI — relay panel-state machine tests (real relay + controllable fake panel).
//
// Exercises the ready | busy | stale | dead transitions end to end:
// the fake panel controls its pong `busy` flag and can stop/start ponging,
// while the relay runs with short heartbeat timeouts via env overrides.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13041;
const HB_TIMEOUT_MS = 500; // DORK_PREMIERE_HEARTBEAT_TIMEOUT_MS below
const GRACE_MS = 3 * HB_TIMEOUT_MS; // 1500 — dead only beyond this
let relayProc;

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

// Fake CEP panel with a controllable busy flag; ponging can be paused to
// simulate a wedged Premiere while the socket stays OPEN.
function startControllablePanel() {
  const panel = { ws: null, busy: false, ponging: true };
  panel.ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  panel.ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping' && panel.ponging) {
      panel.ws.send(
        JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: panel.busy, version: '25.1' })
      );
    } else if (m.type === 'exec') {
      panel.ws.send(
        JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: `echo:${m.jsx}` })
      );
    }
  });
  return panel;
}

const onceOpen = (ws) =>
  new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });

// Spawn the relay, failing fast with the child's own error output if it
// exits (e.g. EADDRINUSE from a stale relay on the same port) instead of
// letting waitForPort succeed against the stale listener and producing
// confusing assertion failures later.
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

beforeAll(async () => {
  relayProc = await spawnRelay(PORT, {
    DORK_PREMIERE_HEARTBEAT_INTERVAL_MS: '100',
    DORK_PREMIERE_HEARTBEAT_TIMEOUT_MS: String(HB_TIMEOUT_MS),
  });
}, 30000);

afterAll(() => {
  relayProc?.kill('SIGTERM');
});

describe('relay panel states', () => {
  it('transitions ready -> busy -> stale -> ready -> dead', async () => {
    const panel = startControllablePanel();
    await onceOpen(panel.ws);
    await sleep(400); // let the relay register the panel via heartbeats

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // ready: fresh heartbeat, busy=false
    let pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.state).toBe('ready');

    // busy: panel reports busy=true; still fresh and still routable
    panel.busy = true;
    await sleep(300);
    pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.busy).toBe(true);
    expect(pong.state).toBe('busy');
    await expect(client.exec('app.version')).resolves.toBe('echo:app.version');

    // stale: panel goes silent (>HB_TIMEOUT_MS) but the socket stays open.
    // The relay reports stale, answers premiere:false, and execs fail fast.
    panel.ponging = false;
    await sleep(HB_TIMEOUT_MS + 300);
    pong = await client.ping();
    expect(pong.premiere).toBe(false);
    expect(pong.state).toBe('stale');
    await expect(client.exec('app.version')).rejects.toThrow(/premiere-not-connected/);

    // recovery: the panel resumes ponging -> back to ready automatically
    panel.ponging = true;
    panel.busy = false;
    await sleep(400);
    pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.state).toBe('ready');

    // dead: silent beyond the 3x grace window -> reaped, socket terminated
    panel.ponging = false;
    await sleep(GRACE_MS + 400);
    pong = await client.ping();
    expect(pong.premiere).toBe(false);
    expect(pong.state).toBe('dead');

    await client.close();
    panel.ws.close();
  }, 30000);

  it('never reaps a busy panel before its 3x grace expires', async () => {
    const panel = startControllablePanel();
    panel.busy = true; // mid-export when the heartbeat wedges
    await onceOpen(panel.ws);
    await sleep(400);

    const client = createRelayClient({ port: PORT });
    await client.connect();
    let pong = await client.ping();
    expect(pong.state).toBe('busy');

    // Wedge the heartbeat. At 2x the timeout the panel must still be kept
    // (stale, not dead) so the export can finish.
    panel.ponging = false;
    await sleep(2 * HB_TIMEOUT_MS);
    pong = await client.ping();
    expect(pong.state).toBe('stale');
    expect(pong.premiere).toBe(false);
    expect(panel.ws.readyState).toBe(WebSocket.OPEN); // not terminated

    // Past the 3x grace window it is finally reaped.
    await sleep(GRACE_MS);
    pong = await client.ping();
    expect(pong.state).toBe('dead');

    await client.close();
    panel.ws.close();
  }, 30000);
});
