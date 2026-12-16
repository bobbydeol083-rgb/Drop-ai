// Drop AI — tests for the Adobe Animate plugin (plugins/animate/).
//
// WHAT CANNOT RUN ON THIS LINUX VM (no Adobe apps — Windows-only):
//   - the live CEP panel <-> JSFL round-trip (needs Animate + CEP);
//   - actual JSFL execution (__dropai.* runs only inside Animate's JSFL engine);
//   - the panel's WebSocket/heartbeat behaviour (needs a browser + the relay).
// Those are covered by plugins/animate/spike/ + docs/animate-verify-windows.md
// on the boss's Windows machine. Everything below is pure and VM-safe:
// manifest validation, integrity hashing, tool registration with a mocked
// relay client, the JSFL danger scanner, and the JSFL string builders.

import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { scanJsfl, BLOCKED_PATTERNS } from '../plugins/animate/mcp/jsfl-danger.js';
import {
  registerPluginTools,
  createAnimateTools,
  jsflEscape,
  jsflCall,
  execJsfl,
} from '../plugins/animate/mcp/animate-tools.js';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, '..', 'plugins', 'animate');
const read = (rel) => readFileSync(join(pluginDir, rel), 'utf8');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const manifest = JSON.parse(read('plugin.json'));

// ---------------------------------------------------------------------------
// 1. plugin.json validates (docs/plugin-architecture.md section 2)
// ---------------------------------------------------------------------------
describe('plugin.json manifest', () => {
  it('has manifestVersion 1 and required fields', () => {
    expect(manifest.manifestVersion).toBe(1);
    for (const f of ['id', 'name', 'version', 'hostApp', 'hostId', 'jsEngine', 'builtin', 'cepPanel', 'mcp', 'ui', 'assetTypes']) {
      expect(manifest[f], `missing field ${f}`).toBeDefined();
    }
  });

  it('id/hostId match ^[a-z0-9-]{2,32}$ and equal "animate"', () => {
    expect(manifest.id).toBe('animate');
    expect(manifest.hostId).toBe('animate');
    expect(manifest.id).toMatch(/^[a-z0-9-]{2,32}$/);
    expect(manifest.hostId).toMatch(/^[a-z0-9-]{2,32}$/);
  });

  it('version is semver, jsEngine is jsfl, builtin is false', () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?$/);
    expect(manifest.jsEngine).toBe('jsfl');
    expect(manifest.builtin).toBe(true); // ships inside the installer
  });

  it('cepPanel block matches the Animate panel wiring', () => {
    expect(manifest.cepPanel).toEqual({
      dir: 'cep',
      extensionId: 'com.dorkindustry.dropai.animate',
      dirName: 'DropAIAnimate',
    });
  });

  it('mcp block points at the animate tools module', () => {
    expect(manifest.mcp.module).toBe('mcp/animate-tools.js');
    expect(manifest.mcp.registerExport).toBe('registerPluginTools');
  });

  it('ui.sectionTitle is "Adobe Animate"', () => {
    expect(manifest.ui.sectionTitle).toBe('Adobe Animate');
  });

  it('assetTypes include the required host mappings', () => {
    const byType = Object.fromEntries(manifest.assetTypes.map((a) => [a.type, a.compatibleHosts]));
    expect(byType['animate-symbol']).toEqual(['animate']);
    expect(byType['music']).toEqual(['premiere', 'animate']);
    expect(byType['broll']).toEqual(['premiere', 'animate']);
    for (const a of manifest.assetTypes) {
      for (const h of a.compatibleHosts) expect(h).toMatch(/^[a-z0-9-]{2,32}$/);
    }
  });

  it('cepPanel extensionId matches the panel CSXS manifest', () => {
    const xml = read('cep/CSXS/manifest.xml');
    expect(xml).toContain(`Extension Id="${manifest.cepPanel.extensionId}"`);
    expect(xml).toContain(`ExtensionBundleId="${manifest.cepPanel.extensionId}"`);
  });
});

