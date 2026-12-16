// Drop AI — relay hostStatus / clientId-dedup tests (real relay).
//
// Regression coverage for the 3.0.0 connect/disconnect flap root-caused from
// the boss's launcher log (Oct 13): when the CEP panel's socket hiccups and
// reconnects, the server briefly holds the old half-open socket entry next
// to the new live one. hostStatus() used to read the FIRST-INSERTED entry
// (firstPanel), so a stale entry shadowed the live panel and the status card
// reported "Not responding" until the reaper cleaned up ~45s later — even
// though execs (routed via firstAlivePanel) kept working.
//
//   1. Stale duplicate entry must never shadow a fresh one in hostStatus:
//      ping reports ready/connected while an older same-host entry is stale.
//   2. The reaper removes the stale entry without touching the fresh one.
//   3. A reconnect with the same clientId replaces the older half-open
//      entry (the duplicate socket is terminated).
//   4. Busy entries are NEVER replaced mid-exec: a same-clientId reconnect
//      leaves the busy entry alone to age out naturally.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';

const PORT = 13055;
// Short heartbeat so the stale -> dead lifecycle fits in the test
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
  new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

const pongPayload = (overrides = {}) => ({
  id: 'hb-' + Date.now(),
  type: 'pong',
  premiere: true,
  busy: false,
  version: 'test-panel',
  ...overrides,
});

// A fake panel: pongs immediately and answers every relay ping, so it stays
// fresh until closed (mirrors the real CEP panel's proactive heartbeat).
// opts: { clientId, busy, version, silentAfter } — silentAfter stops all
// replies after the given ms (to simulate a wedged panel).
async function openPanel(opts = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await onceOpen(ws);
  const sendPong = () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify(
          pongPayload({
            busy: opts.busy ?? false,
            version: opts.version ?? 'test-panel',
            ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}),
          })
        )
      );
    }
  };
  sendPong();
  const hb = setInterval(sendPong, 100);
  const onMsg = (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg && msg.type === 'ping') sendPong();
    } catch {
      // ignore
    }
  };
  ws.on('message', onMsg);
  if (opts.silentAfter !== undefined) {
    setTimeout(() => {
      clearInterval(hb);
      ws.removeListener('message', onMsg);
    }, opts.silentAfter);
  }
  ws.on('close', () => clearInterval(hb));
  return { ws, close: () => ws.close() };
}

