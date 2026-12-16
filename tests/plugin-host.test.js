// Drop AI — tests for @drop-ai/plugin-host (Chunk A of the plugin architecture).
// Copyright by Dork Industry.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  validateManifest,
  discoverPlugins,
  getPluginDirs,
  verifyIntegrity,
  installPluginFile,
  uninstallPlugin,
  createToolRegistry,
} from '../packages/plugin-host/src/index.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/** A fully valid manifest; overrides replace top-level fields. */
function validManifest(overrides = {}) {
  return {
    manifestVersion: 1,
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '1.2.3',
    hostApp: 'Test Host',
    hostId: 'testhost',
    jsEngine: 'jsfl',
    builtin: false,
    cepPanel: { dir: 'cep', extensionId: 'com.example.test', dirName: 'TestExt' },
    mcp: { module: 'mcp/index.js', registerExport: 'registerPluginTools' },
    ui: { sectionTitle: 'Test', tabs: [{ id: 'overview', title: 'Overview' }] },
    assetTypes: [{ type: 'music', label: 'Music', compatibleHosts: ['testhost', 'other-host'] }],
    description: 'A test plugin',
    minHostVersion: '1.0',
    ...overrides,
  };
}

/** Minimal manifest: only the required fields. */
function minimalManifest() {
  const m = validManifest();
  delete m.description;
  delete m.minHostVersion;
  delete m.ui.tabs;
  return m;
}

function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function crc32Table() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const CRC_TABLE = crc32Table();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build a minimal but spec-valid zip archive (local headers + central
 * directory + EOCD). Entries: { name, data, method: 'store'|'deflate'|number }.
 * A numeric method writes a raw method id (for unsupported-method tests).
 */
function makeZip(entries) {
  const fileChunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    const methodName = e.method || 'store';
    const method = typeof methodName === 'number' ? methodName : methodName === 'deflate' ? 8 : 0;
    const raw = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameBuf = Buffer.from(e.name, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x800, 6); // UTF-8 names
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc32(data), 14);
    lfh.writeUInt32LE(raw.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    const localOffset = offset;
    fileChunks.push(lfh, nameBuf, raw);
    offset += lfh.length + nameBuf.length + raw.length;

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc32(data), 16);
    cdh.writeUInt32LE(raw.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(localOffset, 42);
    central.push(cdh, nameBuf);
  }
  const cdBuf = Buffer.concat(central);
  const cdStart = offset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06050b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...fileChunks, cdBuf, eocd]);
}

/**
 * Build a `.dropai-plugin` zip buffer for a manifest + file set.
 * The integrity table is computed from the ORIGINAL file bytes; pass
 * `tamperFiles` to ship different bytes than the table covers.
 */
