// Drop AI — relay-client resilience tests.
//
// - Exponential backoff schedule (1s doubling, capped at 30s) verified with
//   vitest fake timers against a real WebSocket server that appears late.
// - In-flight exec/ping promises reject with `relay-unavailable:` when the
//   relay connection drops; they never hang.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const BACKOFF_PORT = 13043;
const INFLIGHT_PORT = 13044;

// vitest's fake timers do not fake setImmediate, so a few macrotask turns
// let real socket IO (refused connections, handshakes) settle while the
// fake clock is being advanced.
const flushIO = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
  }
};

beforeEach(() => {
  // The client logs refused-connection noise via console.error; keep the
  // test output readable.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('relay-client backoff', () => {
  it('reconnects with 1s doubling backoff capped at 30s', async () => {
    // Fake only the clock-based timers; setImmediate stays real so flushIO
    // can pump real socket IO while the fake clock advances.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.spyOn(Math, 'random').mockReturnValue(0); // deterministic: no jitter

    const client = createRelayClient({ port: BACKOFF_PORT });
    const connectingAt = [];
    client.on('state', (s) => {
      if (s === 'connecting') connectingAt.push(Date.now());
    });
    const connectedP = client.connect();
    await flushIO(); // let the initial refused connection settle so the first backoff timer is armed

    // No server yet: every attempt is refused and the next attempt is
    // scheduled with a doubling delay.
    const advance = async (ms) => {
      await vi.advanceTimersByTimeAsync(ms);
      await flushIO();
    };
    await advance(1000); // attempt @ ~1s
    await advance(2000); // attempt @ ~3s
    await advance(4000); // attempt @ ~7s
    await advance(8000); // attempt @ ~15s
    await advance(16000); // attempt @ ~31s
    await advance(30000); // attempt @ ~61s (capped at 30s)
    await advance(30000); // attempt @ ~91s (still capped, not 64s)

    // Now bring the server up: the next scheduled attempt must succeed and
    // resolve connect().
    const wss = new WebSocketServer({ port: BACKOFF_PORT });
    await advance(30000); // attempt @ ~121s
    await connectedP;

    expect(client.getState()).toBe('connected');
    const gaps = connectingAt.slice(1).map((t, i) => t - connectingAt[i]);
    expect(gaps).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);

    await client.close();
    await new Promise((res) => wss.close(res));
  }, 60000);
});

describe('relay-client in-flight errors', () => {
  it('rejects in-flight exec/ping with relay-unavailable: on disconnect (never hangs)', async () => {
    const wss = new WebSocketServer({ port: INFLIGHT_PORT });
    wss.on('connection', (ws) => {
      ws.on('message', () => {
        // Never answer: requests stay in flight until the drop.
      });
    });

    const client = createRelayClient({ port: INFLIGHT_PORT, pingTimeoutMs: 30000 });
    await client.connect();
    expect(client.getState()).toBe('connected');

    const execP = client.exec('app.version', { timeoutMs: 30000 });
    const pingP = client.ping();
    await new Promise((r) => setTimeout(r, 200)); // let the requests hit the wire

    // Drop the relay connection abruptly, server-side.
    for (const sock of wss.clients) sock.terminate();

    await expect(execP).rejects.toThrow(/^relay-unavailable:/);
    await expect(pingP).rejects.toThrow(/^relay-unavailable:/);
    // Both promises settled (the test completing proves no hang) and the
    // client reports the disconnect via getState().
    expect(client.getState()).toBe('disconnected');

    await client.close();
    await new Promise((res) => wss.close(res));
  }, 30000);
});
