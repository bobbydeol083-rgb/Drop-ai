// Drop AI — tests for the one-click CEP panel installer.
// Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cepInstall from '../packages/launcher/lib/cep-install.js';

describe('cep-install', () => {
  it('resolves the panel source dir in dev mode', () => {
    const dir = cepInstall.getPanelSourceDir({ isPackaged: false, dirname: '/x/packages/launcher/lib' });
    expect(dir).toBe(path.resolve('/x/packages/launcher/lib', '..', '..', '..', 'plugins', 'premiere', 'cep'));
  });

  it('resolves the panel source dir when packaged', () => {
    const dir = cepInstall.getPanelSourceDir({ isPackaged: true, resourcesPath: '/res' });
    expect(dir).toBe(path.join('/res', 'app', 'plugins', 'premiere', 'cep'));
  });

  it('resolves the Windows target dir under APPDATA', () => {
    const prev = process.env.APPDATA;
    process.env.APPDATA = 'C:\\Users\\ed\\AppData\\Roaming';
    try {
      const dir = cepInstall.getPanelTargetDir('win32');
      expect(dir).toBe(path.join('C:\\Users\\ed\\AppData\\Roaming', 'Adobe', 'CEP', 'extensions', 'DropAI'));
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
  });

  it('resolves the macOS target dir under the home library', () => {
    const dir = cepInstall.getPanelTargetDir('darwin');
    expect(dir).toBe(path.join(os.homedir(), 'Library', 'Application Support', 'Adobe', 'CEP', 'extensions', 'DropAI'));
  });

  it('returns null for unsupported platforms', () => {
    expect(cepInstall.getPanelTargetDir('linux')).toBeNull();
  });

  it('copies panel files and rejects a bad source dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cep-test-'));
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    fs.mkdirSync(path.join(src, 'CSXS'), { recursive: true });
    fs.writeFileSync(path.join(src, 'CSXS', 'manifest.xml'), '<xml/>');
    fs.writeFileSync(path.join(src, 'index.html'), '<html/>');

    const ok = cepInstall.copyPanelFiles(src, dst);
    expect(ok.ok).toBe(true);
    expect(fs.existsSync(path.join(dst, 'CSXS', 'manifest.xml'))).toBe(true);
    expect(fs.existsSync(path.join(dst, 'index.html'))).toBe(true);

    const bad = cepInstall.copyPanelFiles(path.join(tmp, 'nope'), path.join(tmp, 'dst2'));
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/not found/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses to install on Linux', async () => {
    const res = await cepInstall.installCepPanel({ platform: 'linux' });
    expect(res.ok).toBe(false);
  });

  it('covers Premiere 2021–2025+ with the CSXS key range', () => {
    // Pre-existing drift fixed 2026-10-24: cep-install.js already shipped
    // CSXS 14 + 15 (comment: "2021 → 2026+ (CEP 15)"); the test still
    // pinned the old 9–13 range. Expectation updated to match shipped code.
    expect(cepInstall.CSXS_VERSIONS).toEqual(['9', '10', '11', '12', '13', '14', '15']);
  });
});
