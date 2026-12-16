// Tests for detectCuaDriver (packages/launcher/lib/cua-driver-process.js).
// Plain node:test, fully injected fs/env/platform — no real driver, no
// real install touched. Order under test (2026-10-24): bundled → env →
// PATH → %LOCALAPPDATA%\Programs\Cua (Windows only) → not found.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectCuaDriver, findDriverBinary } from './cua-driver-process.js';

const BUNDLED = '/res/cua-driver/cua-driver';
const BUNDLED_EXE = 'C:\\res\\cua-driver\\cua-driver.exe';
const ENV_PATH = '/custom/cua-driver';
const PATH_HIT = '/usr/local/bin/cua-driver';
const LOCALAPPDATA_HIT = 'C:\\Users\\dorkt\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe';

const exists = (present) => (p) => present.has(p);

describe('detectCuaDriver order', () => {
  it('prefers bundled over env, PATH, and per-user install', () => {
    const found = detectCuaDriver({
      exists: exists(new Set([BUNDLED, ENV_PATH, PATH_HIT])),
      env: { CUA_DRIVER_PATH: ENV_PATH, PATH: `/usr/local/bin:${'/other'}` },
      resourcesPath: '/res',
      platform: 'linux',
    });
    assert.deepEqual(found, { found: true, path: BUNDLED, source: 'bundled' });
  });

  it('falls through env → PATH in order', () => {
    const byEnv = detectCuaDriver({
      exists: exists(new Set([ENV_PATH, PATH_HIT])),
      env: { CUA_DRIVER_PATH: ENV_PATH, PATH: '/usr/local/bin' },
      resourcesPath: '/res',
      platform: 'linux',
    });
    assert.deepEqual(byEnv, { found: true, path: ENV_PATH, source: 'env' });
    const byPath = detectCuaDriver({
      exists: exists(new Set([PATH_HIT])),
      env: { PATH: '/usr/local/bin' },
      resourcesPath: '/res',
      platform: 'linux',
    });
    assert.deepEqual(byPath, { found: true, path: PATH_HIT, source: 'path' });
  });

  it('finds the official per-user install on Windows (LOCALAPPDATA, then USERPROFILE fallback)', () => {
    const byLocal = detectCuaDriver({
      exists: exists(new Set([LOCALAPPDATA_HIT])),
      env: { LOCALAPPDATA: 'C:\\Users\\dorkt\\AppData\\Local', PATH: '' },
      resourcesPath: null,
      platform: 'win32',
    });
    assert.deepEqual(byLocal, { found: true, path: LOCALAPPDATA_HIT, source: 'localappdata' });
    const byProfile = detectCuaDriver({
      exists: exists(new Set([LOCALAPPDATA_HIT])),
      env: { USERPROFILE: 'C:\\Users\\dorkt', PATH: '' },
      resourcesPath: null,
      platform: 'win32',
    });
    assert.deepEqual(byProfile, { found: true, path: LOCALAPPDATA_HIT, source: 'localappdata' });
    // Per-user location is Windows-only: ignored on Linux.
    const linux = detectCuaDriver({
      exists: exists(new Set([LOCALAPPDATA_HIT])),
      env: { LOCALAPPDATA: 'C:\\Users\\dorkt\\AppData\\Local', PATH: '' },
      resourcesPath: null,
      platform: 'linux',
    });
    assert.deepEqual(linux, { found: false, path: null, source: 'none' });
  });

  it('reports not-found honestly and findDriverBinary mirrors it', () => {
    const opts = { exists: exists(new Set()), env: { PATH: '' }, resourcesPath: null, platform: 'win32' };
    assert.deepEqual(detectCuaDriver(opts), { found: false, path: null, source: 'none' });
    assert.equal(findDriverBinary(opts), null);
    assert.equal(
      findDriverBinary({ exists: exists(new Set([BUNDLED_EXE])), env: {}, resourcesPath: 'C:\\res', platform: 'win32' }),
      BUNDLED_EXE,
    );
  });

  it('tolerates existsSync throwing (keeps scanning)', () => {
    const found = detectCuaDriver({
      exists: (p) => {
        if (p === BUNDLED) throw new Error('stat boom');
        return p === PATH_HIT;
      },
      env: { PATH: '/usr/local/bin' },
      resourcesPath: '/res',
      platform: 'linux',
    });
    assert.deepEqual(found, { found: true, path: PATH_HIT, source: 'path' });
  });
});