function buildPluginZip({
  files = { 'mcp/index.js': 'export function registerPluginTools() {}' },
  tamperFiles = {},
  manifestOverrides = {},
  rawManifest = null,
  methods = {},
  includeSelfHash = false,
} = {}) {
  const manifest = rawManifest ?? validManifest(manifestOverrides);
  const finalFiles = {};
  for (const [name, content] of Object.entries(files)) {
    finalFiles[name] = tamperFiles[name] !== undefined ? tamperFiles[name] : content;
  }
  const table = {};
  for (const [name, content] of Object.entries(files)) {
    table[name] = sha256hex(Buffer.from(String(content)));
  }
  const manifestWithIntegrity = { ...manifest, integrity: { sha256: table } };
  if (includeSelfHash) {
    // Self-hash convention: sha256 over the canonical JSON with the
    // self-entry blanked (the manifest cannot contain its own final hash).
    const probe = JSON.parse(JSON.stringify(manifestWithIntegrity));
    probe.integrity.sha256['plugin.json'] = '';
    manifestWithIntegrity.integrity.sha256['plugin.json'] = sha256hex(
      Buffer.from(JSON.stringify(probe))
    );
  }
  const manifestJson = rawManifest ? JSON.stringify(rawManifest) : JSON.stringify(manifestWithIntegrity);
  const entries = [{ name: 'plugin.json', data: manifestJson, method: methods['plugin.json'] || 'deflate' }];
  for (const [name, content] of Object.entries(finalFiles)) {
    entries.push({ name, data: content, method: methods[name] || 'store' });
  }
  return { zipBuffer: makeZip(entries), manifest: manifestWithIntegrity };
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// validateManifest
// ---------------------------------------------------------------------------

describe('validateManifest', () => {
  it('accepts a fully-populated valid manifest', () => {
    const { ok, errors } = validateManifest(validManifest());
    expect(ok).toBe(true);
    expect(errors).toEqual([]);
  });

  it('accepts a minimal manifest with only required fields', () => {
    const { ok, errors } = validateManifest(minimalManifest());
    expect(ok).toBe(true);
    expect(errors).toEqual([]);
  });

  it('accepts extendscript as jsEngine and prerelease versions', () => {
    const { ok } = validateManifest(validManifest({ jsEngine: 'extendscript', version: '3.0.0-beta.1' }));
    expect(ok).toBe(true);
  });

  it('ignores unknown extra fields (additive schema)', () => {
    const { ok, errors } = validateManifest(validManifest({ futureField: { nested: true } }));
    expect(ok).toBe(true);
    expect(errors).toEqual([]);
  });

  it.each([null, undefined, 'nope', 42, []])('rejects non-object input %p', (input) => {
    const { ok, errors } = validateManifest(input);
    expect(ok).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('requires every required field', () => {
    const required = [
      'manifestVersion', 'id', 'name', 'version', 'hostApp', 'hostId',
      'jsEngine', 'builtin', 'cepPanel', 'mcp', 'ui', 'assetTypes',
    ];
    for (const field of required) {
      const m = validManifest();
      delete m[field];
      const { ok, errors } = validateManifest(m);
      expect(ok).toBe(false);
      expect(errors.some((e) => e.startsWith(`${field}:`))).toBe(true);
    }
  });

  it('does not require the optional fields', () => {
    const m = validManifest();
    delete m.description;
    delete m.minHostVersion;
    delete m.ui.tabs;
    delete m.integrity;
    expect(validateManifest(m).ok).toBe(true);
  });

  it('rejects manifestVersion other than 1', () => {
    for (const v of [0, 2, '1', null]) {
      const { ok, errors } = validateManifest(validManifest({ manifestVersion: v }));
      expect(ok).toBe(false);
      expect(errors.some((e) => e.startsWith('manifestVersion:'))).toBe(true);
    }
  });

  it.each(['A', 'a', 'UPPER', 'has space', 'under_score', 'a-very-long-plugin-id-that-exceeds-thirtytwo', 'dot.name'])(
    'rejects bad id %p',
    (id) => {
      const { ok, errors } = validateManifest(validManifest({ id }));
      expect(ok).toBe(false);
      expect(errors.some((e) => e.startsWith('id:'))).toBe(true);
    }
  );

  it.each(['1.2', 'v1.2.3', '1.2.3.4', '1.2.x', '', 123])('rejects bad version %p', (version) => {
    const { ok, errors } = validateManifest(validManifest({ version }));
    expect(ok).toBe(false);
    expect(errors.some((e) => e.startsWith('version:'))).toBe(true);
  });

  it('rejects an unknown jsEngine', () => {
    const { ok, errors } = validateManifest(validManifest({ jsEngine: 'lua' }));
    expect(ok).toBe(false);
    expect(errors.some((e) => e.startsWith('jsEngine:'))).toBe(true);
  });

  it('rejects a non-boolean builtin', () => {
    const { ok } = validateManifest(validManifest({ builtin: 'yes' }));
    expect(ok).toBe(false);
  });

  it('rejects cepPanel missing dirName', () => {
    const { ok, errors } = validateManifest(
      validManifest({ cepPanel: { dir: 'cep', extensionId: 'com.example.test' } })
    );
    expect(ok).toBe(false);
    expect(errors.some((e) => e.startsWith('cepPanel.dirName:'))).toBe(true);
  });

  it('rejects mcp missing registerExport', () => {
    const { ok, errors } = validateManifest(validManifest({ mcp: { module: 'mcp/index.js' } }));
    expect(ok).toBe(false);
    expect(errors.some((e) => e.startsWith('mcp.registerExport:'))).toBe(true);
  });

  it('validates ui.tabs entries', () => {
    expect(validateManifest(validManifest({ ui: { sectionTitle: 'T', tabs: 'nope' } })).ok).toBe(false);
    const bad = validateManifest(validManifest({ ui: { sectionTitle: 'T', tabs: [{ id: 'x' }] } }));
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes('ui.tabs[0].title'))).toBe(true);
    expect(validateManifest(validManifest({ ui: { sectionTitle: 'T', tabs: [] } })).ok).toBe(true);
  });

  it('rejects bad compatibleHosts entries', () => {
    const m = validManifest({
      assetTypes: [{ type: 'mogrt', label: '.mogrt', compatibleHosts: ['premiere', 'BAD HOST'] }],
    });
    const { ok, errors } = validateManifest(m);
    expect(ok).toBe(false);
    expect(errors.some((e) => e.includes('compatibleHosts[1]'))).toBe(true);
  });

  it('rejects assetTypes entries missing type/label/compatibleHosts', () => {
    expect(validateManifest(validManifest({ assetTypes: [{ label: 'L', compatibleHosts: [] }] })).ok).toBe(false);
    expect(validateManifest(validManifest({ assetTypes: 'nope' })).ok).toBe(false);
  });

  it('rejects malformed integrity blocks', () => {
    expect(validateManifest(validManifest({ integrity: { sha256: 'nope' } })).ok).toBe(false);
    expect(validateManifest(validManifest({ integrity: {} })).ok).toBe(false);
    const bad = validateManifest(
      validManifest({ integrity: { sha256: { 'mcp/index.js': 'not-hex' } } })
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes('integrity.sha256'))).toBe(true);
  });

  it('accepts a well-formed integrity block', () => {
    const digest = 'a'.repeat(64);
    expect(
      validateManifest(validManifest({ integrity: { sha256: { 'mcp/index.js': digest } } })).ok
    ).toBe(true);
  });

  it('collects multiple errors at once', () => {
    const { ok, errors } = validateManifest({ manifestVersion: 2, id: 'BAD ID' });
    expect(ok).toBe(false);
    expect(errors.length).toBeGreaterThan(2);
  });
});

