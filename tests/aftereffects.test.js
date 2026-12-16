// Drop AI — tests for the After Effects plugin (plugins/aftereffects/).
//
// WHAT CANNOT RUN ON THIS LINUX VM (no Adobe apps — Windows/macOS-only):
//   - the live CEP panel <-> ExtendScript round-trip (needs AE + CEP);
//   - actual ExtendScript execution (__dropai.* runs only inside AE);
//   - the panel's WebSocket/heartbeat behaviour (needs a browser + relay);
//   - CEP panel install on a real machine (needs his AE install).
// Those stay pending boss-machine validation (AE installed and licensed).
// Everything below is pure and VM-safe: manifest validation, integrity
// hashing, CEP manifest sanity, the JSX contract against a fake AE host
// (real .jsx file in a Node vm), MCP tool registration with a mocked
// relay client, the ExtendScript danger scanner, plugin-host discovery,
// launcher CEP-install wiring, shared-Library host union, and relay
// host-aware routing (real relay + fake panels) proving an AE panel
// claiming 'aftereffects' is never swallowed by Premiere-first routing.
//
// .MOGRT HONESTY: no test here (or tool anywhere) claims AE can export
// .mogrt files — the suite asserts the plugin declares NO mogrt asset
// type and that the render/queue descriptions state the limit plainly.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';

import { validateManifest, discoverPlugins, verifyIntegrity } from '../packages/plugin-host/src/index.js';
import { scanJsx, BLOCKED_PATTERNS } from '../plugins/aftereffects/mcp/jsx-danger.js';
import {
  registerPluginTools,
  createAfterEffectsTools,
  jsxEscape,
  jsxCall,
  execJsx,
} from '../plugins/aftereffects/mcp/aftereffects-tools.js';
import * as cepInstall from '../packages/launcher/lib/cep-install.js';
import { deriveAssetHosts } from '../packages/launcher/lib/library-client.js';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(HERE, '..', 'plugins', 'aftereffects');
const read = (rel) => fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
const sha256hex = (data) => createHash('sha256').update(data).digest('hex');

const manifest = JSON.parse(read('plugin.json'));

function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

// Canonical bytes hashed for an integrity entry: raw file bytes, except
// plugin.json which is hashed with its own integrity entry blanked.
function canonicalBytes(rel) {
  if (rel === 'plugin.json') {
    const copy = JSON.parse(read('plugin.json'));
    copy.integrity.sha256['plugin.json'] = '';
    return Buffer.from(JSON.stringify(copy), 'utf8');
  }
  return fs.readFileSync(path.join(PLUGIN_DIR, ...rel.split('/')));
}

// ---------------------------------------------------------------------------
// 1. plugin.json manifest
// ---------------------------------------------------------------------------
describe('aftereffects plugin.json manifest', () => {
  it('validates against the plugin-host validator', () => {
    const { ok, errors } = validateManifest(manifest);
    expect(errors).toEqual([]);
    expect(ok).toBe(true);
  });

  it('has manifestVersion 1 and required fields', () => {
    expect(manifest.manifestVersion).toBe(1);
    for (const f of ['id', 'name', 'version', 'hostApp', 'hostId', 'jsEngine', 'builtin', 'cepPanel', 'mcp', 'ui', 'assetTypes']) {
      expect(manifest[f], `missing field ${f}`).toBeDefined();
    }
  });

  it('id/hostId are "aftereffects", hostApp is "After Effects"', () => {
    expect(manifest.id).toBe('aftereffects');
    expect(manifest.hostId).toBe('aftereffects');
    expect(manifest.hostApp).toBe('After Effects');
    expect(manifest.id).toMatch(/^[a-z0-9-]{2,32}$/);
  });

  it('is a built-in extendscript plugin with the AE CEP install target', () => {
    expect(manifest.builtin).toBe(true);
    expect(manifest.jsEngine).toBe('extendscript');
    expect(manifest.cepPanel.dir).toBe('cep');
    expect(manifest.cepPanel.dirName).toBe('DropAIAfterEffects');
    expect(manifest.cepPanel.extensionId).toBe('com.dorkindustry.dropai.aftereffects');
    expect(manifest.cepPanel.extraDirs).toEqual(['jsx']);
    expect(manifest.mcp.module).toBe('mcp/aftereffects-tools.js');
    expect(manifest.mcp.registerExport).toBe('registerPluginTools');
    expect(manifest.ui.sectionTitle).toBe('After Effects');
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?$/);
  });

  it('minHostVersion is set conservatively and flagged provisional', () => {
    expect(manifest.minHostVersion).toBe('24.0');
    expect(manifest.description).toMatch(/PROVISIONAL/);
    expect(manifest.description).toMatch(/boss-machine/);
  });

  it('declares honest asset compatibility: shared media on AE, no .mogrt', () => {
    const byType = Object.fromEntries(manifest.assetTypes.map((t) => [t.type, t.compatibleHosts]));
    expect(byType.mogrt).toBeUndefined();
    expect(byType['ae-comp']).toEqual(['aftereffects']);
    for (const t of ['music', 'broll', 'images']) {
      expect(byType[t]).toContain('aftereffects');
    }
    for (const a of manifest.assetTypes) {
      for (const h of a.compatibleHosts) expect(h).toMatch(/^[a-z0-9-]{2,32}$/);
    }
  });

  it('states the .mogrt limit plainly in its description', () => {
    expect(manifest.description).toMatch(/cannot export \.mogrt/);
    expect(manifest.description).toMatch(/transparent video/);
  });

  it('is discoverable as a built-in plugin via plugin-host', () => {
    const found = discoverPlugins({ builtinDir: path.resolve(HERE, '..', 'plugins') });
    const ae = found.find((p) => p.manifest.id === 'aftereffects');
    expect(ae).toBeDefined();
    expect(ae.builtin).toBe(true);
    expect(ae.manifest.hostId).toBe('aftereffects');
    expect(path.resolve(ae.dir)).toBe(PLUGIN_DIR);
  });
});

