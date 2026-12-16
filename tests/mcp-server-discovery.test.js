// Drop AI — mcp-server plugin discovery tests.
//
// Covers two real bugs found during the 3.0.0 verification:
//   1. The mcp-server computed its built-in plugin dir with a fixed depth
//      (`<entry>/../../plugins`), which resolves to
//      `<resources>/app/node_modules/plugins` in the PACKAGED app — so the
//      shipped build discovered ZERO built-in plugins and Claude Desktop
//      lost every Premiere/Animate tool. resolveBuiltinPluginDir (in
//      @drop-ai/plugin-host) detects the packaged layout by directory
//      existence instead.
//   2. The mcp-server never passed a userDir to discoverPlugins, so plugins
//      installed through the launcher's Plugin Manager never had their MCP
//      tools registered. Boot now discovers `<dataDir>/plugins` too.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverPlugins,
  resolveBuiltinPluginDir,
  validateManifest,
} from '@drop-ai/plugin-host';

const REPO_ROOT = path.resolve('packages', 'mcp-server', '..', '..');

function writeUserPlugin(userDir, id) {
  const base = JSON.parse(fs.readFileSync('plugins/animate/plugin.json', 'utf8'));
  const manifest = {
    ...base,
    id,
    name: `Test ${id}`,
    hostId: id,
    builtin: false,
    mcp: { module: 'mcp/index.js', registerExport: 'registerPluginTools' },
    integrity: { sha256: {} },
  };
  const dir = path.join(userDir, id);
  fs.mkdirSync(path.join(dir, 'mcp'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'mcp', 'index.js'),
    `export function registerPluginTools(server) {\n` +
      `  server.registerTool('testplug_ping', { description: 'test', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));\n` +
      `}\n`
  );
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
  return dir;
}

describe('resolveBuiltinPluginDir', () => {
  it('resolves the dev layout from the real mcp-server entry', () => {
    const entryDir = path.resolve('packages/mcp-server');
    expect(resolveBuiltinPluginDir(entryDir)).toBe(path.join(REPO_ROOT, 'plugins'));
  });

  it('resolves the packaged layout (<resources>/app/plugins) by existence', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
    try {
      const packagedPlugins = path.join(tmp, 'app', 'plugins');
      const entryDir = path.join(tmp, 'app', 'node_modules', '@drop-ai', 'mcp-server');
      fs.mkdirSync(packagedPlugins, { recursive: true });
      fs.mkdirSync(entryDir, { recursive: true });
      expect(resolveBuiltinPluginDir(entryDir)).toBe(packagedPlugins);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers the packaged candidate when both exist', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
    try {
      const packagedPlugins = path.join(tmp, 'app', 'plugins');
      const entryDir = path.join(tmp, 'app', 'node_modules', '@drop-ai', 'mcp-server');
      fs.mkdirSync(packagedPlugins, { recursive: true });
      fs.mkdirSync(entryDir, { recursive: true });
      // A decoy dev-layout dir must NOT win over the packaged one.
      fs.mkdirSync(path.join(tmp, 'plugins'), { recursive: true });
      expect(resolveBuiltinPluginDir(entryDir)).toBe(packagedPlugins);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to the dev candidate when neither exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
    try {
      const entryDir = path.join(tmp, 'node_modules', '@drop-ai', 'mcp-server');
      fs.mkdirSync(entryDir, { recursive: true });
      expect(resolveBuiltinPluginDir(entryDir)).toBe(
        path.resolve(entryDir, '..', '..', 'plugins')
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('user plugin discovery (plugin-host level)', () => {
  it('discovers a user-installed plugin as builtin=false', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'userplug-'));
    try {
      const userDir = path.join(tmp, 'plugins');
      writeUserPlugin(userDir, 'testplug');
      const found = discoverPlugins({
        builtinDir: path.join(REPO_ROOT, 'plugins'),
        userDir,
      });
      const ids = found.map((p) => p.manifest.id);
      expect(ids).toContain('premiere');
      expect(ids).toContain('animate');
      expect(ids).toContain('testplug');
      const user = found.find((p) => p.manifest.id === 'testplug');
      expect(user.builtin).toBe(false);
      expect(validateManifest(user.manifest).ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a missing userDir is tolerated', () => {
    const found = discoverPlugins({
      builtinDir: path.join(REPO_ROOT, 'plugins'),
      userDir: path.join(os.tmpdir(), `no-such-dir-${Date.now()}`),
    });
    expect(found.map((p) => p.manifest.id)).toContain('premiere');
  });
});

describe('mcp-server boot registers user plugin tools', () => {
  let tmp;
  let serverProc;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvplug-'));
    const userDir = path.join(tmp, 'DropAI', 'plugins');
    writeUserPlugin(userDir, 'testplug');
  }, 30000);

  afterAll(() => {
    serverProc?.kill('SIGTERM');
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('discovers <dataDir>/plugins and registers the user plugin tools', async () => {
    const stderr = [];
    serverProc = spawn('node', ['packages/mcp-server/index.js'], {
      env: {
        ...process.env,
        DORK_DROP_AI_DATA_DIR: path.join(tmp, 'DropAI'),
        DORK_PREMIERE_RELAY_PORT: '13999', // nothing listens; client retries quietly
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stderr.on('data', (d) => stderr.push(d.toString()));
    const sawRegistration = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 45000);
      const onData = (d) => {
        const s = d.toString();
        if (s.includes('plugin "testplug" tools registered')) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      serverProc.stderr.on('data', onData);
    });
    expect(sawRegistration).toBe(true);
    expect(stderr.join('')).toContain('plugin "premiere" tools registered');
    expect(stderr.join('')).toContain('plugin "animate" tools registered');
  }, 60000);
});
