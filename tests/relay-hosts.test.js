// Drop AI — relay host-awareness tests (real relay + fake multi-host panels).
//
// Covers the plugin-architecture wire contract (docs/plugin-architecture.md
// section 4/5/6): exec routes by msg.hostId, ping answers per host with an
// additive `hosts` map, legacy panels/callers (no hostId) behave exactly as
// before the plugin split.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const PORT = 13049;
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

// Spawn the relay, failing fast with the child's own error output if it
// exits (e.g. EADDRINUSE from a stale relay on the same port).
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

// Fake CEP panel for one host. Answers the relay's heartbeat pings with a
// host-tagged pong (or a legacy pong without hostId), and answers execs with
// a host-stamped echo — ignoring execs meant for another host (defense in
// depth, per the wire contract).
function startFakePanel({ hostId = 'premiere', version = '25.1', legacy = false } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') {
      const pong = { id: m.id, type: 'pong', premiere: true, busy: false, version };
      if (!legacy) pong.hostId = hostId;
      ws.send(JSON.stringify(pong));
    } else if (m.type === 'exec') {
      if ((m.hostId || 'premiere') !== hostId) return; // not for this panel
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

describe('relay host-aware routing', () => {
  it('routes exec to the correct host when two panels are connected', async () => {
    const premiere = startFakePanel({ hostId: 'premiere', version: '25.1' });
    const animate = startFakePanel({ hostId: 'animate', version: '26.0' });
    await Promise.all([onceOpen(premiere), onceOpen(animate)]);
    await sleep(700); // heartbeat registration

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Default (legacy) exec goes to the premiere panel.
    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');
    // hostId-tagged exec goes to the animate panel.
    await expect(client.exec('fl.getDocumentDOM()', { hostId: 'animate' })).resolves.toBe(
      'echo-animate:fl.getDocumentDOM()'
    );

    await client.close();
    premiere.close();
    animate.close();
  });

  it('errors exec for an unknown host (and keeps the premiere literal)', async () => {
    const premiere = startFakePanel({ hostId: 'premiere' });
    await onceOpen(premiere);
    await sleep(700);

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Unknown hostId: no panel claims it.
    await expect(client.exec('app.version', { hostId: 'fcp' })).rejects.toThrow(
      /fcp-not-connected/
    );
    // Premiere panels are down but the literal must still be the legacy one
    // when the requested host is premiere: covered by the existing suites;
    // here the premiere panel IS up, so the default exec succeeds.
    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');

    await client.close();
    premiere.close();
  });

  it('errors exec for a host with no panel while the other host is up', async () => {
    const premiere = startFakePanel({ hostId: 'premiere' });
    await onceOpen(premiere);
    await sleep(700);

    const client = createRelayClient({ port: PORT });
    await client.connect();
    await expect(client.exec('fl.getDocumentDOM()', { hostId: 'animate' })).rejects.toThrow(
      /animate-not-connected/
    );

    await client.close();
    premiere.close();
  });

  it('answers ping per host with an additive hosts map', async () => {
    const premiere = startFakePanel({ hostId: 'premiere', version: '25.1' });
    const animate = startFakePanel({ hostId: 'animate', version: '26.0' });
    await Promise.all([onceOpen(premiere), onceOpen(animate)]);
    await sleep(700);

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Legacy ping(): top-level fields describe premiere, hosts map has both.
    let pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.version).toBe('25.1');
    expect(pong.state).toBe('ready');
    expect(pong.hosts.premiere).toMatchObject({ connected: true, state: 'ready', version: '25.1' });
    expect(pong.hosts.animate).toMatchObject({ connected: true, state: 'ready', version: '26.0' });

    // ping('animate'): top-level fields now describe animate.
    pong = await client.ping('animate');
    expect(pong.premiere).toBe(true);
    expect(pong.version).toBe('26.0');
    expect(pong.state).toBe('ready');
    expect(pong.hosts.animate.connected).toBe(true);
    expect(pong.hosts.premiere.connected).toBe(true);

    // Unknown host: top-level reports dead, hosts map still names it.
    pong = await client.ping('fcp');
    expect(pong.premiere).toBe(false);
    expect(pong.state).toBe('dead');
    expect(pong.hosts.fcp).toMatchObject({ connected: false, state: 'dead' });

    await client.close();
    premiere.close();
    animate.close();
  });

  it('legacy panel without hostId registers as premiere', async () => {
    const panel = startFakePanel({ legacy: true });
    await onceOpen(panel);
    await sleep(700);

    const client = createRelayClient({ port: PORT });
    await client.connect();

    // Default routing reaches the legacy panel.
    await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');

    // Legacy ping reply shape is unchanged: top-level premiere/busy/version
    // and state fields describe the premiere host.
    const pong = await client.ping();
    expect(pong.premiere).toBe(true);
    expect(typeof pong.busy).toBe('boolean');
    expect(pong.version).toBe('25.1');
    expect(pong.state).toBe('ready');
    // The hosts map is purely additive.
    expect(pong.hosts.premiere.connected).toBe(true);

    await client.close();
    panel.close();
  });

  it('forHost() scopes exec and ping to one host', async () => {
    const premiere = startFakePanel({ hostId: 'premiere', version: '25.1' });
    const animate = startFakePanel({ hostId: 'animate', version: '26.0' });
    await Promise.all([onceOpen(premiere), onceOpen(animate)]);
    await sleep(700);

    const client = createRelayClient({ port: PORT });
    await client.connect();

    const animateClient = client.forHost('animate');
    await expect(animateClient.exec('fl.getDocumentDOM()')).resolves.toBe(
      'echo-animate:fl.getDocumentDOM()'
    );
    const pong = await animateClient.ping();
    expect(pong.premiere).toBe(true);
    expect(pong.version).toBe('26.0');

    const premiereClient = client.forHost('premiere');
    await expect(premiereClient.exec('app.version')).resolves.toBe('echo-premiere:app.version');

    await client.close();
    premiere.close();
    animate.close();
  });
});
