// Drop AI — tests for launcher plugin integration (chunk E).
// Copyright by Dork Industry.
//
// Pure functions only: per-plugin CEP installer path resolution, the
// asset-types -> hosts derivation, and the plugin IPC payload helpers.
// (Electron main/renderer are not unit-tested here.)
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cepInstall from '../packages/launcher/lib/cep-install.js';
import { deriveAssetHosts } from '../packages/launcher/lib/library-client.js';
import {
  resolvePluginDirs,
  legacyPremierePlugin,
  pluginListPayload,
  hostIds,
  findPlugin,
} from '../packages/launcher/lib/plugins.js';

const premierePlugin = {
  manifest: {
    id: 'premiere',
    name: 'Premiere Pro',
    version: '3.0.0',
    hostId: 'premiere',
    cepPanel: { dir: 'cep', extensionId: 'com.dorkindustry.dropai.premiere', dirName: 'DropAI' },
    assetTypes: [
      { type: 'mogrt', label: '.mogrt titles', compatibleHosts: ['premiere'] },
      { type: 'music', label: 'Music', compatibleHosts: ['premiere', 'animate'] },
    ],
  },
  dir: '/x/plugins/premiere',
  builtin: true,
};

const animatePlugin = {
  manifest: {
    id: 'animate',
    name: 'Adobe Animate',
    version: '3.0.0',
    hostId: 'animate',
    cepPanel: { dir: 'cep', extensionId: 'com.dorkindustry.dropai.animate', dirName: 'DropAIAnimate' },
    assetTypes: [
      { type: 'music', label: 'Music', compatibleHosts: ['animate'] },
      { type: 'symbol', label: 'Symbols', compatibleHosts: ['animate'] },
    ],
  },
  dir: '/x/plugins/animate',
  builtin: true,
};

