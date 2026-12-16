// Drop AI — flap REGRESSION test (real relay, real liveness state machine).
//
// Scenario (boss, Oct 11 / still reported on 3.0.0): the launcher's Premiere
// status oscillates connected/disconnected. The Oct-11 fix was the CEP panel
// sending a PROACTIVE 5s heartbeat pong (plugins/premiere/cep/js/main.js), so
// the relay never marks it stale even if its ping doesn't reach the panel.
// This test pins the behavior the fix depends on, end to end, against the
// host-aware relay:
//
//   1. A heartbeating panel (proactive pongs + ping replies, exactly like the
//      real Premiere panel) stays `ready`/connected across many relay
//      heartbeat ticks — no flap.
//   2. A silent panel (pongs once, then goes quiet — a wedged Premiere)
//      transitions ready -> stale -> dead: stale reports connected=false but
//      the socket is kept; dead reaps it. Execs to a stale/dead panel fail
//      fast with the legacy `premiere-not-connected` literal instead of
//      hanging.
//   3. Rapid reconnects (the real panel's backoff reconnect after a reap)
//      re-register immediately: the panel is usable right after each
//      reconnect, never stuck in a phantom state.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13053;
// Short heartbeat so the full stale->dead lifecycle fits in the test
// (production: 5000ms interval / 15000ms timeout / 3x grace).
const HB_INTERVAL_MS = 200;
const HB_TIMEOUT_MS = 600;
const GRACE_MS = 3 * HB_TIMEOUT_MS; // 1800ms — dead only beyond this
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

async function spawnRelay(port, extraEnv = {}) {
  const child = spawn('node', ['packages/relay/index.js'], {
    env: {
      ...process.env,
      DORK_PREMIERE_RELAY_PORT: String(port),
      DORK_PREMIERE_HEARTBEAT_INTERVAL_MS: String(HB_INTERVAL_MS),
      DORK_PREMIERE_HEARTBEAT_TIMEOUT_MS: String(HB_TIMEOUT_MS),
      ...extraEnv,
    },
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

const onceOpen = (ws) =>
  new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });

// Fake panel that behaves exactly like the real Premiere CEP panel:
// answers relay pings AND sends proactive heartbeat pongs every `beatMs`
// (production: 5000ms), with the exact proactive-pong shape the real panel
// sends (`premiere: true`, no hostId).
function startHeartbeatingPanel({ beatMs = 100, version = '25.1' } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const pong = (id) => ({ id, type: 'pong', premiere: true, busy: false, version });
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') ws.send(JSON.stringify(pong(m.id)));
    else if (m.type === 'exec')
      ws.send(JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: `echo:${m.jsx}` }));
  });
  const beat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ ...pong(`hb-${Date.now()}`) }));
  }, beatMs);
  const close = () => {
    clearInterval(beat);
    ws.close();
  };
  return { ws, close };
}

// Fake panel that pongs exactly ONCE then goes silent (wedged Premiere:
// socket stays OPEN, heartbeats stop).
function startSilentPanel({ version = '25.1' } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  let ponged = false;
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping' && !ponged) {
      ponged = true;
      ws.send(JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: false, version }));
    }
    // execs: deliberately ignored — the panel is wedged
  });
  return ws;
}

beforeAll(async () => {
  relayProc = await spawnRelay(PORT);
}, 30000);

afterAll(() => {
  relayProc?.kill('SIGTERM');
});

// A failing assertion must never leak a live panel into the next test's
// shared relay: force-close every panel socket after each test.
const openSockets = new Set();
function trackPanel(p) {
  if (p?.ws) openSockets.add(p.ws);
  else if (p) openSockets.add(p);
  return p;
}
afterEach(async () => {
  for (const ws of [...openSockets]) {
    try {
      ws.terminate();
    } catch {
      // already gone
    }
  }
  openSockets.clear();
  await sleep(400);
});

describe('flap regression: heartbeating panel stays alive', () => {
  it('a panel sending proactive heartbeats never flaps to stale/dead', async () => {
    const panel = trackPanel(startHeartbeatingPanel({ beatMs: 100 }));
    await onceOpen(panel.ws);
    await sleep(300); // registration

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Watch the launcher-visible status across many heartbeat ticks
    // (~10 ticks at 200ms): it must stay ready/connected the whole time.
    for (let i = 0; i < 10; i++) {
      const status = await client.ping();
      expect(status.premiere).toBe(true);
      expect(status.state).toBe('ready');
      await sleep(220);
    }
    // And execs keep working.
    await expect(client.exec('app.version')).resolves.toBe('echo:app.version');

    await client.close();
    panel.close();
  });
});

describe('flap regression: silent panel goes stale then dead', () => {
  it('stale reports connected=false, keeps the socket, fails execs fast; dead reaps it', async () => {
    const ws = trackPanel(startSilentPanel());
    await onceOpen(ws);
    await sleep(300); // one pong registers the panel (ready)

    const client = createRelayClient({ port: PORT });
    await client.connect();
    let status = await client.ping();
    expect(status.premiere).toBe(true);
    expect(status.state).toBe('ready');

    // The panel goes quiet: after the heartbeat timeout it is stale.
    await sleep(HB_TIMEOUT_MS + 300);
    status = await client.ping();
    expect(status.premiere).toBe(false);
    expect(status.state).toBe('stale');

    // A stale panel receives NO new execs: the exec fails fast with the
    // legacy literal instead of hanging until timeout.
    await expect(client.exec('app.version', { timeoutMs: 5000 })).rejects.toThrow(
      /premiere-not-connected/
    );

    // Past the grace window the panel is dead and reaped: the socket is
    // terminated by the relay.
    const closed = new Promise((res) => ws.on('close', res));
    await sleep(GRACE_MS + 600);
    status = await client.ping();
    expect(status.premiere).toBe(false);
    expect(status.state).toBe('dead');
    await Promise.race([closed, sleep(2000)]); // relay terminated the socket
    expect(ws.readyState).not.toBe(WebSocket.OPEN);

    await client.close();
  });
});

describe('flap regression: rapid reconnects re-register cleanly', () => {
  it('close -> reconnect -> pong cycles are immediately usable, never phantom', async () => {
    const client = createRelayClient({ port: PORT });
    await client.connect();

    for (let round = 0; round < 3; round++) {
      const panel = trackPanel(startHeartbeatingPanel({ beatMs: 100 }));
      await onceOpen(panel.ws);
      await sleep(300);
      const status = await client.ping();
      expect(status.premiere).toBe(true);
      expect(status.state).toBe('ready');
      await expect(client.exec('app.version')).resolves.toBe('echo:app.version');

      // Drop the connection (what the relay does when it reaps a dead panel,
      // or what happens when Premiere restarts): the launcher sees dead…
      const closed = new Promise((res) => panel.ws.on('close', res));
      panel.close();
      await closed;
      await sleep(300);
      const gone = await client.ping();
      expect(gone.premiere).toBe(false);
      expect(gone.state).toBe('dead');

      // …and the panel's backoff reconnect (fresh socket + heartbeat)
      // registers it as ready again immediately — no flap, no phantom entry.
      const panel2 = trackPanel(startHeartbeatingPanel({ beatMs: 100 }));
      await onceOpen(panel2.ws);
      await sleep(300);
      const back = await client.ping();
      expect(back.premiere).toBe(true);
      expect(back.state).toBe('ready');
      await expect(client.exec('app.version')).resolves.toBe('echo:app.version');
      panel2.close();
      await sleep(300);
    }

    await client.close();
  });
});