// ---------------------------------------------------------------------------
// 2. integrity (never weakened: every file listed, every digest recomputes)
// ---------------------------------------------------------------------------
describe('aftereffects plugin integrity', () => {
  it('lists every file in the plugin dir and every digest recomputes', () => {
    const table = manifest.integrity.sha256;
    const onDisk = listFilesRecursive(PLUGIN_DIR);
    expect(Object.keys(table).sort()).toEqual(onDisk);
    for (const rel of onDisk) {
      expect(sha256hex(canonicalBytes(rel))).toBe(table[rel]);
    }
  });

  it('passes plugin-host verifyIntegrity end to end', () => {
    const res = verifyIntegrity(PLUGIN_DIR, manifest);
    expect(res).toMatchObject({ ok: true, mismatches: [], unverified: false });
  });
});

// ---------------------------------------------------------------------------
// 3. CEP manifest sanity
// ---------------------------------------------------------------------------
describe('aftereffects CEP panel sanity', () => {
  const csxs = read('cep/CSXS/manifest.xml');

  it('extension id matches the plugin manifest', () => {
    expect(csxs).toContain('com.dorkindustry.dropai.aftereffects');
    expect(csxs).toContain('ExtensionBundleId="com.dorkindustry.dropai.aftereffects"');
  });

  it('targets the AEFT host range starting at the provisional min version', () => {
    expect(csxs).toContain('<Host Name="AEFT" Version="[24.0,99.9]" />');
  });

  it('references panel files that all exist on disk', () => {
    expect(csxs).toContain('<MainPath>./index.html</MainPath>');
    expect(csxs).toContain('<ScriptPath>./jsx/aftereffects-lib.jsx</ScriptPath>');
    for (const f of ['cep/index.html', 'cep/js/main.js', 'cep/js/CSInterface.js', 'cep/css/styles.css', 'jsx/aftereffects-lib.jsx']) {
      expect(fs.existsSync(path.join(PLUGIN_DIR, f)), `missing ${f}`).toBe(true);
    }
  });

  it('panel html wires the stylesheet + scripts and carries no inline styles', () => {
    const html = read('cep/index.html');
    expect(html).toContain('css/styles.css');
    expect(html).toContain('js/CSInterface.js');
    expect(html).toContain('js/main.js');
    expect(html).not.toMatch(/style\s*=/);
    expect(html).toContain('After Effects');
  });

  it('panel js claims only hostId aftereffects and pongs with it', () => {
    const main = read('cep/js/main.js');
    expect(main).toContain("var HOST_ID = 'aftereffects'");
    expect(main).toContain('aftereffects: true');
    expect(main).not.toContain("'animate'");
    expect(main).toContain('__dropai.ping()');
  });
});

// ---------------------------------------------------------------------------
// 4. JSX contract against a fake AE host (real .jsx in a Node vm)
// ---------------------------------------------------------------------------
const JSX_SRC = read('jsx/aftereffects-lib.jsx');

