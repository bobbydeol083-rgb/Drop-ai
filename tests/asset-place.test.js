// Drop AI — asset_place end-to-end tests:
// real relay + fake CEP panel + real relay-client + real asset_place handler
// (wired via registerAssetTools with a prebuilt store).
// Copyright by Dork Industry.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';
import { registerAssetPlaceTools } from '../plugins/premiere/mcp/asset-place.js';
import { createAssetStore } from '../packages/assets/index.js';

const PORT = 13045;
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

function cannedResponse(jsx) {
  if (jsx.includes('__dropai.getActiveSequenceInfo')) {
    return JSON.stringify({
      name: 'Seq1',
      timebase: '25',
      durationTicks: '6350400000000',
      videoTracks: 2,
      audioTracks: 1,
    });
  }
  if (jsx.includes('importMedia')) {
    return JSON.stringify({ imported: 1, errors: [] });
  }
  if (jsx.includes('insertClip')) {
    return JSON.stringify({ ok: true, clipName: 'broll.mp4' });
  }
  if (jsx.includes('applyLut')) {
    return JSON.stringify({
      clipFound: true,
      lumetriFound: true,
      lookApplied: true,
      lookName: 'grade',
      note: 'Look property set to the installed LUT name',
    });
  }
  return JSON.stringify({ ok: true });
}

let client;
let assetPlace;
let store;
let tmpDir;
let lutDir;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-assetplace-'));
  lutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-luts-'));
  process.env.DORK_DROP_AI_LUT_DIR = lutDir;

  store = createAssetStore({ dataDir: path.join(tmpDir, 'manifest') });
  await store.ready();
  const brollPath = path.join(tmpDir, 'broll.mp4');
  const cubePath = path.join(tmpDir, 'grade.cube');
  fs.writeFileSync(brollPath, 'fake-video');
  fs.writeFileSync(cubePath, 'fake-lut');
  store.add({ path: brollPath, type: 'broll', tags: ['ocean', 'drone'] });
  store.add({ path: cubePath, type: 'lut', tags: ['teal', 'cinematic'] });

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
      panel.send(
        JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: cannedResponse(m.jsx) })
      );
    }
  });
  globalThis.__fakePanel2 = panel;
  await new Promise((r) => setTimeout(r, 700));
  client = createRelayClient({ port: PORT });
  await client.connect();

  const registered = {};
  registerAssetPlaceTools(
    { registerTool: (name, def, handler) => { registered[name] = handler; } },
    client,
    { store }
  );
  assetPlace = registered.asset_place;
}, 30000);

afterAll(async () => {
  await client?.close().catch(() => {});
  globalThis.__fakePanel2?.close();
  relayProc?.kill('SIGTERM');
  delete process.env.DORK_DROP_AI_LUT_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(lutDir, { recursive: true, force: true });
});

beforeEach(() => {
  seenJsx.length = 0;
});

const envelope = async (args) => JSON.parse((await assetPlace(args)).content[0].text);

describe('asset_place end-to-end', () => {
  it('imports then inserts a broll asset at the given ticks', async () => {
    const out = await envelope({
      asset: 'ocean drone',
      trackType: 'video',
      trackIndex: 1,
      positionTicks: '508032000000',
    });
    expect(out).toMatchObject({
      ok: true,
      name: 'broll.mp4',
      type: 'broll',
      imported: true,
      inserted: true,
    });
    // Phase C hardening: import + insert + landed verification.
    expect(seenJsx).toHaveLength(3);
    expect(seenJsx[0]).toContain('importMedia');
    expect(seenJsx[0]).toContain('broll.mp4');
    expect(seenJsx[0]).not.toContain('\\'); // JSX-safe forward slashes
    expect(seenJsx[1]).toContain('insertClip');
    expect(seenJsx[1]).toContain('"broll.mp4"');
    expect(seenJsx[1]).toContain('"video"');
    expect(seenJsx[1]).toContain('"508032000000"');
    expect(seenJsx[2]).toContain('verifyClipAt');
    expect(seenJsx[2]).toContain('"508032000000"');
  });

  it('converts positionTimecode to ticks via the active sequence timebase', async () => {
    const out = await envelope({
      asset: 'ocean',
      positionTimecode: '00:00:02:00',
    });
    expect(out.ok).toBe(true);
    const insert = seenJsx.find((j) => j.includes('insertClip'));
    // 2s @25fps = 50 frames * 10160640000 ticks/frame = 508032000000
    expect(insert).toContain('"508032000000"');
  });

  it('resolves an asset by id as well as by query', async () => {
    const [broll] = store.search('ocean');
    const out = await envelope({ asset: broll.id, positionTicks: '0' });
    expect(out.assetId).toBe(broll.id);
  });

  it('errors clearly for an unknown asset', async () => {
    const out = await envelope({ asset: 'no-such-asset-xyz', positionTicks: '0' });
    expect(out.error).toMatch(/no asset found for/);
  });

  it('rejects a lut asset without clipName with a clear validation error', async () => {
    await expect(assetPlace({ asset: 'teal cinematic' })).rejects.toThrow(
      'clipName is required to apply a LUT asset'
    );
    expect(seenJsx).toHaveLength(0);
  });

  it('installs a lut and applies it by look name without touching the timeline', async () => {
    const out = await envelope({ asset: 'teal cinematic', clipName: 'Interview A' });
    expect(out).toMatchObject({
      ok: true,
      name: 'grade.cube',
      type: 'lut',
    });
    expect(out.lut.installed).toBe(true);
    expect(out.lut.lookName).toBe('grade');
    expect(out.lut.applied.lookApplied).toBe(true);

    // The .cube was copied into the (overridden) Adobe LUTs folder.
    expect(fs.existsSync(path.join(lutDir, 'grade.cube'))).toBe(true);

    // applyLut ran with the clip name and the look name...
    const apply = seenJsx.find((j) => j.includes('applyLut'));
    expect(apply).toBeDefined();
    expect(apply).toContain('"Interview A"');
    expect(apply).toContain('"grade"');
    // ...and the .cube was never imported or inserted as timeline media.
    expect(seenJsx.some((j) => j.includes('importMedia'))).toBe(false);
    expect(seenJsx.some((j) => j.includes('insertClip'))).toBe(false);
  });
});
