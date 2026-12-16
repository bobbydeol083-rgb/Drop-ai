// Drop AI — plugin.json manifest validation (schema v1).
// Copyright by Dork Industry.
//
// Pure function: no I/O, no side effects. Implements the manifest schema from
// docs/plugin-architecture.md section 2.

/** Plugin/host identifier: lowercase alphanumerics and dashes, 2-32 chars. */
const ID_RE = /^[a-z0-9-]{2,32}$/;

/** Semantic version, with optional pre-release suffix: 3.0.0, 3.0.0-beta.1 */
const VERSION_RE = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

/** Manifest versions this validator accepts. */
const SUPPORTED_MANIFEST_VERSION = 1;

/** Script engines a plugin's host app can run. */
const JS_ENGINES = new Set(['extendscript', 'jsfl']);

/** Lowercase/uppercase 64-char hex digest (sha256). */
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * @param {*} v
 * @returns {boolean} True for a non-empty string.
 */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

/**
 * @param {*} v
 * @returns {boolean} True for a plain object (not null, not an array).
 */
function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validate a plugin manifest object against the plugin.json schema
 * (manifestVersion 1). Unknown extra fields are ignored so the schema can
 * grow additively without breaking older validators.
 *
 * Required fields: manifestVersion, id, name, version, hostApp, hostId,
 * jsEngine, builtin, cepPanel, mcp, ui, assetTypes.
 * Optional fields: description, minHostVersion, ui.tabs, integrity.
 *
 * @param {*} obj The parsed plugin.json value.
 * @returns {{ ok: boolean, errors: string[] }} ok is true when the manifest
 *   is valid; errors lists every violation found (empty when ok).
 */
export function validateManifest(obj) {
  const errors = [];
  /** @param {string} p @param {string} m */
  const err = (p, m) => errors.push(`${p}: ${m}`);

  if (!isPlainObject(obj)) {
    return { ok: false, errors: ['manifest: must be an object'] };
  }

  // manifestVersion
  if (obj.manifestVersion === undefined) err('manifestVersion', 'is required');
  else if (obj.manifestVersion !== SUPPORTED_MANIFEST_VERSION) {
    err('manifestVersion', `must be ${SUPPORTED_MANIFEST_VERSION}`);
  }

  // id
  if (obj.id === undefined) err('id', 'is required');
  else if (!isNonEmptyString(obj.id) || !ID_RE.test(obj.id)) {
    err('id', `must be a string matching ${ID_RE}`);
  }

  // name
  if (obj.name === undefined) err('name', 'is required');
  else if (!isNonEmptyString(obj.name)) err('name', 'must be a non-empty string');

  // version
  if (obj.version === undefined) err('version', 'is required');
  else if (typeof obj.version !== 'string' || !VERSION_RE.test(obj.version)) {
    err('version', `must be a string matching ${VERSION_RE}`);
  }

  // hostApp
  if (obj.hostApp === undefined) err('hostApp', 'is required');
  else if (!isNonEmptyString(obj.hostApp)) err('hostApp', 'must be a non-empty string');

  // hostId
  if (obj.hostId === undefined) err('hostId', 'is required');
  else if (!isNonEmptyString(obj.hostId) || !ID_RE.test(obj.hostId)) {
    err('hostId', `must be a string matching ${ID_RE}`);
  }

  // jsEngine
  if (obj.jsEngine === undefined) err('jsEngine', 'is required');
  else if (typeof obj.jsEngine !== 'string' || !JS_ENGINES.has(obj.jsEngine)) {
    err('jsEngine', `must be one of: ${[...JS_ENGINES].join(', ')}`);
  }

  // builtin
  if (obj.builtin === undefined) err('builtin', 'is required');
  else if (typeof obj.builtin !== 'boolean') err('builtin', 'must be a boolean');

  // cepPanel
  if (obj.cepPanel === undefined) err('cepPanel', 'is required');
  else if (!isPlainObject(obj.cepPanel)) err('cepPanel', 'must be an object');
  else {
    for (const f of ['dir', 'extensionId', 'dirName']) {
      if (!isNonEmptyString(obj.cepPanel[f])) err(`cepPanel.${f}`, 'must be a non-empty string');
    }
  }

  // mcp
  if (obj.mcp === undefined) err('mcp', 'is required');
  else if (!isPlainObject(obj.mcp)) err('mcp', 'must be an object');
  else {
    if (!isNonEmptyString(obj.mcp.module)) err('mcp.module', 'must be a non-empty string');
    if (!isNonEmptyString(obj.mcp.registerExport)) err('mcp.registerExport', 'must be a non-empty string');
  }

  // ui
  if (obj.ui === undefined) err('ui', 'is required');
  else if (!isPlainObject(obj.ui)) err('ui', 'must be an object');
  else {
    if (!isNonEmptyString(obj.ui.sectionTitle)) err('ui.sectionTitle', 'must be a non-empty string');
    if (obj.ui.tabs !== undefined) {
      if (!Array.isArray(obj.ui.tabs)) err('ui.tabs', 'must be an array');
      else {
        obj.ui.tabs.forEach((tab, i) => {
          const p = `ui.tabs[${i}]`;
          if (!isPlainObject(tab)) {
            err(p, 'must be an object');
            return;
          }
          if (!isNonEmptyString(tab.id)) err(`${p}.id`, 'must be a non-empty string');
          if (!isNonEmptyString(tab.title)) err(`${p}.title`, 'must be a non-empty string');
        });
      }
    }
  }

  // assetTypes
  if (obj.assetTypes === undefined) err('assetTypes', 'is required');
  else if (!Array.isArray(obj.assetTypes)) err('assetTypes', 'must be an array');
  else {
    obj.assetTypes.forEach((entry, i) => {
      const p = `assetTypes[${i}]`;
      if (!isPlainObject(entry)) {
        err(p, 'must be an object');
        return;
      }
      if (!isNonEmptyString(entry.type)) err(`${p}.type`, 'must be a non-empty string');
      if (!isNonEmptyString(entry.label)) err(`${p}.label`, 'must be a non-empty string');
      if (entry.compatibleHosts === undefined) err(`${p}.compatibleHosts`, 'is required');
      else if (!Array.isArray(entry.compatibleHosts)) err(`${p}.compatibleHosts`, 'must be an array');
      else {
        entry.compatibleHosts.forEach((h, j) => {
          if (typeof h !== 'string' || !ID_RE.test(h)) {
            err(`${p}.compatibleHosts[${j}]`, `must be a string matching ${ID_RE}`);
          }
        });
      }
    });
  }

  // Optional: description
  if (obj.description !== undefined && typeof obj.description !== 'string') {
    err('description', 'must be a string');
  }

  // Optional: minHostVersion
  if (obj.minHostVersion !== undefined && typeof obj.minHostVersion !== 'string') {
    err('minHostVersion', 'must be a string');
  }

  // Optional: integrity
  if (obj.integrity !== undefined) {
    if (!isPlainObject(obj.integrity)) err('integrity', 'must be an object');
    else if (obj.integrity.sha256 === undefined) err('integrity.sha256', 'is required when integrity is present');
    else if (!isPlainObject(obj.integrity.sha256)) err('integrity.sha256', 'must be an object');
    else {
      for (const [rel, digest] of Object.entries(obj.integrity.sha256)) {
        if (!isNonEmptyString(rel)) err('integrity.sha256', 'keys must be non-empty relative paths');
        if (typeof digest !== 'string' || !HEX64_RE.test(digest)) {
          err(`integrity.sha256["${rel}"]`, 'must be a 64-character hex sha256 digest');
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
