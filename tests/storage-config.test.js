// Drop AI — @drop-ai/storage config unit tests (no network).
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  STORAGE_BACKENDS,
  loadStorageConfig,
  writeStorageConfig,
  isStorageConfigError,
  storageConfigPath,
} from '../packages/storage/index.js';

let tmpDir;
const ENV_KEYS = [
  'DROP_AI_STORAGE_BACKEND',
  'DROP_AI_GDRIVE_CLIENT_ID',
  'DROP_AI_GDRIVE_CLIENT_SECRET',
  'DROP_AI_GDRIVE_REFRESH_TOKEN',
  'DORK_DROP_AI_DATA_DIR',
];
let savedEnv = {};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-storage-cfg-'));
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('loadStorageConfig', () => {
  it('defaults to the local backend with no config and no env', () => {
    const cfg = loadStorageConfig({ dataDir: tmpDir });
    expect(cfg.backend).toBe('local');
    expect(cfg.source).toBe('default');
    expect(STORAGE_BACKENDS).toContain('local');
    expect(STORAGE_BACKENDS).toContain('gdrive');
  });

  it('reads backend + gdrive credentials from storage.json', () => {
    writeStorageConfig(
      { dataDir: tmpDir },
      {
        backend: 'gdrive',
        gdrive: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' },
      }
    );
    const cfg = loadStorageConfig({ dataDir: tmpDir });
    expect(cfg.backend).toBe('gdrive');
    expect(cfg.source).toBe('file');
    expect(cfg.gdrive).toMatchObject({ clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' });
  });

  it('env vars override the config file per-field', () => {
    writeStorageConfig(
      { dataDir: tmpDir },
      { backend: 'local', gdrive: { clientId: 'file-cid', refreshToken: 'file-rtok' } }
    );
    process.env.DROP_AI_STORAGE_BACKEND = 'gdrive';
    process.env.DROP_AI_GDRIVE_CLIENT_ID = 'env-cid';
    const cfg = loadStorageConfig({ dataDir: tmpDir });
    expect(cfg.backend).toBe('gdrive');
    expect(cfg.source).toBe('env');
    expect(cfg.gdrive.clientId).toBe('env-cid');
    expect(cfg.gdrive.refreshToken).toBe('file-rtok'); // file value kept
  });

  it('throws a STORAGE_CONFIG error on unknown backend', () => {
    process.env.DROP_AI_STORAGE_BACKEND = 's3';
    let err = null;
    try {
      loadStorageConfig({ dataDir: tmpDir });
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(isStorageConfigError(err)).toBe(true);
    expect(err.message).toContain('s3');
  });

  it('throws a STORAGE_CONFIG error on malformed JSON', () => {
    const p = storageConfigPath(tmpDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{not json');
    expect(() => loadStorageConfig({ dataDir: tmpDir })).toThrowError(/not valid JSON/);
  });

  it('never leaks secret values in error messages', () => {
    process.env.DROP_AI_GDRIVE_REFRESH_TOKEN = 'super-secret-rtok-123';
    process.env.DROP_AI_STORAGE_BACKEND = 'bogus';
    let err = null;
    try {
      loadStorageConfig({ dataDir: tmpDir });
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err.message).not.toContain('super-secret-rtok-123');
  });
});

describe('writeStorageConfig', () => {
  it('writes 0600 and merges with existing keys', () => {
    const p = writeStorageConfig(
      { dataDir: tmpDir },
      { gdrive: { clientId: 'cid', refreshToken: 'rtok' } }
    );
    expect(p).toBe(storageConfigPath(tmpDir));
    const st = fs.statSync(p);
    if (process.platform !== 'win32') {
      expect(st.mode & 0o777).toBe(0o600);
    }
    writeStorageConfig({ dataDir: tmpDir }, { backend: 'gdrive', gdrive: { clientSecret: 'cs' } });
    const cfg = loadStorageConfig({ dataDir: tmpDir });
    expect(cfg.backend).toBe('gdrive');
    expect(cfg.gdrive).toMatchObject({ clientId: 'cid', clientSecret: 'cs', refreshToken: 'rtok' });
  });
});
