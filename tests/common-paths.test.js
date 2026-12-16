// Drop AI — unit tests for @drop-ai/common path utilities.
import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import {
  fromFileUri,
  expandHome,
  normalizePath,
  normalizePaths,
  toJsxPath,
} from '../packages/common/paths.js';

describe('fromFileUri', () => {
  it('converts file:// URIs', () => {
    expect(fromFileUri('file:///tmp/clip.mov')).toBe('/tmp/clip.mov');
  });
  it('passes non-URIs through', () => {
    expect(fromFileUri('/tmp/clip.mov')).toBe('/tmp/clip.mov');
    expect(fromFileUri('relative/clip.mov')).toBe('relative/clip.mov');
  });
});

describe('expandHome', () => {
  it('expands ~', () => {
    expect(expandHome('~/footage')).toBe(path.join(os.homedir(), 'footage'));
    expect(expandHome('~')).toBe(os.homedir());
  });
  it('leaves other paths alone', () => {
    expect(expandHome('/abs/path')).toBe('/abs/path');
  });
});

describe('normalizePath', () => {
  it('keeps absolute paths absolute', () => {
    expect(normalizePath('/tmp/a.mov')).toBe('/tmp/a.mov');
  });
  it('resolves relative paths against baseDir', () => {
    expect(normalizePath('a/b.mov', { baseDir: '/base' })).toBe('/base/a/b.mov');
  });
  it('strips surrounding quotes', () => {
    expect(normalizePath('"/tmp/a.mov"')).toBe('/tmp/a.mov');
    expect(normalizePath("'/tmp/a.mov'")).toBe('/tmp/a.mov');
  });
  it('handles file:// URIs and ~', () => {
    expect(normalizePath('file:///tmp/a.mov')).toBe('/tmp/a.mov');
    expect(normalizePath('~/a.mov')).toBe(path.join(os.homedir(), 'a.mov'));
  });
  it('normalizes dot segments', () => {
    expect(normalizePath('/tmp/../tmp/a.mov')).toBe('/tmp/a.mov');
  });
  it('throws on empty input', () => {
    expect(() => normalizePath('')).toThrow(/non-empty string/);
    expect(() => normalizePath('   ')).toThrow(/non-empty string/);
    expect(() => normalizePath(null)).toThrow(/non-empty string/);
  });
});

describe('normalizePaths', () => {
  it('maps arrays', () => {
    expect(normalizePaths(['/a.mov', '/b.mov'])).toEqual(['/a.mov', '/b.mov']);
  });
  it('throws on non-arrays', () => {
    expect(() => normalizePaths('/a.mov')).toThrow(/must be an array/);
  });
});

describe('toJsxPath', () => {
  it('produces forward-slash paths for ExtendScript', () => {
    const out = toJsxPath('/tmp/a.mov');
    expect(out).toBe('/tmp/a.mov');
    expect(out).not.toContain('\\');
  });
});