// Fake AE world, built INSIDE the vm context so `instanceof CompItem`
// checks in the contract behave exactly as they would in AE.
const FAKE_WORLD_SETUP = `
var __calls = { renderCalled: 0, outputFiles: [], templates: [], renders: [] };
function CompItem() {}
function FootageItem() {}
function FolderItem() {}
function Prop(initial) {
  this.value = initial;
  this.setValue = function (v) { this.value = v; };
}
function makeLayers(ownerName) {
  var coll = { length: 0 };
  coll.addText = function (text) {
    var idx = coll.length + 1;
    var layer = makeLayer('Text: ' + text, idx);
    coll[idx] = layer;
    coll.length = idx;
    return layer;
  };
  coll.add = function (item, duration) {
    var idx = coll.length + 1;
    var layer = makeLayer(item.name, idx);
    if (duration !== undefined && duration !== null) layer.outPoint = layer.startTime + duration;
    coll[idx] = layer;
    coll.length = idx;
    return layer;
  };
  return coll;
}
function makeLayer(name, idx) {
  var props = {
    'Position': new Prop([960, 540]),
    'Opacity': new Prop(100),
    'Scale': new Prop([100, 100]),
    'Rotation': new Prop(0)
  };
  var textProp = new Prop({ fontSize: 48 });
  textProp.setValue = function (v) { this.value = v; };
  var layer = {
    name: name, index: idx, inPoint: 0, outPoint: 5, startTime: 0,
    enabled: true, hasVideo: true, hasAudio: false,
    property: function (n) {
      if (n === 'Source Text') return textProp;
      if (n === 'Transform') return { property: function (m) { return props[m] || null; } };
      return props[n] || null;
    }
  };
  return layer;
}
function makeComp(name, w, h, dur, fps) {
  var comp = new CompItem();
  comp.name = name; comp.width = w; comp.height = h; comp.duration = dur; comp.frameRate = fps;
  comp.layers = makeLayers(name);
  return comp;
}
function makeItems() {
  var coll = { length: 0 };
  coll.addComp = function (name, w, h, px, dur, fps) {
    var idx = coll.length + 1;
    var comp = makeComp(name, w, h, dur, fps);
    coll[idx] = comp; coll.length = idx;
    return comp;
  };
  coll.importFile = function (opts) {
    var idx = coll.length + 1;
    var item = new FootageItem();
    var p = opts.file.fsName || String(opts.file);
    item.name = p.split('/').pop().split('\\\\').pop();
    coll[idx] = item; coll.length = idx;
    return item;
  };
  return coll;
}
function File(p) { this.fsName = p; this.path = p; }
function ImportOptions(file) { this.file = file; }
var __rqItems = { length: 0 };
__rqItems.add = function (comp) {
  var idx = __rqItems.length + 1;
  var om = {
    file: null,
    applyTemplate: function (t) {
      if (t !== 'ProRes 4444' && t !== 'PNG Sequence') throw new Error('unknown template: ' + t);
      __calls.templates.push(t);
    }
  };
  var rqItem = {
    comp: comp, status: 'QUEUED',
    outputModule: function (n) { return om; },
    _om: om
  };
  __rqItems[idx] = rqItem; __rqItems.length = idx;
  return rqItem;
};
var app = {
  version: '24.5.0',
  project: {
    file: { fsName: '/test/project.aep' },
    items: makeItems(),
    importFile: function (opts) { return this.items.importFile(opts); },
    activeItem: null,
    renderQueue: {
      items: __rqItems,
      render: function () { __calls.renderCalled += 1; }
    }
  }
};
app.project.importFile(new ImportOptions(new File('/media/music/bed.mp3')));
var __main = app.project.items.addComp('Main', 1920, 1080, 1, 10, 30);
app.project.activeItem = __main;
`;

function makeAeContext() {
  const ctx = vm.createContext({});
  vm.runInContext(JSX_SRC, ctx);
  vm.runInContext(FAKE_WORLD_SETUP, ctx);
  return ctx;
}

function callJsx(ctx, expr) {
  return JSON.parse(vm.runInContext(expr, ctx));
}

