// Tests for packages/launcher/lib/premiere-detector.js (Premiere + After
// Effects detection, Track 1d). Plain node:test, pure fs probing with an
// injected existsSync — no real installs touched.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPremiere,
  detectAfterEffects,
  detectHost,
  parseRegSzValues,
  CUA_HOSTS,
} from './premiere-detector.js';

const exists = (present) => (p) => present.has(p);

describe('host detection', () => {
  it('detects Premiere newest-first and reports not-found honestly', () => {
    const found = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set(['C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe'])),
    });
    assert.deepEqual(found, {
      found: true,
      path: 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe',
      version: '2024',
    });
    assert.deepEqual(
      detectPremiere({ platform: 'win32', existsSync: exists(new Set()), readRegistry: () => [] }),
      { found: false, path: null, version: null },
    );
  });

  it('detects Premiere 2026 (Windows + macOS) newest-first', () => {
    const found = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set([
        'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Adobe Premiere Pro.exe',
        'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe',
      ])),
    });
    assert.equal(found.found, true);
    assert.equal(found.version, '2026');
    assert.equal(found.path, 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe');
    const mac = detectPremiere({
      platform: 'darwin',
      existsSync: exists(new Set(['/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app'])),
    });
    assert.equal(mac.version, '2026');
    const ae = detectAfterEffects({
      platform: 'win32',
      existsSync: exists(new Set([
        'C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files\\AfterFX.exe',
      ])),
    });
    assert.equal(ae.version, '2026');
  });

  it('honours env-aware Program Files roots (Creative Cloud custom drive)', () => {
    const found = detectPremiere({
      platform: 'win32',
      env: { ProgramFiles: 'D:\\Programs' },
      existsSync: exists(new Set(['D:\\Programs\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe'])),
    });
    assert.equal(found.found, true);
    assert.equal(found.path, 'D:\\Programs\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe');
  });

  it('falls back to the Windows registry when fs candidates miss', () => {
    // Registry dir is deliberately non-standard (D:\Custom) so the fs
    // candidates miss and only the registry path can produce the hit.
    const found = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set([
        'D:\\Custom\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe',
      ])),
      readRegistry: () => ['D:\\Custom\\Adobe Premiere Pro 2026'],
    });
    assert.equal(found.found, true);
    assert.equal(found.version, '2026');
    // Registry is NOT consulted when an fs candidate already hit.
    const fsHit = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set([
        'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Adobe Premiere Pro.exe',
      ])),
      readRegistry: () => { throw new Error('registry must not be read after an fs hit'); },
    });
    assert.equal(fsHit.version, '2025');
    // A registry value that already names the exe is used as-is.
    const direct = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set([
        'D:\\Custom\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe',
      ])),
      readRegistry: () => ['D:\\Custom\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe'],
    });
    assert.equal(direct.found, true);
    // Registry failures and non-path values degrade to not-found, never throw.
    const miss = detectPremiere({
      platform: 'win32',
      existsSync: exists(new Set()),
      readRegistry: () => { throw new Error('reg missing'); },
    });
    assert.equal(miss.found, false);
  });

  it('parses reg query REG_SZ / REG_EXPAND_SZ values', () => {
    const out = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Adobe\\Premiere Pro',
      '    InstallDir    REG_SZ    C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026',
      '    DataDir    REG_EXPAND_SZ    %ProgramFiles%\\Adobe\\Shared',
      '    Empty    REG_SZ    ',
      '    Wrong    REG_DWORD    0x1',
    ].join('\r\n');
    assert.deepEqual(parseRegSzValues(out, { ProgramFiles: 'C:\\Program Files' }), [
      'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026',
      'C:\\Program Files\\Adobe\\Shared',
    ]);
  });

  it('detects After Effects under Support Files (AfterFX.exe), newest-first', () => {
    const found = detectAfterEffects({
      platform: 'win32',
      existsSync: exists(new Set([
        'C:\\Program Files\\Adobe\\Adobe After Effects 2025\\Support Files\\AfterFX.exe',
        'C:\\Program Files\\Adobe\\Adobe After Effects 2024\\Support Files\\AfterFX.exe',
      ])),
    });
    assert.equal(found.found, true);
    assert.equal(found.version, '2025');
    assert.equal(found.path, 'C:\\Program Files\\Adobe\\Adobe After Effects 2025\\Support Files\\AfterFX.exe');
    const older = detectAfterEffects({
      platform: 'win32',
      existsSync: exists(new Set(['C:\\Program Files\\Adobe\\Adobe After Effects 2023\\Support Files\\AfterFX.exe'])),
    });
    assert.equal(older.version, '2023');
  });

  it('detectHost dispatches by host id and throws on unknown hosts', () => {
    assert.deepEqual(CUA_HOSTS, ['premiere', 'aftereffects']);
    const ae = detectHost('aftereffects', {
      platform: 'win32',
      existsSync: exists(new Set(['C:\\Program Files\\Adobe\\Adobe After Effects 2024\\Support Files\\AfterFX.exe'])),
    });
    assert.equal(ae.host, 'aftereffects');
    assert.equal(ae.found, true);
    const pr = detectHost('premiere', { platform: 'win32', existsSync: exists(new Set()), readRegistry: () => [] });
    assert.equal(pr.host, 'premiere');
    assert.equal(pr.found, false);
    assert.throws(() => detectHost('photoshop'), /unknown CUA host/);
    assert.throws(() => detectHost(''), /unknown CUA host/);
  });

  it('unknown platforms detect nothing rather than guessing paths', () => {
    assert.equal(detectPremiere({ platform: 'linux', existsSync: () => true }).found, false);
    assert.equal(detectAfterEffects({ platform: 'linux', existsSync: () => true }).found, false);
  });
});