// ---------------------------------------------------------------------------
// getPluginDirs
// ---------------------------------------------------------------------------

describe('getPluginDirs', () => {
  it('resolves dev dirs under the repo root', () => {
    const dirs = getPluginDirs({ isPackaged: false, repoRoot: '/repo', dataDir: '/data' });
    expect(dirs.builtinDir).toBe(path.join('/repo', 'plugins'));
    expect(dirs.userDir).toBe(path.join('/data', 'plugins'));
  });

  it('resolves packaged dirs under resourcesPath', () => {
    const dirs = getPluginDirs({ isPackaged: true, resourcesPath: '/res', dataDir: '/data' });
    expect(dirs.builtinDir).toBe(path.join('/res', 'app', 'plugins'));
    expect(dirs.userDir).toBe(path.join('/data', 'plugins'));
  });

  it('throws on missing required options', () => {
    expect(() => getPluginDirs({ isPackaged: false, dataDir: '/d' })).toThrow(TypeError);
    expect(() => getPluginDirs({ isPackaged: true, dataDir: '/d' })).toThrow(TypeError);
    expect(() => getPluginDirs({ isPackaged: false, repoRoot: '/r' })).toThrow(TypeError);
    expect(() => getPluginDirs({})).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// discoverPlugins
// ---------------------------------------------------------------------------

describe('discoverPlugins', () => {
  it('discovers builtin and user plugins with correct flags', () => {
    const tmp = mkTmp('discover-');
    try {
      const builtinDir = path.join(tmp, 'builtin');
      const userDir = path.join(tmp, 'user');
      fs.mkdirSync(path.join(builtinDir, 'premiere'), { recursive: true });
      fs.mkdirSync(path.join(userDir, 'animate'), { recursive: true });
      fs.writeFileSync(
        path.join(builtinDir, 'premiere', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'premiere', builtin: true }))
      );
      fs.writeFileSync(
        path.join(userDir, 'animate', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'animate', builtin: false }))
      );

      const found = discoverPlugins({ builtinDir, userDir });
      expect(found).toHaveLength(2);
      expect(found[0]).toMatchObject({ builtin: true, dir: path.join(builtinDir, 'premiere') });
      expect(found[0].manifest.id).toBe('premiere');
      expect(found[1]).toMatchObject({ builtin: false, dir: path.join(userDir, 'animate') });
      expect(found[1].manifest.id).toBe('animate');
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips directories with missing, unparsable, or invalid manifests', () => {
    const tmp = mkTmp('discover-bad-');
    try {
      const userDir = path.join(tmp, 'user');
      fs.mkdirSync(path.join(userDir, 'no-manifest'), { recursive: true });
      fs.mkdirSync(path.join(userDir, 'bad-json'), { recursive: true });
      fs.mkdirSync(path.join(userDir, 'bad-schema'), { recursive: true });
      fs.mkdirSync(path.join(userDir, 'good'), { recursive: true });
      fs.writeFileSync(path.join(userDir, 'bad-json', 'plugin.json'), '{not json');
      fs.writeFileSync(path.join(userDir, 'bad-schema', 'plugin.json'), JSON.stringify({ id: 'x' }));
      fs.writeFileSync(
        path.join(userDir, 'good', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'good' }))
      );

      const found = discoverPlugins({ userDir });
      expect(found).toHaveLength(1);
      expect(found[0].manifest.id).toBe('good');
      expect(console.warn).toHaveBeenCalledTimes(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns an empty array for missing roots and never throws', () => {
    expect(discoverPlugins({})).toEqual([]);
    expect(discoverPlugins({ builtinDir: '/no/such/dir', userDir: '/no/such/dir2' })).toEqual([]);
  });

  it('lets the built-in win on id conflict', () => {
    const tmp = mkTmp('discover-conflict-');
    try {
      const builtinDir = path.join(tmp, 'builtin');
      const userDir = path.join(tmp, 'user');
      fs.mkdirSync(path.join(builtinDir, 'dup'), { recursive: true });
      fs.mkdirSync(path.join(userDir, 'dup'), { recursive: true });
      fs.writeFileSync(
        path.join(builtinDir, 'dup', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'dup', builtin: true, version: '2.0.0' }))
      );
      fs.writeFileSync(
        path.join(userDir, 'dup', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'dup', builtin: false, version: '1.0.0' }))
      );

      const found = discoverPlugins({ builtinDir, userDir });
      expect(found).toHaveLength(1);
      expect(found[0].builtin).toBe(true);
      expect(found[0].manifest.version).toBe('2.0.0');
      expect(console.warn).toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('warns when the manifest builtin flag disagrees with the location', () => {
    const tmp = mkTmp('discover-flag-');
    try {
      const userDir = path.join(tmp, 'user');
      fs.mkdirSync(path.join(userDir, 'sneaky'), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, 'sneaky', 'plugin.json'),
        JSON.stringify(validManifest({ id: 'sneaky', builtin: true }))
      );
      const found = discoverPlugins({ userDir });
      expect(found).toHaveLength(1);
      expect(found[0].builtin).toBe(false); // location decides
      expect(console.warn).toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// verifyIntegrity
// ---------------------------------------------------------------------------

describe('verifyIntegrity', () => {
  it('passes when every listed file matches', () => {
    const tmp = mkTmp('integrity-');
    try {
      const content = Buffer.from('tool code');
      fs.mkdirSync(path.join(tmp, 'mcp'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'mcp', 'index.js'), content);
      const manifest = validManifest({
        integrity: { sha256: { 'mcp/index.js': sha256hex(content) } },
      });
      const res = verifyIntegrity(tmp, manifest);
      expect(res).toMatchObject({ ok: true, mismatches: [], unverified: false });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports hash mismatches with expected and actual digests', () => {
    const tmp = mkTmp('integrity-tamper-');
    try {
      fs.writeFileSync(path.join(tmp, 'a.js'), 'tampered');
      const manifest = validManifest({
        integrity: { sha256: { 'a.js': sha256hex(Buffer.from('original')) } },
      });
      const res = verifyIntegrity(tmp, manifest);
      expect(res.ok).toBe(false);
      expect(res.mismatches).toHaveLength(1);
      expect(res.mismatches[0]).toMatchObject({ path: 'a.js', reason: 'hash-mismatch' });
      expect(res.mismatches[0].actual).toBe(sha256hex(Buffer.from('tampered')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports missing files', () => {
    const tmp = mkTmp('integrity-missing-');
    try {
      const manifest = validManifest({
        integrity: { sha256: { 'gone.js': 'b'.repeat(64) } },
      });
      const res = verifyIntegrity(tmp, manifest);
      expect(res.ok).toBe(false);
      expect(res.mismatches).toEqual([{ path: 'gone.js', reason: 'missing' }]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns unverified when the manifest has no integrity block', () => {
    const res = verifyIntegrity('/whatever', validManifest());
    expect(res).toEqual({ ok: true, mismatches: [], unverified: true });
  });

  it('rejects unsafe paths in the integrity map', () => {
    const tmp = mkTmp('integrity-unsafe-');
    try {
      const manifest = validManifest({
        integrity: { sha256: { '../evil.js': 'c'.repeat(64), '/abs.js': 'c'.repeat(64) } },
      });
      const res = verifyIntegrity(tmp, manifest);
      expect(res.ok).toBe(false);
      expect(res.mismatches.every((m) => m.reason === 'unsafe-path')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /**
   * Builder-side procedure for the plugin.json self-entry: the manifest
   * cannot contain its own final hash, so the entry is sha256 over the
   * canonical JSON serialization with the self-entry blanked.
   */
  function manifestWithSelfHash(manifest, extraTable = {}) {
    const m = JSON.parse(JSON.stringify(manifest));
    m.integrity = { sha256: { ...extraTable } };
    const probe = JSON.parse(JSON.stringify(m));
    probe.integrity.sha256['plugin.json'] = '';
    m.integrity.sha256['plugin.json'] = sha256hex(Buffer.from(JSON.stringify(probe)));
    return m;
  }

  it('verifies the plugin.json self-entry per the self-hash convention', () => {
    const tmp = mkTmp('integrity-self-');
    try {
      const code = Buffer.from('tool code');
      fs.mkdirSync(path.join(tmp, 'mcp'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'mcp', 'index.js'), code);
      const manifest = manifestWithSelfHash(validManifest(), {
        'mcp/index.js': sha256hex(code),
      });
      // Formatting on disk must not matter: the hash is over canonical JSON.
      fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify(manifest, null, 2));
      const res = verifyIntegrity(tmp, manifest);
      expect(res).toMatchObject({ ok: true, mismatches: [] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects tampering with plugin.json via the self-entry', () => {
    const tmp = mkTmp('integrity-self-tamper-');
    try {
      const manifest = manifestWithSelfHash(validManifest());
      const tampered = { ...manifest, name: 'Evil Rename' };
      fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify(tampered));
      const res = verifyIntegrity(tmp, manifest);
      expect(res.ok).toBe(false);
      expect(res.mismatches).toHaveLength(1);
      expect(res.mismatches[0]).toMatchObject({ path: 'plugin.json', reason: 'hash-mismatch' });
      expect(res.mismatches[0].expected).toBe(manifest.integrity.sha256['plugin.json']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports unparseable when a listed plugin.json is corrupt', () => {
    const tmp = mkTmp('integrity-self-corrupt-');
    try {
      const manifest = manifestWithSelfHash(validManifest());
      fs.writeFileSync(path.join(tmp, 'plugin.json'), '{corrupt');
      const res = verifyIntegrity(tmp, manifest);
      expect(res.ok).toBe(false);
      expect(res.mismatches).toEqual([{ path: 'plugin.json', reason: 'unparseable' }]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// installPluginFile / uninstallPlugin
// ---------------------------------------------------------------------------

describe('installPluginFile', () => {
  it('installs a valid plugin zip with stored and deflated entries', () => {
    const tmp = mkTmp('install-');
    try {
      const userDir = path.join(tmp, 'plugins');
      const { zipBuffer, manifest } = buildPluginZip({
        manifestOverrides: { id: 'my-plugin' },
        files: {
          'mcp/index.js': 'export function registerPluginTools() {}',
          'cep/index.html': '<html>panel</html>',
        },
        methods: { 'mcp/index.js': 'deflate', 'cep/index.html': 'store' },
      });
      const zipPath = path.join(tmp, 'my-plugin-1.2.3.dropai-plugin');
      fs.writeFileSync(zipPath, zipBuffer);

      const res = installPluginFile(zipPath, userDir);
      expect(res.ok).toBe(true);
      expect(res.manifest.id).toBe('my-plugin');

      const target = path.join(userDir, 'my-plugin');
      expect(fs.readFileSync(path.join(target, 'mcp', 'index.js'), 'utf8')).toBe(
        'export function registerPluginTools() {}'
      );
      expect(fs.readFileSync(path.join(target, 'cep', 'index.html'), 'utf8')).toBe(
        '<html>panel</html>'
      );
      const installedManifest = JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'));
      expect(installedManifest.id).toBe('my-plugin');

      // The installed plugin is discoverable and passes integrity.
      const found = discoverPlugins({ userDir });
      expect(found.map((p) => p.manifest.id)).toContain('my-plugin');
      expect(verifyIntegrity(target, installedManifest).ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('installs a plugin zip whose integrity map carries the plugin.json self-entry', () => {
    const tmp = mkTmp('install-self-');
    try {
      const userDir = path.join(tmp, 'plugins');
      const { zipBuffer, manifest } = buildPluginZip({
        manifestOverrides: { id: 'self-hash-plugin' },
        includeSelfHash: true,
      });
      const zipPath = path.join(tmp, 'self-hash-plugin-1.2.3.dropai-plugin');
      fs.writeFileSync(zipPath, zipBuffer);

      const res = installPluginFile(zipPath, userDir);
      expect(res.ok).toBe(true);
      const installed = JSON.parse(
        fs.readFileSync(path.join(userDir, 'self-hash-plugin', 'plugin.json'), 'utf8')
      );
      expect(verifyIntegrity(path.join(userDir, 'self-hash-plugin'), installed).ok).toBe(true);
      expect(installed.integrity.sha256['plugin.json']).toBe(
        manifest.integrity.sha256['plugin.json']
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to install over an existing plugin id', () => {
    const tmp = mkTmp('install-dup-');
    try {
      const userDir = path.join(tmp, 'plugins');
      const { zipBuffer } = buildPluginZip({ manifestOverrides: { id: 'dup-plugin' } });
      const zipPath = path.join(tmp, 'dup-plugin-1.2.3.dropai-plugin');
      fs.writeFileSync(zipPath, zipBuffer);
      expect(installPluginFile(zipPath, userDir).ok).toBe(true);
      const second = installPluginFile(zipPath, userDir);
      expect(second.ok).toBe(false);
      expect(second.error).toMatch(/already installed/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects a missing file and a non-zip file', () => {
    const tmp = mkTmp('install-notzip-');
    try {
      const notZip = path.join(tmp, 'x.txt');
      fs.writeFileSync(notZip, 'definitely not a zip');
      const r1 = installPluginFile(notZip, path.join(tmp, 'plugins'));
      expect(r1.ok).toBe(false);
      expect(r1.error).toMatch(/invalid plugin file/);
      const r2 = installPluginFile(path.join(tmp, 'missing.zip'), path.join(tmp, 'plugins'));
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/not found/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects a zip without plugin.json at the root', () => {
    const tmp = mkTmp('install-noroot-');
    try {
      const zipPath = path.join(tmp, 'p.dropai-plugin');
      fs.writeFileSync(
        zipPath,
        makeZip([{ name: 'sub/plugin.json', data: JSON.stringify(validManifest()) }])
      );
      const res = installPluginFile(zipPath, path.join(tmp, 'plugins'));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/plugin\.json not found at zip root/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects a zip with an invalid manifest and unparsable plugin.json', () => {
    const tmp = mkTmp('install-badmanifest-');
    try {
      const bad = path.join(tmp, 'bad.dropai-plugin');
      fs.writeFileSync(bad, makeZip([{ name: 'plugin.json', data: JSON.stringify({ id: 'x' }) }]));
      const r1 = installPluginFile(bad, path.join(tmp, 'plugins'));
      expect(r1.ok).toBe(false);
      expect(r1.error).toMatch(/invalid manifest/);

      const notJson = path.join(tmp, 'notjson.dropai-plugin');
      fs.writeFileSync(notJson, makeZip([{ name: 'plugin.json', data: '{oops' }]));
      const r2 = installPluginFile(notJson, path.join(tmp, 'plugins2'));
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/not valid JSON/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails closed on integrity mismatch and leaves nothing behind', () => {
    const tmp = mkTmp('install-tamper-');
    try {
      const userDir = path.join(tmp, 'plugins');
      const { zipBuffer } = buildPluginZip({
        manifestOverrides: { id: 'tampered' },
        files: { 'mcp/index.js': 'original code' },
        tamperFiles: { 'mcp/index.js': 'tampered code' },
      });
      const zipPath = path.join(tmp, 'tampered-1.2.3.dropai-plugin');
      fs.writeFileSync(zipPath, zipBuffer);

      const res = installPluginFile(zipPath, userDir);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/integrity check failed/);
      expect(fs.existsSync(path.join(userDir, 'tampered'))).toBe(false);
      // No staging directory may survive a failed install.
      const leftovers = fs.existsSync(userDir) ? fs.readdirSync(userDir) : [];
      expect(leftovers).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks zip-slip entries', () => {
    const tmp = mkTmp('install-slip-');
    try {
      const zipPath = path.join(tmp, 'evil.dropai-plugin');
      fs.writeFileSync(
        zipPath,
        makeZip([
          { name: 'plugin.json', data: JSON.stringify(validManifest({ id: 'evil' })) },
          { name: '../../evil.txt', data: 'pwned' },
        ])
      );
      const res = installPluginFile(zipPath, path.join(tmp, 'plugins'));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/unsafe|invalid plugin file/);
      expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects unsupported compression methods', () => {
    const tmp = mkTmp('install-method-');
    try {
      const zipPath = path.join(tmp, 'm.dropai-plugin');
      fs.writeFileSync(
        zipPath,
        makeZip([
          { name: 'plugin.json', data: JSON.stringify(validManifest({ id: 'm' })) },
          { name: 'weird.bin', data: 'x', method: 99 },
        ])
      );
      const res = installPluginFile(zipPath, path.join(tmp, 'plugins'));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/unsupported compression method/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects entries that fail CRC validation', () => {
    const tmp = mkTmp('install-crc-');
    try {
      const buf = makeZip([
        { name: 'plugin.json', data: JSON.stringify(validManifest({ id: 'c' })), method: 'store' },
        { name: 'data.bin', data: 'hello world', method: 'store' },
      ]);
      // Corrupt one byte of the stored payload ("hello world").
      const idx = buf.indexOf('hello world');
      expect(idx).toBeGreaterThan(-1);
      buf[idx] ^= 0xff;
      const zipPath = path.join(tmp, 'c.dropai-plugin');
      fs.writeFileSync(zipPath, buf);
      const res = installPluginFile(zipPath, path.join(tmp, 'plugins'));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/CRC mismatch/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('uninstallPlugin', () => {
  it('uninstalls a user plugin installed via installPluginFile', () => {
    const tmp = mkTmp('uninstall-');
    try {
      const userDir = path.join(tmp, 'plugins');
      const { zipBuffer } = buildPluginZip({ manifestOverrides: { id: 'bye-plugin' } });
      const zipPath = path.join(tmp, 'bye-plugin-1.2.3.dropai-plugin');
      fs.writeFileSync(zipPath, zipBuffer);
      expect(installPluginFile(zipPath, userDir).ok).toBe(true);

      const res = uninstallPlugin('bye-plugin', userDir);
      expect(res).toEqual({ ok: true });
      expect(fs.existsSync(path.join(userDir, 'bye-plugin'))).toBe(false);
      expect(discoverPlugins({ userDir })).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to uninstall built-in plugins', () => {
    const res = uninstallPlugin('premiere', '/user/plugins', { isBuiltin: true });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/built-in/);
  });

  it('errors when the plugin is not installed', () => {
    const tmp = mkTmp('uninstall-missing-');
    try {
      const res = uninstallPlugin('ghost', path.join(tmp, 'plugins'));
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/not installed/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects invalid plugin ids', () => {
    for (const id of ['', '../escape', '/abs', 'HAS SPACE']) {
      const res = uninstallPlugin(id, '/user/plugins');
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/invalid plugin id/);
    }
  });
});

// ---------------------------------------------------------------------------
// createToolRegistry
// ---------------------------------------------------------------------------

describe('createToolRegistry', () => {
  it('registers and returns tools per host', () => {
    const registry = createToolRegistry();
    const premiereTools = [{ name: 'premiere_ping' }, { name: 'premiere_exec' }];
    const animateTools = [{ name: 'animate_ping' }];
    expect(registry.register('premiere', premiereTools)).toBe(2);
    expect(registry.register('animate', animateTools)).toBe(1);
    expect(registry.getTools('premiere')).toEqual(premiereTools);
    expect(registry.getTools('animate')).toEqual(animateTools);
    expect(registry.allHostIds()).toEqual(['premiere', 'animate']);
  });

  it('returns an empty array for unknown hosts', () => {
    expect(createToolRegistry().getTools('nope')).toEqual([]);
  });

  it('replaces the tool list on re-register', () => {
    const registry = createToolRegistry();
    registry.register('premiere', [{ name: 'a' }]);
    registry.register('premiere', [{ name: 'b' }, { name: 'c' }]);
    expect(registry.getTools('premiere')).toEqual([{ name: 'b' }, { name: 'c' }]);
    expect(registry.allHostIds()).toEqual(['premiere']);
  });

  it('returns copies so callers cannot mutate the registry', () => {
    const registry = createToolRegistry();
    registry.register('premiere', [{ name: 'a' }]);
    registry.getTools('premiere').push({ name: 'evil' });
    expect(registry.getTools('premiere')).toEqual([{ name: 'a' }]);
  });

  it('throws on invalid arguments', () => {
    const registry = createToolRegistry();
    expect(() => registry.register('', [])).toThrow(TypeError);
    expect(() => registry.register('x', 'nope')).toThrow(TypeError);
    expect(() => registry.register('x', null)).toThrow(TypeError);
  });

  it('registries are independent', () => {
    const a = createToolRegistry();
    const b = createToolRegistry();
    a.register('premiere', [{ name: 'a' }]);
    expect(b.allHostIds()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Public API surface (also exercises the node_modules symlink)
// ---------------------------------------------------------------------------

describe('@drop-ai/plugin-host public API', () => {
  it('resolves the linked package and exposes the contract API', async () => {
    const api = await import('@drop-ai/plugin-host');
    for (const name of [
      'validateManifest',
      'discoverPlugins',
      'getPluginDirs',
      'verifyIntegrity',
      'installPluginFile',
      'uninstallPlugin',
      'createToolRegistry',
    ]) {
      expect(typeof api[name], name).toBe('function');
    }
    // Spot-check that the linked copy behaves identically.
    expect(api.validateManifest(validManifest()).ok).toBe(true);
    expect(api.createToolRegistry().allHostIds()).toEqual([]);
  });
});
