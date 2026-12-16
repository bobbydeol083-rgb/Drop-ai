/* Drop AI - CEP panel Library view-model (pure logic, no DOM).
 *
 * Shared between the CEP panel (loaded as a classic script, exposes
 * window.DropAiLibraryViewModel) and vitest (required as a CommonJS module).
 * Keeps the panel's card/filter/place/install state machine testable without
 * a browser.
 *
 * CSP: this file contains no inline styles and no DOM access at all.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.DropAiLibraryViewModel = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  /** True when the entry came from the backend catalog (not installed locally). */
  function isCatalogEntry(a) {
    return !!(a && a.catalog && typeof a.catalog.slug === 'string' && a.catalog.slug.length > 0);
  }

  /** True when the asset's bytes live on a remote backend (e.g. Google Drive). */
  function isRemoteAsset(a) {
    return !!(a && a.storage && a.storage.backend && a.storage.backend !== 'local');
  }

  /** Asset category: explicit field wins, then tag/type inference (unchanged legacy rules). */
  function assetCategory(a) {
    if (!a) return 'Uncategorized';
    if (a.category) {
      // Backend may send category as an object {_id, name} — use the name.
      if (typeof a.category === 'object') return a.category.name || 'Uncategorized';
      return a.category;
    }
    // No category assigned — show as Uncategorized (not fake "Mogrt"/"Other").
    // The backend taxonomy is the source of truth.
    return 'Uncategorized';
  }

  /** Category tabs for the current asset set: [{ id, label, count }], sorted. */
  function categoriesOf(assets) {
    var counts = {};
    (assets || []).forEach(function (a) {
      var c = assetCategory(a);
      counts[c] = (counts[c] || 0) + 1;
    });
    return Object.keys(counts).sort().map(function (name) {
      return { id: name, label: name, count: counts[name] };
    });
  }

  /** Filter assets by category tab + free-text query (name, code, tags, description). */
  function filterAssets(assets, activeCategory, query) {
    var q = (query || '').trim().toLowerCase();
    return (assets || []).filter(function (a) {
      if (activeCategory && activeCategory !== 'all' && assetCategory(a) !== activeCategory) return false;
      if (!q) return true;
      var hay = [a.name, a.code, a.description, (a.tags || []).join(' '), assetCategory(a)]
        .join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  /**
   * Card view-model for one panel asset entry.
   * action: 'place' for local assets, 'install' for catalog entries,
   * 'none' for assets that cannot be placed on this host's timeline
   * (e.g. .aep After Effects projects in the Premiere panel).
   * Remote-backed assets (Google Drive) still 'place', but the button reads
   * "Download & Place" — the panel fetches the bytes first (see
   * fetchRemoteAsset in panel-actions.js).
   */
  function cardModel(a) {
    var catalog = isCatalogEntry(a);
    var remote = !catalog && isRemoteAsset(a);
    var placeable = !Array.isArray(a.hosts) || a.hosts.indexOf('premiere') >= 0;
    // If catalog entry is already installed, show "Place" instead of "Install"
    var isInstalled = catalog && a.catalog && a.catalog.installed;
    var action = catalog ? (isInstalled ? 'place' : 'install') : (placeable ? 'place' : 'none');
    return {
      id: a.id || '',
      kind: catalog ? 'catalog' : 'local',
      name: a.name || 'Unnamed',
      code: a.code || '',
      sub: assetCategory(a),
      tags: Array.isArray(a.tags) ? a.tags.slice(0, 4) : [],
      thumbnail: a.thumbnail || null,
      description: a.description || '',
      remote: remote,
      storage: a.storage || null,
      action: action,
      actionLabel: catalog ? (isInstalled ? 'Place' : 'Install') : (action === 'none' ? 'Not for Premiere' : (remote ? 'Download & Place' : 'Place')),
      slug: catalog ? a.catalog.slug : null,
    };
  }

  /**
   * Button state machine for the card's action button.
   * states: idle -> working -> done | error -> idle
   * Returns { label, cls, disabled } for rendering.
   */
  function buttonState(state, actionLabel) {
    switch (state) {
      case 'working':
        return { label: workingLabel(actionLabel), cls: 'is-working', disabled: true, spinner: true };
      case 'done':
        return { label: actionLabel === 'Install' ? 'Installed ✓' : 'Placed ✓', cls: 'is-done', disabled: true, spinner: false };
      case 'error':
        return { label: 'Retry', cls: 'is-error', disabled: false, spinner: false };
      default:
        return { label: actionLabel, cls: '', disabled: false, spinner: false };
    }
  }

  function workingLabel(actionLabel) {
    if (actionLabel === 'Install') return 'Installing…';
    if (actionLabel === 'Download & Place') return 'Downloading…';
    return 'Placing…';
  }

  /** Payload the panel writes to panel/library-request.json for a one-click install. */
  function installRequestPayload(slug) {
    return { slug: String(slug), requestedAt: Date.now() };
  }

  /**
   * Interpret a library-result.json payload for the given slug.
   * Returns { terminal: boolean, ok: boolean, message: string, progress: object|null }.
   */
  function interpretInstallResult(result, slug) {
    if (!result || result.slug !== slug) return { terminal: false, ok: false, message: '', progress: null };
    switch (result.status) {
      case 'done': {
        var fi = (result.fontsInstalled || []).length;
        var fe = (result.fontErrors || []).length;
        var msg = 'Installed';
        if (fi > 0) msg += ' + ' + fi + ' font(s) installed on the OS — restart Premiere Pro.';
        if (fe > 0) msg += ' (' + fe + ' font(s) failed: ' + (result.fontErrors || []).map(function (x) { return x.file; }).join(', ') + ').';
        return { terminal: true, ok: true, message: msg, progress: null };
      }
      case 'error':
        return { terminal: true, ok: false, message: String(result.error || 'install failed'), progress: null };
      case 'downloading':
      case 'installing':
        return { terminal: false, ok: false, message: String(result.status), progress: result.progress || null };
      default:
        return { terminal: false, ok: false, message: '', progress: null };
    }
  }

  /** Payload the panel writes to panel/font-install-request.json for a real OS font install. */
  function fontInstallRequestPayload(slug) {
    return { slug: String(slug), requestedAt: Date.now() };
  }

  /**
   * Interpret a font-install-result.json payload for the given slug.
   * Returns { terminal: boolean, ok: boolean, message: string, progress: object|null }.
   * A 'done' with per-file errors still counts as done (partial install is
   * reported in the message); only a clean 'error' status is terminal-failed.
   */
  function interpretFontInstallResult(result, slug) {
    if (!result || result.slug !== slug) return { terminal: false, ok: false, message: '', progress: null };
    switch (result.status) {
      case 'done': {
        var n = (result.installed || []).length + (result.alreadyInstalled || []).length;
        var e = (result.errors || []).length;
        return {
          terminal: true,
          ok: true,
          message: e > 0
            ? 'Font installed (' + n + ' file(s); ' + e + ' failed: ' + (result.errors || []).map(function (x) { return x.file; }).join(', ') + ') — restart Premiere Pro.'
            : 'Font installed (' + n + ' file(s)) — restart Premiere Pro.',
          progress: null,
        };
      }
      case 'error':
        return { terminal: true, ok: false, message: String(result.error || 'font install failed'), progress: null };
      case 'installing':
        return { terminal: false, ok: false, message: 'installing', progress: null };
      default:
        return { terminal: false, ok: false, message: '', progress: null };
    }
  }

  return {
    isCatalogEntry: isCatalogEntry,
    isRemoteAsset: isRemoteAsset,
    assetCategory: assetCategory,
    categoriesOf: categoriesOf,
    filterAssets: filterAssets,
    cardModel: cardModel,
    buttonState: buttonState,
    installRequestPayload: installRequestPayload,
    interpretInstallResult: interpretInstallResult,
    fontInstallRequestPayload: fontInstallRequestPayload,
    interpretFontInstallResult: interpretFontInstallResult,
  };
});