describe('aftereffects JSX contract (fake host)', () => {
  it('ping reports host aftereffects + engine extendscript + version', () => {
    const ctx = makeAeContext();
    const res = callJsx(ctx, '__dropai.ping()');
    expect(res).toMatchObject({ ok: true, host: 'aftereffects', engine: 'extendscript', version: '24.5.0' });
  });

  it('getProjectInfo lists items and the active comp', () => {
    const ctx = makeAeContext();
    const res = callJsx(ctx, '__dropai.getProjectInfo()');
    expect(res.ok).toBe(true);
    expect(res.file).toBe('/test/project.aep');
    expect(res.activeItem).toBe('Main');
    expect(res.items.map((i) => i.name)).toContain('Main');
    expect(res.items.map((i) => i.name)).toContain('bed.mp3');
    expect(res.items.find((i) => i.name === 'Main').type).toBe('comp');
    expect(res.items.find((i) => i.name === 'bed.mp3').type).toBe('footage');
  });

  it('listComps + getCompInfo describe the comp and its layers', () => {
    const ctx = makeAeContext();
    callJsx(ctx, '__dropai.addTextLayer("Main", "Hello", "Title")');
    const list = callJsx(ctx, '__dropai.listComps()');
    expect(list.comps).toHaveLength(1);
    expect(list.comps[0]).toMatchObject({ name: 'Main', width: 1920, height: 1080, frameRate: 30 });
    expect(list.comps[0].layers[0].name).toBe('Title');
    const info = callJsx(ctx, '__dropai.getCompInfo("Main")');
    expect(info.layers).toHaveLength(1);
    const active = callJsx(ctx, '__dropai.getCompInfo(null)');
    expect(active.name).toBe('Main');
  });

  it('createComp creates a comp with the requested dimensions', () => {
    const ctx = makeAeContext();
    const res = callJsx(ctx, '__dropai.createComp("Lower Third", 1280, 720, 4, 25)');
    expect(res).toMatchObject({ ok: true, name: 'Lower Third', width: 1280, height: 720, duration: 4, frameRate: 25 });
  });

  it('createTextComp builds text + timing + position + font size (template factory + render engine)', () => {
    const ctx = makeAeContext();
    const res = callJsx(
      ctx,
      '__dropai.createTextComp(' +
        JSON.stringify({ name: 'Kinetic', text: 'What if?', inPoint: 1, outPoint: 4.5, width: 1920, height: 1080, duration: 6, frameRate: 30, fontSize: 96, position: [960, 400], layerName: 'Hook' }) +
        ')'
    );
    expect(res.ok).toBe(true);
    expect(res.comp.name).toBe('Kinetic');
    expect(res.layer.name).toBe('Hook');
    expect(res.layer.inPoint).toBe(1);
    expect(res.layer.outPoint).toBe(4.5);
    // Position + font size actually landed on the fake layer properties:
    // the Kinetic comp is project item 3 (bed.mp3, Main, Kinetic).
    const landed = JSON.parse(
      vm.runInContext(
        "JSON.stringify({ pos: app.project.items[3].layers[1].property('Position').value, " +
          "font: app.project.items[3].layers[1].property('Source Text').value.fontSize })",
        ctx
      )
    );
    expect(landed.pos).toEqual([960, 400]);
    expect(landed.font).toBe(96);
  });

  it('setLayerProperty writes and reads back Position/Opacity', () => {
    const ctx = makeAeContext();
    callJsx(ctx, '__dropai.addTextLayer("Main", "Hi", "T1")');
    const moved = callJsx(ctx, '__dropai.setLayerProperty("Main", "T1", "Position", [100, 200])');
    expect(moved).toMatchObject({ ok: true, property: 'Position' });
    expect(moved.value).toEqual([100, 200]);
    const faded = callJsx(ctx, '__dropai.setLayerProperty("Main", 1, "Opacity", 55)');
    expect(faded.value).toBe(55);
  });

  it('setLayerTiming moves in/out points', () => {
    const ctx = makeAeContext();
    callJsx(ctx, '__dropai.addTextLayer("Main", "Hi", "T1")');
    const res = callJsx(ctx, '__dropai.setLayerTiming("Main", "T1", 2, 7)');
    expect(res.layer.inPoint).toBe(2);
    expect(res.layer.outPoint).toBe(7);
  });

  it('importFile + placeFootage place shared media in a comp', () => {
    const ctx = makeAeContext();
    const imported = callJsx(ctx, '__dropai.importFile("/media/broll/clip.mp4")');
    expect(imported).toMatchObject({ ok: true, name: 'clip.mp4' });
    const placed = callJsx(ctx, '__dropai.placeFootage("Main", "clip.mp4", 3, 4)');
    expect(placed).toMatchObject({ ok: true, comp: 'Main' });
    expect(placed.layer.name).toBe('clip.mp4');
    expect(placed.layer.startTime).toBe(3);
  });

  it('queueRender sets the output file and template; status lists it; render runs', () => {
    const ctx = makeAeContext();
    const queued = callJsx(ctx, '__dropai.queueRender("Main", "/out/title.mov", "ProRes 4444")');
    expect(queued).toMatchObject({ ok: true, comp: 'Main', outputPath: '/out/title.mov', template: 'ProRes 4444' });
    const status = callJsx(ctx, '__dropai.renderQueueStatus()');
    expect(status.items).toEqual([{ comp: 'Main', status: 'QUEUED' }]);
    const rendered = callJsx(ctx, '__dropai.renderQueue()');
    expect(rendered).toMatchObject({ ok: true, rendered: true });
    expect(vm.runInContext('__calls.renderCalled', ctx)).toBe(1);
  });

  it('queueRender without a template keeps the existing template (null)', () => {
    const ctx = makeAeContext();
    const queued = callJsx(ctx, '__dropai.queueRender("Main", "/out/title.mov", null)');
    expect(queued.template).toBeNull();
  });

  it('queueRender rejects an unknown output module template honestly', () => {
    const ctx = makeAeContext();
    const res = callJsx(ctx, '__dropai.queueRender("Main", "/out/x.mov", "No Such Template")');
    expect(res.error).toMatch(/Unknown output module template/);
  });

  it('execute evaluates and returns a stringified result', () => {
    const ctx = makeAeContext();
    const res = callJsx(ctx, '__dropai.execute("1 + 2")');
    expect(res).toMatchObject({ ok: true, result: '3' });
  });

  it('error paths return { error } instead of throwing: no project, unknown comp/layer', () => {
    const empty = vm.createContext({});
    vm.runInContext(JSX_SRC, empty);
    vm.runInContext('var app = {};', empty);
    expect(callJsx(empty, '__dropai.getProjectInfo()').error).toMatch(/No project/);
    const ctx = makeAeContext();
    expect(callJsx(ctx, '__dropai.getCompInfo("Nope")').error).toMatch(/not found/);
    expect(callJsx(ctx, '__dropai.setLayerProperty("Main", "Ghost", "Opacity", 50)').error).toMatch(/not found/);
    expect(callJsx(ctx, '__dropai.setLayerProperty("Main", 99, "Opacity", 50)').error).toMatch(/out of range/);
  });

  it('offers no export-mogrt function anywhere in the contract', () => {
    const ctx = makeAeContext();
    const keys = vm.runInContext('Object.keys(__dropai).sort().join(",")', ctx);
    expect(keys).not.toMatch(/mogrt/i);
    // No actual export function exists (the .mogrt mentions in the file
    // are honesty comments saying exactly that — those must stay).
    expect(JSX_SRC).not.toMatch(/exportMogrt\s*:/);
    expect(JSX_SRC).toMatch(/CANNOT export \.mogrt/);
  });
});

