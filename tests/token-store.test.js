// Drop AI — tests for the shared token primitives (@drop-ai/common/token),
// the TokenStore refactor, and getTokenFilePath().
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TOKEN_BYTES,
  TOKEN_RE,
  isValidToken,
  maskToken,
  readTokenFile,
  writeTokenFile,
  readOrCreateTokenFile,
} from '../packages/common/token.js';
import { getTokenFilePath, getDropAiDataDir } from '../packages/common/paths.js';
import { TokenStore } from '../packages/launcher/lib/token-store.js';

const goodToken = () => crypto.randomBytes(TOKEN_BYTES).toString('hex');

let tmpDir;
let savedEnv;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-token-test-'));
  savedEnv = process.env.DORK_DROP_AI_TOKEN_FILE;
  delete process.env.DORK_DROP_AI_TOKEN_FILE;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DORK_DROP_AI_TOKEN_FILE;
  else process.env.DORK_DROP_AI_TOKEN_FILE = savedEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('isValidToken / maskToken', () => {
  it('accepts 64 lowercase hex chars', () => {
    expect(isValidToken(goodToken())).toBe(true);
    expect(TOKEN_RE.test(goodToken())).toBe(true);
  });

  it('rejects garbage', () => {
    for (const bad of [null, undefined, 42, '', 'xyz', 'A'.repeat(64), '0'.repeat(63), '0'.repeat(65)]) {
      expect(isValidToken(bad)).toBe(false);
    }
  });

  it('masks first4…last2 and never throws', () => {
    const t = goodToken();
    expect(maskToken(t)).toBe(`${t.slice(0, 4)}…${t.slice(-2)}`);
    expect(maskToken('garbage')).toBe('••••••••');
    expect(maskToken(null)).toBe('••••••••');
  });
});

describe('writeTokenFile / readTokenFile', () => {
  it('round-trips a token with mode 0600', () => {
    const file = path.join(tmpDir, 'sub', 'drop-ai-token.json');
    const t = goodToken();
    writeTokenFile(file, t);
    expect(readTokenFile(file)).toBe(t);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('refuses to write an invalid token', () => {
    expect(() => writeTokenFile(path.join(tmpDir, 't.json'), 'nope')).toThrow(/invalid token/);
  });

  it('returns null for missing, corrupt, or invalid files', () => {
    expect(readTokenFile(path.join(tmpDir, 'missing.json'))).toBeNull();
    const corrupt = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(corrupt, 'not json{{');
    expect(readTokenFile(corrupt)).toBeNull();
    const invalid = path.join(tmpDir, 'invalid.json');
    fs.writeFileSync(invalid, JSON.stringify({ token: 'short' }));
    expect(readTokenFile(invalid)).toBeNull();
  });
});

describe('readOrCreateTokenFile', () => {
  it('mints a fresh valid token on first run and reuses it afterwards', () => {
    const file = path.join(tmpDir, 'drop-ai-token.json');
    const first = readOrCreateTokenFile(file);
    expect(isValidToken(first)).toBe(true);
    expect(readOrCreateTokenFile(file)).toBe(first);
  });

  it('replaces a corrupt file with a fresh token', () => {
    const file = path.join(tmpDir, 'drop-ai-token.json');
    fs.writeFileSync(file, 'garbage{{{');
    const fresh = readOrCreateTokenFile(file);
    expect(isValidToken(fresh)).toBe(true);
    expect(readTokenFile(file)).toBe(fresh);
  });
});

describe('getTokenFilePath', () => {
  it('honors the DORK_DROP_AI_TOKEN_FILE override', () => {
    process.env.DORK_DROP_AI_TOKEN_FILE = '/custom/place/token.json';
    expect(getTokenFilePath()).toBe('/custom/place/token.json');
  });

  it('defaults to <dataDir>/drop-ai-token.json', () => {
    expect(getTokenFilePath()).toBe(path.join(getDropAiDataDir(), 'drop-ai-token.json'));
  });

  it('is a pure function of the environment', () => {
    const a = getTokenFilePath();
    const b = getTokenFilePath();
    expect(a).toBe(b);
  });
});

describe('TokenStore (refactored onto @drop-ai/common/token)', () => {
  it('getOrCreate mints a 0600 token file and reuses it', () => {
    const store = new TokenStore(tmpDir);
    const first = store.getOrCreate();
    expect(isValidToken(first)).toBe(true);
    expect(fs.statSync(store.filePath).mode & 0o777).toBe(0o600);
    expect(store.getOrCreate()).toBe(first);
  });

  it('rotate changes the token and keeps the file valid', () => {
    const store = new TokenStore(tmpDir);
    const before = store.getOrCreate();
    const after = store.rotate();
    expect(isValidToken(after)).toBe(true);
    expect(after).not.toBe(before);
    expect(readTokenFile(store.filePath)).toBe(after);
  });

  it('getMasked never reveals the token', () => {
    const store = new TokenStore(tmpDir);
    const masked = store.getMasked();
    expect(masked).not.toContain(store.getOrCreate());
    expect(masked).toBe(maskToken(store.getOrCreate()));
  });

  it('recovers from a corrupt file with a fresh token', () => {
    const store = new TokenStore(tmpDir);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(store.filePath, '{{{broken');
    const fresh = store.getOrCreate();
    expect(isValidToken(fresh)).toBe(true);
  });

  it('isValidToken delegates to the shared implementation', () => {
    const store = new TokenStore(tmpDir);
    expect(store.isValidToken(goodToken())).toBe(true);
    expect(store.isValidToken('nope')).toBe(false);
  });
});
