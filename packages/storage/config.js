// Drop AI — storage configuration: which backend holds asset files.
// Copyright by Dork Industry.
//
// Config resolution order (later wins):
//   1. <dataDir>/storage/storage.json   (0600; written by scripts/gdrive-auth.js)
//   2. Environment variables:
//        DROP_AI_STORAGE_BACKEND            'local' (default) | 'gdrive'
//        DROP_AI_GDRIVE_CLIENT_ID
//        DROP_AI_GDRIVE_CLIENT_SECRET
//        DROP_AI_GDRIVE_REFRESH_TOKEN
//
// Secrets are never logged and never appear in error messages.

import fs from 'node:fs';
import path from 'node:path';
import * as dropAiCommon from '@drop-ai/common';

/** Backends the storage manager knows how to instantiate. */
export const STORAGE_BACKENDS = ['local', 'gdrive'];

/**
 * Resolve the data directory. Explicit `dataDir` wins; otherwise the
 * @drop-ai/common helper is used when available, falling back to
 * DORK_DROP_AI_DATA_DIR. Throws a clear error when neither is available.
 */
function resolveDataDir(explicit) {
  if (explicit) return path.resolve(explicit);
  if (typeof dropAiCommon.getDropAiDataDir === 'function') {
    return dropAiCommon.getDropAiDataDir();
  }
  const env = process.env.DORK_DROP_AI_DATA_DIR;
  if (env && env.trim().length > 0) return path.resolve(env.trim());
  throw storageConfigError(
    '@drop-ai/common does not export getDropAiDataDir() yet and DORK_DROP_AI_DATA_DIR is not set — ' +
      'pass an explicit dataDir to loadStorageConfig()'
  );
}

/** Mark an error as a storage-config error (never carries secret values). */
function storageConfigError(message) {
  return Object.assign(new Error(message), { code: 'STORAGE_CONFIG' });
}

/** True when the error was raised by storage configuration loading. */
export function isStorageConfigError(err) {
  return !!err && err.code === 'STORAGE_CONFIG';
}

/** Absolute path of the JSON storage config file for a data dir. */
export function storageConfigPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'storage', 'storage.json');
}

/** Read and parse the JSON config file; returns {} when it does not exist. */
function readConfigFile(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw storageConfigError(`cannot read storage config at ${configPath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw storageConfigError(`storage config at ${configPath} is not valid JSON: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw storageConfigError(`storage config at ${configPath} must be a JSON object`);
  }
  return parsed;
}

function asTrimmedString(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Load the storage configuration. Defaults to the local backend so every
 * existing behavior is unchanged when Drive is not configured.
 *
 * @param {{ dataDir?: string }} [opts]
 * @returns {{ backend: 'local'|'gdrive',
 *   gdrive: { clientId: string, clientSecret: string, refreshToken: string },
 *   configPath: string, source: 'file'|'env'|'default' }}
 */
export function loadStorageConfig({ dataDir } = {}) {
  const configPath = storageConfigPath(dataDir);
  const fileCfg = readConfigFile(configPath);
  const fileGdrive =
    fileCfg.gdrive && typeof fileCfg.gdrive === 'object' ? fileCfg.gdrive : {};

  const env = process.env;
  const backend = asTrimmedString(env.DROP_AI_STORAGE_BACKEND) ||
    asTrimmedString(fileCfg.backend) ||
    'local';
  if (!STORAGE_BACKENDS.includes(backend)) {
    throw storageConfigError(
      `unknown storage backend "${backend}" — expected one of: ${STORAGE_BACKENDS.join(', ')}`
    );
  }

  const gdrive = {
    clientId: asTrimmedString(env.DROP_AI_GDRIVE_CLIENT_ID) || asTrimmedString(fileGdrive.clientId),
    clientSecret:
      asTrimmedString(env.DROP_AI_GDRIVE_CLIENT_SECRET) || asTrimmedString(fileGdrive.clientSecret),
    refreshToken:
      asTrimmedString(env.DROP_AI_GDRIVE_REFRESH_TOKEN) || asTrimmedString(fileGdrive.refreshToken),
  };

  const source = asTrimmedString(env.DROP_AI_STORAGE_BACKEND)
    ? 'env'
    : asTrimmedString(fileCfg.backend)
      ? 'file'
      : 'default';
  return { backend, gdrive, configPath, source };
}

/**
 * Write (or merge) the JSON storage config file with 0600 permissions.
 * Used by scripts/gdrive-auth.js after the one-time OAuth consent flow.
 * Existing keys are preserved; only the provided fields are updated.
 *
 * @param {{ dataDir?: string }} opts
 * @param {{ backend?: string, gdrive?: { clientId?: string, clientSecret?: string, refreshToken?: string } }} patch
 * @returns {string} the config file path written
 */
export function writeStorageConfig({ dataDir } = {}, patch = {}) {
  const configPath = storageConfigPath(dataDir);
  const current = readConfigFile(configPath);
  const merged = {
    ...current,
    ...(patch.backend ? { backend: patch.backend } : {}),
    gdrive: {
      ...(current.gdrive && typeof current.gdrive === 'object' ? current.gdrive : {}),
      ...(patch.gdrive && typeof patch.gdrive === 'object' ? patch.gdrive : {}),
    },
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(path.dirname(configPath), 0o700);
      fs.chmodSync(configPath, 0o600);
    } catch {
      // Best effort: the write mode already applied on creation.
    }
  }
  return configPath;
}