// One persistent ping client: sends { type: 'ping' } and resolves the
// matching pong reply.
function createPingClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const pending = new Map();
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg && msg.type === 'pong' && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch {
      // ignore
    }
  });
  let seq = 0;
  return {
    ws,
    open: () => onceOpen(ws),
    ping: (hostId) =>
      new Promise((resolve, reject) => {
        const id = `ping-${++seq}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('ping reply timed out'));
        }, 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        ws.send(JSON.stringify(hostId ? { id, type: 'ping', hostId } : { id, type: 'ping' }));
      }),
    close: () => ws.close(),
  };
}

beforeAll(async () => {
  relayProc = await spawnRelay(PORT);
});

afterAll(async () => {
  relayProc?.kill('SIGTERM');
  await sleep(200);
});

describe('hostStatus prefers the freshest panel entry', () => {
  it('reports ready/connected while an older same-host entry is stale', async () => {
    const pinger = createPingClient();
    await pinger.open();
    try {
      // Panel A: pongs once (inserted FIRST), then wedges like the real
      // panel's half-open socket after a hiccup.
      const panelA = await openPanel({ version: 'stale-a', silentAfter: 50 });
      // Panel B: the fresh reconnected panel (inserted later).
      const panelB = await openPanel({ version: 'fresh-b' });
      try {
        // Let A go stale (> HB_TIMEOUT_MS) but not dead (< grace window).
        await sleep(HB_TIMEOUT_MS + 400);
        const reply = await pinger.ping();
        expect(reply.premiere).toBe(true);
        expect(reply.hosts.premiere.state).toBe('ready');
        expect(reply.hosts.premiere.connected).toBe(true);
        expect(reply.hosts.premiere.version).toBe('fresh-b');
      } finally {
        panelA.close();
        panelB.close();
      }
    } finally {
      pinger.close();
    }
  });

  it('reaps the stale entry without touching the fresh one', async () => {
    const pinger = createPingClient();
    await pinger.open();
    try {
      const panelA = await openPanel({ version: 'stale-a', silentAfter: 50 });
      const panelB = await openPanel({ version: 'fresh-b' });
      try {
        // Wait past the full grace window so the reaper removes A's entry.
        await sleep(GRACE_MS + 700);
        const reply = await pinger.ping();
        expect(reply.premiere).toBe(true);
        expect(reply.hosts.premiere.state).toBe('ready');
        expect(reply.hosts.premiere.version).toBe('fresh-b');
        // B's socket is still open: the reaper only removed A.
        expect(panelB.ws.readyState).toBe(WebSocket.OPEN);
      } finally {
        panelA.close();
        panelB.close();
      }
    } finally {
      pinger.close();
    }
  });
});

describe('clientId reconnect dedup', () => {
  it('replaces the older half-open entry when the same clientId pongs from a new socket', async () => {
    const closedA = new Promise((resolve) => setTimeout(() => resolve(false), 2000));
    const panelA = await openPanel({ clientId: 'cid-dedup-1', version: 'a' });
    const closeFired = new Promise((resolve) => {
      panelA.ws.once('close', () => resolve(true));
    });
    try {
      // Same clientId, new socket — this is the panel reconnecting.
      const panelB = await openPanel({ clientId: 'cid-dedup-1', version: 'b' });
      try {
        const terminated = await Promise.race([closeFired, closedA]);
        expect(terminated).toBe(true);
        expect(panelB.ws.readyState).toBe(WebSocket.OPEN);
      } finally {
        panelB.close();
      }
    } finally {
      panelA.close();
    }
  });

  it('NEVER replaces a busy entry mid-exec', async () => {
    const panelA = await openPanel({ clientId: 'cid-busy-1', busy: true, version: 'a' });
    let aClosed = false;
    panelA.ws.once('close', () => {
      aClosed = true;
    });
    const pinger = createPingClient();
    await pinger.open();
    try {
      // Same clientId reconnects while A is mid-exec (busy). A must survive.
      const panelB = await openPanel({ clientId: 'cid-busy-1', busy: false, version: 'b' });
      try {
        await sleep(HB_TIMEOUT_MS + 800); // past stale threshold, within grace
        expect(aClosed).toBe(false);
        expect(panelA.ws.readyState).toBe(WebSocket.OPEN);
        // The live panel keeps the host connected through the whole episode.
        // (State is 'busy': panel A is genuinely mid-exec and still fresh,
        // so firstAlivePanel honestly reports it — busy is a connected state.)
        const reply = await pinger.ping();
        expect(reply.premiere).toBe(true);
        expect(reply.hosts.premiere.connected).toBe(true);
        expect(reply.hosts.premiere.state).toBe('busy');
      } finally {
        panelB.close();
      }
    } finally {
      panelA.close();
      pinger.close();
    }
  });

  it('legacy pongs without clientId keep the old behavior (no replacement, additive-only field)', async () => {
    // Two legacy panels (no clientId) simply accumulate as before; neither
    // socket is terminated by a pong from the other.
    const panelA = await openPanel({ version: 'legacy-a' });
    let aClosed = false;
    panelA.ws.once('close', () => {
      aClosed = true;
    });
    try {
      const panelB = await openPanel({ version: 'legacy-b' });
      try {
        await sleep(3 * HB_INTERVAL_MS);
        expect(aClosed).toBe(false);
        expect(panelB.ws.readyState).toBe(WebSocket.OPEN);
      } finally {
        panelB.close();
      }
    } finally {
      panelA.close();
    }
  });
});