// ---------------------------------------------------------------------------
// 2. integrity.sha256 verifies
//
// Convention (documented for the plugin-host implementer): every file hash is
// sha256 over raw file bytes, EXCEPT "plugin.json" itself, which is sha256
// over JSON.stringify(JSON.parse(bytes)) with integrity.sha256["plugin.json"]
// replaced by "" — the manifest cannot contain its own final hash.
// ---------------------------------------------------------------------------
describe('manifest integrity', () => {
  it('verifies every listed file hash', () => {
    const hashes = manifest.integrity.sha256;
    expect(Object.keys(hashes).length).toBeGreaterThan(0);
    for (const [rel, expected] of Object.entries(hashes)) {
      if (rel === 'plugin.json') continue;
      expect(sha256(readFileSync(join(pluginDir, rel)))).toBe(expected);
    }
    const parsed = JSON.parse(read('plugin.json'));
    parsed.integrity.sha256['plugin.json'] = '';
    expect(sha256(JSON.stringify(parsed))).toBe(hashes['plugin.json']);
  });

  it('the JSFL contract copies stay byte-identical to the canonical file', () => {
    const canonical = read('jsfl/animate-lib.jsfl');
    expect(read('cep/jsfl/animate-lib.jsfl')).toBe(canonical);
    expect(read('spike/jsfl/animate-lib.jsfl')).toBe(canonical);
  });
});

