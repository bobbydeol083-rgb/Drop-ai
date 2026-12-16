// Drop AI — MCP tool handler end-to-end tests:
// real relay + fake CEP panel + real relay-client + real tool handlers.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';
import { createTools } from '../plugins/premiere/mcp/tools.js';

const PORT = 13046;
let relayProc;
const seenJsx = [];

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

const CANNED = {
  '__dropai.getProjectInfo()': JSON.stringify({
    name: 'Demo.prproj',
    path: 'C:/proj/Demo.prproj',
    sequences: [{ name: 'Seq1' }],
  }),
  '__dropai.getActiveSequenceInfo()': JSON.stringify({
    name: 'Seq1',
    timebase: '25',
    durationTicks: '6350400000000',
    videoTracks: 2,
    audioTracks: 1,
  }),
  '__dropai.listTimelineClips()': JSON.stringify({
    tracks: [
      {
        type: 'video',
        index: 0,
        clips: [
          {
            name: 'clipA.mov',
            startTicks: '0',
            endTicks: '254016000000',
            inTicks: '0',
            outTicks: '254016000000',
          },
        ],
      },
      { type: 'video', index: 1, clips: [] },
      { type: 'audio', index: 0, clips: [] },
    ],
  }),
};

let client;
let handlers;

beforeAll(async () => {
  relayProc = spawn('node', ['packages/relay/index.js'], {
    env: { ...process.env, DORK_PREMIERE_RELAY_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForPort(PORT);
  const panel = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise((res, rej) => {
    panel.on('open', res);
    panel.on('error', rej);
  });
  panel.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') {
      panel.send(
        JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: false, version: '25.1' })
      );
    } else if (m.type === 'exec') {
      seenJsx.push(m.jsx);
      const body = CANNED[m.jsx] ?? JSON.stringify({ ok: true, clipName: 'x', imported: 1, errors: [] });
      panel.send(JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: body }));
    }
  });
  globalThis.__fakePanel = panel;
  await new Promise((r) => setTimeout(r, 700));
  client = createRelayClient({ port: PORT });
  await client.connect();
  const tools = createTools(client);
  handlers = Object.fromEntries(tools.map((t) => [t.name, t.handler]));
}, 30000);

afterAll(async () => {
  await client?.close().catch(() => {});
  globalThis.__fakePanel?.close();
  relayProc?.kill('SIGTERM');
});

const envelope = async (name, args) => JSON.parse((await handlers[name](args)).content[0].text);

describe('tool handlers end-to-end', () => {
  it('premiere_ping reports panel state', async () => {
    expect(await envelope('premiere_ping', {})).toEqual({
      premiere: true,
      busy: false,
      version: '25.1',
      relayConnected: true,
      // Panel liveness state machine (ready | busy | frozen | dead); a fresh
      // panel answers pongs as ready.
      state: 'ready',
    });
  });

  it('get_project_info passes through the panel payload', async () => {
    const out = await envelope('get_project_info', {});
    expect(out.name).toBe('Demo.prproj');
    expect(out.sequences).toEqual([{ name: 'Seq1' }]);
  });

  it('get_active_sequence_info adds a computed durationTimecode', async () => {
    const out = await envelope('get_active_sequence_info', {});
    expect(out.durationTicks).toBe('6350400000000');
    expect(out.durationTimecode).toBe('00:00:25:00');
    expect(out.videoTracks).toBe(2);
  });

  it('list_timeline_clips adds timecode strings per clip', async () => {
    const out = await envelope('list_timeline_clips', {});
    expect(out.tracks).toHaveLength(3);
    const clip = out.tracks[0].clips[0];
    expect(clip.startTimecode).toBe('00:00:00:00');
    expect(clip.endTimecode).toBe('00:00:01:00');
  });

  it('import_media normalizes paths before sending JSX', async () => {
    seenJsx.length = 0;
    await envelope('import_media', { paths: ['~/footage/a.mov'] });
    const sent = seenJsx.find((j) => j.includes('importMedia'));
    expect(sent).toBeDefined();
    expect(sent).not.toContain('~'); // expanded
    expect(sent).toMatch(/^\__dropai\.importMedia\(\[".*a\.mov"\]\)$/);
  });

  it('insert_clip_to_timeline converts timecode to ticks', async () => {
    seenJsx.length = 0;
    await envelope('insert_clip_to_timeline', {
      clipName: 'clipA.mov',
      trackType: 'video',
      trackIndex: 0,
      positionTimecode: '00:00:02:00',
    });
    const sent = seenJsx.find((j) => j.includes('insertClip'));
    // 2s @25fps = 50 frames * 10160640000 ticks/frame = 508032000000
    expect(sent).toContain('"508032000000"');
  });

  it('execute_extendscript blocks dangerous scripts', async () => {
    const out = await envelope('execute_extendscript', { jsx: 'app.quit()' });
    expect(out.error).toMatch(/^blocked:/);
  });

  it('execute_extendscript passes allowed scripts through', async () => {
    const out = await envelope('execute_extendscript', { jsx: '__dropai.getProjectInfo()' });
    expect(out.result).toContain('Demo.prproj');
  });
});
