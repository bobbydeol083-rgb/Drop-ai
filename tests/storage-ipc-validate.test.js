// Drop AI — launcher IPC validation for remote (Drive) asset registration.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import {
  validateAssetAddArgs,
  validateAssetStorage,
} from '../packages/launcher/lib/validate.js';

describe('validateAssetStorage', () => {
  it('returns null when absent or local', () => {
    expect(validateAssetStorage(undefined)).toBeNull();
    expect(validateAssetStorage(null)).toBeNull();
    expect(validateAssetStorage({ backend: 'local' })).toBeNull();
    expect(validateAssetStorage({})).toBeNull();
  });

  it('normalizes a gdrive descriptor', () => {
    expect(
      validateAssetStorage({
        backend: 'gdrive',
        fileId: ' 1AbC123 ',
        fileName: 'clip.mp4',
        size: 42,
        mimeType: 'video/mp4',
      })
    ).toEqual({
      backend: 'gdrive',
      fileId: '1AbC123',
      fileName: 'clip.mp4',
      size: 42,
      mimeType: 'video/mp4',
    });
  });

  it('rejects unknown backends, missing fileId, bad size', () => {
    expect(() => validateAssetStorage({ backend: 's3', fileId: 'x' })).toThrow(/gdrive/);
    expect(() => validateAssetStorage({ backend: 'gdrive' })).toThrow(/fileId/);
    expect(() => validateAssetStorage({ backend: 'gdrive', fileId: 'x', size: -1 })).toThrow(/size/);
    expect(() => validateAssetStorage('gdrive')).toThrow(/must be an object/);
  });
});

describe('validateAssetAddArgs with storage', () => {
  it('passes a remote storage descriptor through', () => {
    const args = validateAssetAddArgs({
      type: 'broll',
      tags: 'aerial',
      storage: { backend: 'gdrive', fileId: '1AbC123', fileName: 'clip.mp4' },
    });
    expect(args.storage).toMatchObject({ backend: 'gdrive', fileId: '1AbC123' });
    expect(args.type).toBe('broll');
  });

  it('keeps local adds storage-free', () => {
    expect(validateAssetAddArgs({ type: 'lut' }).storage).toBeNull();
  });
});