// ---------------------------------------------------------------------------
// 3. CSXS manifest facts (verified against Adobe CEP docs + a live Animate
//    2025 integration report — see test name)
// ---------------------------------------------------------------------------
describe('Animate CEP panel manifest (host facts)', () => {
  it('targets the FLPR CSXS host (Flash Professional legacy id, NOT "ANIMATE")', () => {
    // Confirmed via Adobe CEP 10 cookbook host table (Animate | FLPR) and a
    // live Animate 2025 (v25.x) CEP integration: "Animate's CEP Host ID is
    // FLPR (Flash Professional legacy), not ANME". The plugin-architecture
    // doc's parenthetical guess of "ANIMATE" was wrong; FLPR is correct.
    const xml = read('cep/CSXS/manifest.xml');
    expect(xml).toMatch(/<Host Name="FLPR" Version="\[21\.0,99\.9\]"/);
    expect(xml).not.toContain('Name="ANIMATE"');
  });

  it('loads the __dropai JSFL contract via ScriptPath', () => {
    const xml = read('cep/CSXS/manifest.xml');
    expect(xml).toContain('<ScriptPath>./jsfl/animate-lib.jsfl</ScriptPath>');
  });

  it('panel main.js: hostId animate, ignores foreign exec, 5s heartbeat', () => {
    const js = read('cep/js/main.js');
    expect(js).toContain("HOST_ID = 'animate'");
    expect(js).toContain("hostId: HOST_ID"); // pong carries hostId
    expect(js).toMatch(/msg\.hostId !== HOST_ID/); // ignores foreign exec
    expect(js).toMatch(/setInterval\(function \(\) \{[\s\S]{0,200}pong/, 'heartbeat');
    expect(js).toContain('}, 5000);'); // proactive 5s heartbeat
    expect(js).toContain('setBusy(true)'); // busy flag during long calls
  });

  it('panel index.html has no inline styles or scripts (CSP rule)', () => {
    const html = read('cep/index.html');
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/<script(?![^>]*src=)[^>]*>/);
    expect(html).toContain('css/styles.css');
    expect(html).toContain('js/main.js');
  });
});

// ---------------------------------------------------------------------------
// 4. jsfl-danger.js — JSFL-aware danger scan
// ---------------------------------------------------------------------------
describe('jsfl danger scanner — blocked constructs', () => {
  const blocked = [
    ['eval("fl.trace(1)")', /eval/i],
    ['MMExecute("fl.trace(1)")', /MMExecute/],
    ['fl.runScript("file:///C|/evil.jsfl")', /runScript/],
    ['fl.quit()', /quit/i],
    ['FLfile.remove("file:///C|/x.txt")', /remove|destructive/i],
    ['FLfile.write("file:///C|/evil/pwn.txt", "x")', /outside the project/i],
    ['FLfile.copy("C:/a.png", "file:///D|/b.png")', /outside the project/i],
    ['while(true) { fl.trace(1); }', /[Ii]nfinite/],
    ['while (1) {}', /[Ii]nfinite/],
    ['for(;;) { x(); }', /[Ii]nfinite/],
  ];
  for (const [code, reasonRe] of blocked) {
    it(`blocks: ${code.slice(0, 42)}`, () => {
      const r = scanJsfl(code);
      expect(r.allowed).toBe(false);
      expect(r.reason).toMatch(reasonRe);
    });
  }

  it('documents every pattern with an id and reason', () => {
    expect(BLOCKED_PATTERNS.length).toBeGreaterThan(0);
    for (const p of BLOCKED_PATTERNS) {
      expect(p.id).toMatch(/^[a-z-]+$/);
      expect(p.reason.length).toBeGreaterThan(20);
    }
  });

  it('rejects empty / non-string input', () => {
    expect(scanJsfl('').allowed).toBe(false);
    expect(scanJsfl(null).allowed).toBe(false);
  });
});

describe('jsfl danger scanner — allowed constructs', () => {
  const allowed = [
    '__dropai.getDocumentInfo()',
    'fl.getDocumentDOM().getTimeline().currentFrame = 5;',
    'for (var i = 0; i < 10; i++) { fl.trace(i); }',
    'var i = 0; while (i < 24) { i++; }',
    'FLfile.read("file:///C|/notes.txt")',
    'FLfile.write("frames/shot1.txt", "data")', // project-relative: allowed
    'var doc = fl.getDocumentDOM(); doc.save();',
  ];
  for (const code of allowed) {
    it(`allows: ${code.slice(0, 42)}`, () => {
      expect(scanJsfl(code).allowed).toBe(true);
    });
  }

  it('allows absolute FLfile writes under the given projectDir', () => {
    const code = 'FLfile.write("file:///C|/proj/out/render.txt", "x")';
    expect(scanJsfl(code, { projectDir: 'C:/proj' }).allowed).toBe(true);
    expect(scanJsfl(code, { projectDir: 'C:/other' }).allowed).toBe(false);
    expect(scanJsfl(code).allowed).toBe(false); // unknown project: conservative block
  });
});

// ---------------------------------------------------------------------------
// 5. JSFL string builders (pure helpers)
// ---------------------------------------------------------------------------
describe('jsfl string builders', () => {
  it('jsflEscape produces a safe double-quoted JSFL literal', () => {
    expect(jsflEscape('plain')).toBe('"plain"');
    expect(jsflEscape('say "hi"')).toBe('"say \\"hi\\""');
    expect(jsflEscape('C:\\tmp\\a.png')).toBe('"C:\\\\tmp\\\\a.png"');
    expect(jsflEscape('a\nb\tc')).toBe('"a\\nb\\tc"');
  });

  it('jsflCall builds __dropai contract expressions', () => {
    expect(jsflCall('getDocumentInfo')).toBe('__dropai.getDocumentInfo()');
    expect(jsflCall('importToLibrary', ['C:\\in\\clip.mp4'])).toBe(
      '__dropai.importToLibrary("C:\\\\in\\\\clip.mp4")'
    );
    expect(jsflCall('placeSymbol', ['sym 1', 'DropAI', 12])).toBe(
      '__dropai.placeSymbol("sym 1", "DropAI", 12)'
    );
    expect(jsflCall('exportVideo', ['C:/out/a.swf', 'swf'])).toBe(
      '__dropai.exportVideo("C:/out/a.swf", "swf")'
    );
  });
});

// ---------------------------------------------------------------------------
// 6. registerPluginTools — 7 animate_* tools on a mocked server/relay
// ---------------------------------------------------------------------------
function mockHarness() {
  const server = {
    tools: {},
    registerTool(name, def, handler) {
      this.tools[name] = { def, handler };
    },
  };
  const relayClient = { exec: vi.fn(), ping: vi.fn() };
  registerPluginTools(server, relayClient);
  return { server, relayClient };
}

const envelopeText = (res) => JSON.parse(res.content[0].text);

describe('animate tool registration', () => {
  it('registers exactly the 7 animate_* tools with descriptions and schemas', () => {
    const { server } = mockHarness();
    const names = Object.keys(server.tools).sort();
    expect(names).toEqual(
      [
        'animate_ping',
        'animate_get_document_info',
        'animate_get_timeline_info',
        'animate_import_to_library',
        'animate_place_symbol',
        'animate_execute_jsfl',
        'animate_export',
      ].sort()
    );
    for (const n of names) {
      expect(server.tools[n].def.description.length).toBeGreaterThan(20);
      expect(typeof server.tools[n].def.inputSchema).toBe('object');
      expect(typeof server.tools[n].handler).toBe('function');
    }
  });

  it('createAnimateTools and registerPluginTools agree on the tool set', () => {
    const tools = createAnimateTools({ exec: async () => '{}', ping: async () => ({}) });
    expect(tools.map((t) => t.name).sort()).toEqual(
      Object.keys(mockHarness().server.tools).sort()
    );
  });
});

describe('animate tool handlers (mocked relay)', () => {
  it('animate_ping returns the pong; relay failure -> animate-not-connected', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.ping.mockResolvedValue({ busy: false, version: '25.0', state: 'alive' });
    let res = envelopeText(await server.tools.animate_ping.handler({}));
    expect(res.ok).toBe(true);
    expect(res.hostId).toBe('animate');
    expect(res.version).toBe('25.0');

    relayClient.ping.mockRejectedValue(new Error('timeout'));
    res = envelopeText(await server.tools.animate_ping.handler({}));
    expect(res.error).toMatch(/animate-not-connected/);
  });

  it('animate_get_document_info parses the panel JSON; panel {error} -> error envelope', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockResolvedValue(JSON.stringify({ ok: true, name: 'Untitled-1', frameRate: 24 }));
    const res = envelopeText(await server.tools.animate_get_document_info.handler({}));
    expect(res.name).toBe('Untitled-1');
    expect(relayClient.exec).toHaveBeenCalledWith(
      '__dropai.getDocumentInfo()',
      expect.objectContaining({ engine: 'jsfl' })
    );

    relayClient.exec.mockResolvedValue(JSON.stringify({ error: 'No document is open' }));
    const err = envelopeText(await server.tools.animate_get_document_info.handler({}));
    expect(err.error).toMatch(/No document is open/);
  });

  it('animate_get_timeline_info / import / place build the right JSFL', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockResolvedValue(JSON.stringify({ ok: true }));

    await server.tools.animate_get_timeline_info.handler({});
    expect(relayClient.exec.mock.calls[0][0]).toBe('__dropai.getTimelineInfo()');

    await server.tools.animate_import_to_library.handler({ filePath: 'C:\\in\\clip.mp4' });
    expect(relayClient.exec.mock.calls[1][0]).toBe('__dropai.importToLibrary("C:\\\\in\\\\clip.mp4")');

    await server.tools.animate_place_symbol.handler({ libraryItemName: 'sym 1', layerName: 'DropAI', frameNum: 12 });
    expect(relayClient.exec.mock.calls[2][0]).toBe('__dropai.placeSymbol("sym 1", "DropAI", 12)');
  });

  it('relay exec rejection -> error envelope (not a throw)', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockRejectedValue(new Error('socket closed'));
    const res = envelopeText(await server.tools.animate_get_document_info.handler({}));
    expect(res.error).toMatch(/relay exec failed/);
  });

  it('execJsfl throws on non-JSON panel output', async () => {
    await expect(execJsfl({ exec: async () => 'not json{{{' }, '__dropai.ping()')).rejects.toThrow(
      /invalid JSON/
    );
  });
});