describe('per-plugin CEP installer paths', () => {
  it('resolves the source dir from the plugin dir + manifest cepPanel.dir', () => {
    expect(cepInstall.getPanelSourceDir({ plugin: premierePlugin }))
      .toBe(path.join('/x/plugins/premiere', 'cep'));
    expect(cepInstall.getPanelSourceDir({ plugin: animatePlugin }))
      .toBe(path.join('/x/plugins/animate', 'cep'));
  });

  it('falls back to the dev plugin layout when the plugin has no dir', () => {
    const noDir = { manifest: { ...animatePlugin.manifest } };
    expect(cepInstall.getPanelSourceDir({ plugin: noDir, isPackaged: false, dirname: '/x/packages/launcher/lib' }))
      .toBe(path.resolve('/x/packages/launcher/lib', '..', '..', '..', 'plugins', 'animate', 'cep'));
  });

  it('falls back to the packaged plugin layout when the plugin has no dir', () => {
    const noDir = { manifest: { ...animatePlugin.manifest } };
    expect(cepInstall.getPanelSourceDir({ plugin: noDir, isPackaged: true, resourcesPath: '/res' }))
      .toBe(path.join('/res', 'app', 'plugins', 'animate', 'cep'));
  });

  it('targets the manifest dirName per plugin', () => {
    const prev = process.env.APPDATA;
    process.env.APPDATA = 'C:\\Users\\ed\\AppData\\Roaming';
    try {
      expect(cepInstall.getPanelTargetDir('win32', 'DropAIAnimate'))
        .toBe(path.join('C:\\Users\\ed\\AppData\\Roaming', 'Adobe', 'CEP', 'extensions', 'DropAIAnimate'));
      expect(cepInstall.getPanelTargetDir('win32', 'DropAI'))
        .toBe(path.join('C:\\Users\\ed\\AppData\\Roaming', 'Adobe', 'CEP', 'extensions', 'DropAI'));
      // Bare call keeps the Premiere default.
      expect(cepInstall.getPanelTargetDir('win32'))
        .toBe(path.join('C:\\Users\\ed\\AppData\\Roaming', 'Adobe', 'CEP', 'extensions', 'DropAI'));
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
    expect(cepInstall.getPanelTargetDir('darwin', 'DropAIAnimate'))
      .toBe(path.join(os.homedir(), 'Library', 'Application Support', 'Adobe', 'CEP', 'extensions', 'DropAIAnimate'));
  });

  it('bare install keeps the Premiere defaults (plugins/premiere/cep, DropAI)', () => {
    const src = cepInstall.getPanelSourceDir({ isPackaged: false, dirname: '/x/packages/launcher/lib' });
    expect(src.endsWith(path.join('plugins', 'premiere', 'cep'))).toBe(true);
    const prev = process.env.APPDATA;
    process.env.APPDATA = 'C:\\Users\\ed\\AppData\\Roaming';
    try {
      expect(cepInstall.getPanelTargetDir('win32')).toContain('DropAI');
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
  });

  it('refuses a plugin install when the manifest has no cepPanel section', async () => {
    const res = await cepInstall.installCepPanel({
      platform: 'darwin',
      plugin: { manifest: { id: 'broken', hostId: 'broken' }, dir: '/x/plugins/broken' },
    });
    expect(res.ok).toBe(false);
    expect(res.steps[0].name).toBe('manifest');
  });

  it('reports per-plugin status against the manifest dirName', async () => {
    const prev = process.env.APPDATA;
    process.env.APPDATA = 'C:\\nonexistent\\appdata';
    try {
      const res = await cepInstall.getCepPanelStatus({ plugin: animatePlugin, platform: 'win32' });
      expect(res.installed).toBe(false);
      expect(res.targetDir).toBe(
        path.join('C:\\nonexistent\\appdata', 'Adobe', 'CEP', 'extensions', 'DropAIAnimate'),
      );
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
  });
});

describe('deriveAssetHosts', () => {
  it('unions compatibleHosts across plugins for a shared asset type', () => {
    expect(deriveAssetHosts('music', [premierePlugin, animatePlugin]))
      .toEqual(['premiere', 'animate']);
  });

  it('returns the single host for a plugin-only type', () => {
    expect(deriveAssetHosts('mogrt', [premierePlugin, animatePlugin])).toEqual(['premiere']);
    expect(deriveAssetHosts('symbol', [premierePlugin, animatePlugin])).toEqual(['animate']);
  });

  it('defaults unknown types to premiere for backward compatibility', () => {
    expect(deriveAssetHosts('weird-type', [premierePlugin])).toEqual(['premiere']);
    expect(deriveAssetHosts('lut', [])).toEqual(['premiere']);
    expect(deriveAssetHosts(undefined, [premierePlugin])).toEqual(['premiere']);
  });

  it('matches asset types case-insensitively', () => {
    expect(deriveAssetHosts('MOGRT', [premierePlugin])).toEqual(['premiere']);
  });
});

describe('plugin IPC payload helpers', () => {
  it('shapes dropai:listPlugins payloads', () => {
    expect(pluginListPayload([premierePlugin, animatePlugin])).toEqual([
      { id: 'premiere', name: 'Premiere Pro', version: '3.0.0', hostId: 'premiere', builtin: true, installed: true },
      { id: 'animate', name: 'Adobe Animate', version: '3.0.0', hostId: 'animate', builtin: true, installed: true },
    ]);
  });

  it('handles an empty plugin list', () => {
    expect(pluginListPayload([])).toEqual([]);
    expect(pluginListPayload(null)).toEqual([]);
  });

  it('hostIds dedupes in discovery order', () => {
    expect(hostIds([premierePlugin, animatePlugin, premierePlugin])).toEqual(['premiere', 'animate']);
    expect(hostIds([])).toEqual([]);
  });

  it('findPlugin locates by manifest id', () => {
    expect(findPlugin([premierePlugin, animatePlugin], 'animate')).toBe(animatePlugin);
    expect(findPlugin([premierePlugin], 'missing')).toBeNull();
  });

  it('resolvePluginDirs follows the dev/packaged layout', () => {
    expect(resolvePluginDirs({ isPackaged: false, repoRoot: '/repo', dataDir: '/data' }))
      .toEqual({ builtinDir: path.join('/repo', 'plugins'), userDir: path.join('/data', 'plugins') });
    expect(resolvePluginDirs({ isPackaged: true, resourcesPath: '/res', dataDir: '/data' }))
      .toEqual({ builtinDir: path.join('/res', 'app', 'plugins'), userDir: path.join('/data', 'plugins') });
  });

  it('legacyPremierePlugin keeps the Premiere identity and DropAI target', () => {
    const p = legacyPremierePlugin({ repoRoot: '/repo', isPackaged: false });
    expect(p.manifest.id).toBe('premiere');
    expect(p.manifest.hostId).toBe('premiere');
    expect(p.manifest.cepPanel.dirName).toBe('DropAI');
    expect(p.builtin).toBe(true);
    expect(cepInstall.getPanelSourceDir({ plugin: p, isPackaged: false, dirname: '/x/packages/launcher/lib' }))
      .toBe(path.resolve('/repo', 'plugins', 'premiere', 'cep'));
  });
});

describe('stageExtraDirs', () => {
  it('stages a plugin-root dir into the install target', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-extra-'));
    const target = path.join(root, 'target');
    fs.mkdirSync(path.join(root, 'jsx'), { recursive: true });
    fs.writeFileSync(path.join(root, 'jsx', 'lib.jsx'), '// test');
    const staged = cepInstall.stageExtraDirs(root, target, ['jsx']);
    expect(staged).toEqual([{ dir: 'jsx', ok: true }]);
    expect(fs.readFileSync(path.join(target, 'jsx', 'lib.jsx'), 'utf8')).toBe('// test');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects traversal and missing dirs without throwing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-extra-'));
    const staged = cepInstall.stageExtraDirs(root, path.join(root, 't'), ['../evil', 'nope']);
    expect(staged.every((s) => s.ok === false)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('returns [] for empty input', () => {
    expect(cepInstall.stageExtraDirs('/x', '/y', [])).toEqual([]);
    expect(cepInstall.stageExtraDirs('/x', '/y')).toEqual([]);
  });
});
