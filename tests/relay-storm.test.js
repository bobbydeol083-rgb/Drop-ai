// Drop AI — relay reconnect-storm protection tests (real relay).
//
// Bursts of rapid reconnects from one IP must be throttled (excess sockets
// terminated + a WARN log), while the normal single-panel + MCP + launcher
// connection pattern stays unaffected.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13048;
const STORM_MAX = 5;
const STORM_WINDOW_MS = 2000;
let relayProc;
let relayOut = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves when the socket opens; safe to call synchronously right after
// construction (readyState is still CONNECTING in the same tick).
const onceOpen = (ws) =>
  new Promise((res, rej) => {
    if (ws.readyState === WebSocket.OPEN) return res();
    ws.on('open', res);
    ws.on('error', rej);
  });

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
    DORK_RELAY_STORM_MAX_CONNECTS: String(STORM_MAX),
    DORK_RELAY_STORM_WINDOW_MS: String(STORM_WINDOW_MS),
  });
  relayProc.stdout.on('data', (d) => {
    relayOut += d.toString();
  });
}, 30000);

afterAll(() => {
  relayProc?.kill('SIGTERM');
});

describe('relay reconnect-storm protection', () => {
  it('terminates excess connections from a storming IP and logs a warning', async () => {
    const sockets = [];
    for (let i = 0; i < STORM_MAX + 3; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
      ws.on('error', () => {}); // termination surfaces as close; ignore noise
      sockets.push(ws);
    }
    await sleep(600); // let the relay accept/terminate everything

    const open = sockets.filter((s) => s.readyState === WebSocket.OPEN).length;
    const closed = sockets.filter((s) => s.readyState === WebSocket.CLOSED).length;
    expect(open).toBeLessThanOrEqual(STORM_MAX);
    expect(closed).toBeGreaterThanOrEqual(3); // the excess was dropped

    // The storm was logged.
    expect(relayOut).toMatch(/reconnect storm/);

    for (const s of sockets) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
  }, 30000);

  it('leaves the normal panel + MCP + launcher pattern unaffected', async () => {
    // Wait out the storm window from the previous test so its burst no
    // longer counts against these connections.
    await sleep(STORM_WINDOW_MS + 500);

    const panel = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const launcherish = new WebSocket(`ws://127.0.0.1:${PORT}`);
    panel.on('error', () => {});
    launcherish.on('error', () => {});
    const panelOpen = onceOpen(panel);
    const launcherOpen = onceOpen(launcherish);
    const mcp = createRelayClient({ port: PORT });
    await mcp.connect();
    await panelOpen;
    await launcherOpen;
    await sleep(400);

    expect(panel.readyState).toBe(WebSocket.OPEN);
    expect(launcherish.readyState).toBe(WebSocket.OPEN);
    expect(mcp.getState()).toBe('connected');

    // The relay still answers normally for a non-storming client.
    const pong = await mcp.ping();
    expect(pong.premiere).toBe(false);
    expect(pong.state).toBe('dead');

    await mcp.close();
    panel.close();
    launcherish.close();
  }, 30000);
});