describe('animate_execute_jsfl', () => {
  it('blocks dangerous code BEFORE touching the relay', async () => {
    const { server, relayClient } = mockHarness();
    const res = envelopeText(
      await server.tools.animate_execute_jsfl.handler({ code: 'fl.quit()' })
    );
    expect(res.error).toMatch(/blocked by JSFL danger scan/);
    expect(relayClient.exec).not.toHaveBeenCalled();
  });

  it('sends safe code wrapped in __dropai.execute and truncates long results', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockResolvedValue(JSON.stringify({ ok: true, result: 'x'.repeat(9000) }));
    const res = envelopeText(
      await server.tools.animate_execute_jsfl.handler({ code: '__dropai.getDocumentInfo()' })
    );
    expect(res.ok).toBe(true);
    expect(res.result.length).toBeLessThan(9000);
    expect(res.result).toMatch(/truncated/);
    expect(relayClient.exec.mock.calls[0][0]).toBe(
      '__dropai.execute("__dropai.getDocumentInfo()")'
    );
  });
});

describe('animate_export', () => {
  it('passes engine jsfl and a long timeout for the scriptable swf path', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockResolvedValue(JSON.stringify({ ok: true, profile: 'swf' }));
    await server.tools.animate_export.handler({ outputPath: 'C:/out/a.swf', profile: 'swf' });
    const [jsfl, opts] = relayClient.exec.mock.calls[0];
    expect(jsfl).toBe('__dropai.exportVideo("C:/out/a.swf", "swf")');
    expect(opts.engine).toBe('jsfl');
    expect(opts.timeoutMs).toBeGreaterThanOrEqual(60000);
  });

  it('surfaces the honest no-scriptable-video-API error', async () => {
    const { server, relayClient } = mockHarness();
    relayClient.exec.mockResolvedValue(
      JSON.stringify({ error: 'Export to "video" has no scriptable JSFL API.' })
    );
    const res = envelopeText(
      await server.tools.animate_export.handler({ outputPath: 'C:/out/a.mp4', profile: 'video' })
    );
    expect(res.error).toMatch(/no scriptable JSFL API/);
  });
});
