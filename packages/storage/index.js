// Drop AI — @drop-ai/storage public surface.
// Copyright by Dork Industry.
//
// Storage-backend abstraction for asset files. Local disk is always the
// default backend (zero behavior change when Drive is not configured);
// Google Drive is an opt-in backend: the catalog stores Drive file IDs +
// metadata, and files are downloaded on demand with progress, cached
// locally, then handed to the existing place pipeline.

export { LocalBackend, GoogleDriveBackend, DriveError, nodeHttpRequest, readBodyText, readBodyJson, DRIVE_API_BASE, DRIVE_TOKEN_URL, DRIVE_READONLY_SCOPE } from './backends.js';
export { createStorageManager, isRemoteAsset, STORAGE_CACHE_ROOT } from './manager.js';
export {
  STORAGE_BACKENDS,
  loadStorageConfig,
  writeStorageConfig,
  isStorageConfigError,
  storageConfigPath,
} from './config.js';
export { watchAssetFetchRequests } from './fetch-bridge.js';