// ---------------------------------------------------------------------------
// 5. ExtendScript danger scanner
// ---------------------------------------------------------------------------
describe('aftereffects ExtendScript danger scanner', () => {
  it('allows bounded loops and project/comp mutation', () => {
    expect(scanJsx('for (var i = 0; i < 10; i++) { app.project.activeItem.layers[i].enabled = false; }').allowed).toBe(true);
    expect(scanJsx('var c = app.project.items.addComp("X", 1920, 1080, 1, 5, 30);').allowed).toBe(true);
    expect(scanJsx('app.project.save();').allowed).toBe(true);
  });

  it('blocks every dangerous construct with an exact reason', () => {
    const blocked = [
      ['app.quit()', /quit/],
      ['app.exit()', /quit/],
      ['var f = new File("/tmp/a.mov"); f.remove();', /remove/],
      ['new File("/tmp/a.mov").remove();', /remove/],
      ['system.callSystem("rm -rf /");', /callSystem/],
      ['$.evalFile("/tmp/evil.jsx");', /evalFile/],
      ['new File("/tmp/x.exe").execute();', /execute/],
      ['eval("app.project");', /eval/],
      ['while (true) {}', /Infinite/],
      ['for (;;) {}', /Infinite/],
    ];
    for (const [code, reason] of blocked) {
      const res = scanJsx(code);
      expect(res.allowed, `should block: ${code}`).toBe(false);
      expect(res.reason).toMatch(reason);
    }
  });

  it('rejects empty input and exposes the AE-specific pattern ids', () => {
    expect(scanJsx('').allowed).toBe(false);
    const ids = BLOCKED_PATTERNS.map((p) => p.id);
    expect(ids).toContain('eval-file');
    expect(ids).toContain('file-execute');
    expect(ids).toContain('app-quit');
    expect(ids).toContain('call-system');
  });
});

// ---------------------------------------------------------------------------
// 6. MCP tools (mocked relay client)
// ---------------------------------------------------------------------------
const EXPECTED_TOOL_NAMES = [
  'aftereffects_ping',
  'aftereffects_get_project_info',
  'aftereffects_list_comps',
  'aftereffects_get_comp_info',
  'aftereffects_create_comp',
  'aftereffects_create_text_comp',
  'aftereffects_add_text_layer',
  'aftereffects_set_layer_property',
  'aftereffects_set_layer_timing',
  'aftereffects_import_media',
  'aftereffects_place_footage',
  'aftereffects_queue_render',
  'aftereffects_render_queue_status',
  'aftereffects_render_queue',
  'aftereffects_execute_jsx',
];

function fakeRelayClient({ execImpl } = {}) {
  const sent = [];
  return {
    sent,
    exec: async (jsx, opts) => {
      sent.push({ jsx, opts });
      if (execImpl) return execImpl(jsx, opts);
      return JSON.stringify({ ok: true });
    },
    ping: async () => ({ busy: false, version: '24.5.0', state: 'ready' }),
  };
}

function toolByName(relay, name) {
  return createAfterEffectsTools(relay).find((t) => t.name === name);
}

function envelopeText(result) {
  return JSON.parse(result.content[0].text);
}

describe('aftereffects MCP tools', () => {
  it('registerPluginTools registers exactly the 15 expected tool names', () => {
    const names = [];
    const fakeServer = { registerTool: (name) => names.push(name) };
    registerPluginTools(fakeServer, fakeRelayClient());
    expect(names).toEqual(EXPECTED_TOOL_NAMES);
  });

  it('exports registerPluginTools from the manifest-declared module', async () => {
    const mod = await import('../plugins/aftereffects/mcp/aftereffects-tools.js');
    expect(typeof mod[manifest.mcp.registerExport]).toBe('function');
  });

  it('ping reports hostId aftereffects and the relay pong version', async () => {
    const res = await toolByName(fakeRelayClient(), 'aftereffects_ping').handler();
    expect(envelopeText(res)).toMatchObject({ ok: true, hostId: 'aftereffects', connected: true, version: '24.5.0' });
  });

  it('get_comp_info sends a __dropai.getCompInfo call and returns the parsed envelope', async () => {
    const relay = fakeRelayClient({ execImpl: async () => JSON.stringify({ ok: true, name: 'Main', layers: [] }) });
    const res = await toolByName(relay, 'aftereffects_get_comp_info').handler({ compName: 'Main' });
    expect(envelopeText(res)).toMatchObject({ ok: true, name: 'Main' });
    expect(relay.sent[0].jsx).toBe('__dropai.getCompInfo("Main")');
    expect(relay.sent[0].opts.engine).toBe('extendscript');
  });

  it('create_text_comp serialises text+timing into one createTextComp call', async () => {
    const relay = fakeRelayClient({ execImpl: async () => JSON.stringify({ ok: true, comp: { name: 'Kinetic' } }) });
    await toolByName(relay, 'aftereffects_create_text_comp').handler({
      name: 'Kinetic', text: 'What if?', inPoint: 1, outPoint: 4.5,
      width: 1920, height: 1080, duration: 6, frameRate: 30, fontSize: 96, position: [960, 400],
    });
    expect(relay.sent[0].jsx).toContain('__dropai.createTextComp(');
    expect(relay.sent[0].jsx).toContain('What if?');
    expect(relay.sent[0].jsx).toContain('4.5');
  });

  it('queue_render passes a long timeout and the template through', async () => {
    const relay = fakeRelayClient({ execImpl: async () => JSON.stringify({ ok: true, comp: 'Main' }) });
    await toolByName(relay, 'aftereffects_queue_render').handler({
      compName: 'Main', outputPath: '/out/title.mov', outputModuleTemplate: 'ProRes 4444',
    });
    expect(relay.sent[0].opts.timeoutMs).toBe(300000);
    expect(relay.sent[0].jsx).toContain('ProRes 4444');
  });

  it('relay failures surface as { error } envelopes, not throws', async () => {
    const relay = fakeRelayClient({ execImpl: async () => { throw new Error('relay down'); } });
    const res = await toolByName(relay, 'aftereffects_list_comps').handler();
    expect(envelopeText(res).error).toMatch(/relay exec failed/);
  });

  it('execute_jsx blocks dangerous code before it is ever sent', async () => {
    const relay = fakeRelayClient();
    for (const code of ['app.quit()', 'eval("x")', '$.evalFile("/tmp/e.jsx")', 'system.callSystem("id")', 'while (true) {}']) {
      const res = await toolByName(relay, 'aftereffects_execute_jsx').handler({ code });
      expect(envelopeText(res).error).toMatch(/blocked by ExtendScript danger scan/);
    }
    expect(relay.sent).toHaveLength(0);
  });

  it('execute_jsx sends scanned-clean code and truncates long results', async () => {
    const relay = fakeRelayClient({ execImpl: async () => JSON.stringify({ ok: true, result: 'x'.repeat(9000) }) });
    const res = await toolByName(relay, 'aftereffects_execute_jsx').handler({ code: 'app.project.items.length' });
    expect(relay.sent).toHaveLength(1);
    expect(envelopeText(res).result).toMatch(/truncated at 8000 chars/);
  });

  it('jsx builders escape strings and render nulls/numbers/objects correctly', () => {
    expect(jsxEscape('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
    expect(jsxCall('getCompInfo', ['Main'])).toBe('__dropai.getCompInfo("Main")');
    expect(jsxCall('getCompInfo', [null])).toBe('__dropai.getCompInfo(null)');
    expect(jsxCall('setLayerProperty', [null, 'T1', 'Opacity', 55])).toBe('__dropai.setLayerProperty(null, "T1", "Opacity", 55)');
    expect(jsxCall('createTextComp', [{ name: 'K', text: 'Hi' }])).toContain('\\"name\\":\\"K\\"');
  });

  it('execJsx throws on invalid JSON and on contract { error } payloads', async () => {
    const bad = fakeRelayClient({ execImpl: async () => 'not-json' });
    await expect(execJsx(bad, '__dropai.ping()')).rejects.toThrow(/invalid JSON/);
    const errPayload = fakeRelayClient({ execImpl: async () => JSON.stringify({ error: 'No project' }) });
    await expect(execJsx(errPayload, '__dropai.ping()')).rejects.toThrow(/No project/);
  });

  it('render + queue descriptions state the .mogrt limit plainly; no mogrt tool exists', () => {
    const tools = createAfterEffectsTools(fakeRelayClient());
    expect(tools.some((t) => /mogrt/i.test(t.name))).toBe(false);
    const queue = tools.find((t) => t.name === 'aftereffects_queue_render');
    expect(queue.description).toMatch(/cannot export \.mogrt/);
    const textComp = tools.find((t) => t.name === 'aftereffects_create_text_comp');
    expect(textComp.description).toMatch(/cannot export \.mogrt/);
  });
});

// ---------------------------------------------------------------------------
// 7. Launcher wiring: CEP install for AE + shared-Library host union
// ---------------------------------------------------------------------------
describe('aftereffects launcher wiring', () => {
  const aePlugin = { manifest, dir: PLUGIN_DIR };

  it('resolves the AE panel source dir and the DropAIAfterEffects target dir', () => {
    expect(cepInstall.getPanelSourceDir({ plugin: aePlugin })).toBe(path.join(PLUGIN_DIR, 'cep'));
    const prev = process.env.APPDATA;
    process.env.APPDATA = 'C:\\Users\\ed\\AppData\\Roaming';
    try {
      expect(cepInstall.getPanelTargetDir('win32', 'DropAIAfterEffects')).toBe(
        path.join('C:\\Users\\ed\\AppData\\Roaming', 'Adobe', 'CEP', 'extensions', 'DropAIAfterEffects')
      );
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
    expect(cepInstall.getPanelTargetDir('darwin', 'DropAIAfterEffects')).toContain('DropAIAfterEffects');
  });

  it('copies the AE panel and stages jsx/ as an extra dir (the installed panel loads the contract)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-ae-'));
    try {
      const target = path.join(tmp, 'DropAIAfterEffects');
      const copy = cepInstall.copyPanelFiles(path.join(PLUGIN_DIR, 'cep'), target);
      expect(copy.ok).toBe(true);
      expect(fs.existsSync(path.join(target, 'CSXS', 'manifest.xml'))).toBe(true);
      const staged = cepInstall.stageExtraDirs(PLUGIN_DIR, target, manifest.cepPanel.extraDirs);
      expect(staged).toEqual([{ dir: 'jsx', ok: true }]);
      // The manifest ScriptPath resolves inside the installed panel.
      expect(fs.existsSync(path.join(target, 'jsx', 'aftereffects-lib.jsx'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects an install for a plugin with no cepPanel section', async () => {
    const res = await cepInstall.installCepPanel({
      platform: 'win32',
      plugin: { manifest: { id: 'broken' }, dir: '/x' },
    });
    expect(res.ok).toBe(false);
  });

  it('unions shared-media hosts across premiere + animate + aftereffects; mogrt stays premiere-only', () => {
    const byType = (hosts) => ({ compatibleHosts: hosts });
    const plugins = [
      { manifest: { assetTypes: [
        { type: 'mogrt', compatibleHosts: ['premiere'] },
        { type: 'music', compatibleHosts: ['premiere', 'animate'] },
        { type: 'broll', compatibleHosts: ['premiere', 'animate'] },
        { type: 'images', compatibleHosts: ['premiere', 'animate'] },
      ] } },
      { manifest: { assetTypes: [
        { type: 'music', compatibleHosts: ['premiere', 'animate', 'aftereffects'] },
        { type: 'broll', compatibleHosts: ['premiere', 'animate', 'aftereffects'] },
        { type: 'images', compatibleHosts: ['premiere', 'animate', 'aftereffects'] },
        { type: 'ae-comp', compatibleHosts: ['aftereffects'] },
      ] } },
    ];
    // deriveAssetHosts unions across the plugin list; the AE declarations
    // are what add 'aftereffects' to the shared types.
    expect(deriveAssetHosts('music', plugins)).toEqual(['premiere', 'animate', 'aftereffects']);
    expect(deriveAssetHosts('broll', plugins)).toEqual(['premiere', 'animate', 'aftereffects']);
    expect(deriveAssetHosts('ae-comp', plugins)).toEqual(['aftereffects']);
    expect(deriveAssetHosts('mogrt', plugins)).toEqual(['premiere']);
    expect(byType).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 8. Relay host-aware routing: an 'aftereffects' panel is never swallowed
//    by Premiere-first routing (the old firstPremierePanel regression).
// ---------------------------------------------------------------------------
const RELAY_PORT = 13050;
let relayProc;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForPort(port, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.on('connect', () => { sock.destroy(); resolve(); });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`port ${port} never opened`));
        else setTimeout(tryOnce, 100);
      });
    };
    tryOnce();
  });
}

function startFakePanel({ hostId = 'premiere', version = '25.1' } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${RELAY_PORT}`);
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.type === 'ping') {
      ws.send(JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: false, version, hostId }));
    } else if (m.type === 'exec') {
      if ((m.hostId || 'premiere') !== hostId) return; // not for this panel
      ws.send(JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: `echo-${hostId}:${m.jsx}` }));
    }
  });
  return ws;
}

const onceOpen = (ws) => new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

describe('aftereffects relay routing', () => {
  beforeAll(async () => {
    let errOut = '';
    relayProc = spawn('node', ['packages/relay/index.js'], {
      env: { ...process.env, DORK_PREMIERE_RELAY_PORT: String(RELAY_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    relayProc.stderr.on('data', (d) => { errOut += d.toString(); });
    const died = new Promise((_, reject) => {
      relayProc.on('exit', (code) => reject(new Error(`relay exited (code ${code}): ${errOut.trim().slice(-400)}`)));
    });
    await Promise.race([waitForPort(RELAY_PORT), died]);
  }, 30000);

  afterAll(() => { relayProc?.kill('SIGTERM'); });

  it('routes an aftereffects exec to the AE panel even when Premiere connected first', async () => {
    const premiere = startFakePanel({ hostId: 'premiere', version: '25.1' });
    const ae = startFakePanel({ hostId: 'aftereffects', version: '24.5' });
    await Promise.all([onceOpen(premiere), onceOpen(ae)]);
    await sleep(700);
    const client = createRelayClient({ port: RELAY_PORT });
    await client.connect();
    try {
      await expect(client.exec('app.version')).resolves.toBe('echo-premiere:app.version');
      await expect(client.exec('__dropai.ping()', { hostId: 'aftereffects' })).resolves.toBe(
        'echo-aftereffects:__dropai.ping()'
      );
      const aeClient = client.forHost('aftereffects');
      await expect(aeClient.exec('__dropai.listComps()')).resolves.toBe('echo-aftereffects:__dropai.listComps()');
      const pong = await aeClient.ping();
      expect(pong.hosts.aftereffects).toMatchObject({ connected: true, version: '24.5' });
      expect(pong.hosts.premiere).toMatchObject({ connected: true, version: '25.1' });
    } finally {
      await client.close();
      premiere.close();
      ae.close();
    }
  });

  it('errors an aftereffects exec when no AE panel is connected (and names the host)', async () => {
    const premiere = startFakePanel({ hostId: 'premiere' });
    await onceOpen(premiere);
    await sleep(700);
    const client = createRelayClient({ port: RELAY_PORT });
    await client.connect();
    try {
      await expect(client.exec('__dropai.ping()', { hostId: 'aftereffects' })).rejects.toThrow(
        /aftereffects-not-connected/
      );
    } finally {
      await client.close();
      premiere.close();
    }
  });
});
