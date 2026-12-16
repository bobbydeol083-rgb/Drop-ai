// Drop AI — preload bridge.
// Copyright by Dork Industry.
//
// Exposes a minimal, typed IPC API to the renderer via contextBridge.
// No Node globals, no require, no process — only this allow-list.

// NOTE: this file must stay CommonJS (.cjs). Sandboxed preload scripts
// do not support ESM 'import' statements — Electron loads them through a
// CommonJS wrapper, so an 'import' here fails silently and the renderer
// would see 'Launcher bridge unavailable.'
const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_LOG_COUNTS = (n) => (Number.isInteger(n) && n > 0 && n <= 500 ? n : 200);

// Light coercion for the Knowledge/Assets bridge: keep the renderer honest,
// the main process re-validates everything strictly.
const ASSET_TYPES = ['mogrt', 'lut', 'broll', 'other'];
const TRACK_TYPES = ['video', 'audio'];
const clampStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const clampStrArray = (v, maxItems = 30, maxLen = 60) =>
  Array.isArray(v)
    ? v.filter((t) => typeof t === 'string').map((t) => t.slice(0, maxLen)).slice(0, maxItems)
    : [];
const clampInt = (v, min, max, fallback) =>
  Number.isInteger(v) && v >= min && v <= max ? v : fallback;

const api = {
  start: () => ipcRenderer.invoke('dropai:start'),
  stop: () => ipcRenderer.invoke('dropai:stop'),
  retry: () => ipcRenderer.invoke('dropai:retry'),
  // OTA: real app version for the update check.
  appVersion: () => ipcRenderer.invoke('dropai:appVersion'),
  // Backend URL (dynamic)
  getBackendUrl: () => ipcRenderer.invoke('dropai:getBackendUrl'),
  setBackendUrl: (url) => ipcRenderer.invoke('dropai:setBackendUrl', url),
  getStatus: () => ipcRenderer.invoke('dropai:getStatus'),
  getLogs: (n) => ipcRenderer.invoke('dropai:getLogs', ALLOWED_LOG_COUNTS(n)),
  clearLogs: () => ipcRenderer.invoke('dropai:clearLogs'),
  onStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, status) => cb(status);
    ipcRenderer.on('dropai:status', listener);
    return () => ipcRenderer.removeListener('dropai:status', listener);
  },
  onLog: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, entry) => cb(entry);
    ipcRenderer.on('dropai:log', listener);
    return () => ipcRenderer.removeListener('dropai:log', listener);
  },
  token: {
    getMasked: () => ipcRenderer.invoke('dropai:tokenMasked'),
    copy: () => ipcRenderer.invoke('dropai:tokenCopy'),
    reveal: () => ipcRenderer.invoke('dropai:tokenReveal'),
    rotate: () => ipcRenderer.invoke('dropai:tokenRotate'),
  },
  http: {
    start: () => ipcRenderer.invoke('dropai:httpStart'),
    stop: () => ipcRenderer.invoke('dropai:httpStop'),
    status: () => ipcRenderer.invoke('dropai:httpStatus'),
  },
  connect: {
    getConfigs: () => ipcRenderer.invoke('dropai:connectConfigs'),
    copy: (text) => ipcRenderer.invoke('dropai:connectCopy', String(text || '').slice(0, 20000)),
    save: (name, content) => ipcRenderer.invoke('dropai:saveConnectConfig', name, content),
    // Phase D: one-click connect
    detect: () => ipcRenderer.invoke('dropai:connectDetect'),
    auto: (clientId) => ipcRenderer.invoke('dropai:connectAuto', String(clientId || '')),
  },
  tunnel: {
    start: () => ipcRenderer.invoke('dropai:tunnelStart'),
    stop: () => ipcRenderer.invoke('dropai:tunnelStop'),
    state: () => ipcRenderer.invoke('dropai:tunnelState'),
    repair: () => ipcRenderer.invoke('dropai:tunnelRepair'),
    onProgress: (fn) => ipcRenderer.on('dropai:tunnelProgress', (_e, msg) => fn(msg)),
    onLog: (fn) => ipcRenderer.on('dropai:tunnelLog', (_e, line) => fn(line)),
  },
  ota: {
    check: () => ipcRenderer.invoke('dropai:otaCheck'),
    existing: (manifest) => ipcRenderer.invoke('dropai:otaExisting', manifest).then((r) => r.path || null),
    download: (manifest, onProgress) => {
      if (onProgress) {
        ipcRenderer.on('dropai:otaProgress', (_e, p) => onProgress(p.received, p.total));
      }
      return ipcRenderer.invoke('dropai:otaDownload', manifest).then((r) => {
        if (r.error) throw new Error(r.error);
        return r.path;
      });
    },
    verify: (zipPath, sha256) => ipcRenderer.invoke('dropai:otaVerify', zipPath, sha256).then((r) => {
      if (r.error) throw new Error(r.error);
      return r.ok;
    }),
    stage: (zipPath) => ipcRenderer.invoke('dropai:otaStage', zipPath).then((r) => {
      if (r.error) throw new Error(r.error);
      return r.staged;
    }),
    restart: () => ipcRenderer.invoke('dropai:otaRestart'),
    showUpdateError: (msg) => ipcRenderer.invoke('dropai:otaUpdateError', msg),
    patch: {
      download: (manifest, onProgress) => {
        if (onProgress) {
          ipcRenderer.on('dropai:otaProgress', (_e, p) => onProgress(p.received, p.total));
        }
        return ipcRenderer.invoke('dropai:otaPatchDownload', manifest).then((r) => {
          if (r.error) throw new Error(r.error);
          return r.path;
        });
      },
      apply: (patchPath) => ipcRenderer.invoke('dropai:otaPatchApply', patchPath).then((r) => {
        if (r.error) throw new Error(r.error);
        return r.staged;
      }),
    },
  },
  cepPanel: {
    install: () => ipcRenderer.invoke('dropai:installCepPanel'),
    status: () => ipcRenderer.invoke('dropai:cepPanelStatus'),
    list: () => ipcRenderer.invoke('dropai:listCepPanels'),
    installFor: (pluginId) => ipcRenderer.invoke('dropai:installCepPanelFor', pluginId),
    statusFor: (pluginId) => ipcRenderer.invoke('dropai:cepPanelStatusFor', pluginId),
  },
  plugins: {
    list: () => ipcRenderer.invoke('dropai:listPlugins'),
    // Opens a file picker for *.dropai-plugin in the main process.
    install: () => ipcRenderer.invoke('dropai:installPlugin'),
    uninstall: (id) => ipcRenderer.invoke('dropai:uninstallPlugin', clampStr(id, 64)),
  },
  library: {
    status: () => ipcRenderer.invoke('dropai:libraryStatus'),
    filters: (host) => ipcRenderer.invoke('dropai:libraryFilters', host),
    presets: (args) => ipcRenderer.invoke('dropai:libraryPresets', args || {}),
    download: (id) => ipcRenderer.invoke('dropai:libraryDownload', id),
    onProgress: (listener) => {
      const sub = (_event, p) => listener(p);
      ipcRenderer.on('dropai:libraryProgress', sub);
      return () => ipcRenderer.removeListener('dropai:libraryProgress', sub);
    },
  },
  auth: {
    status: () => ipcRenderer.invoke('dropai:authStatus'),
    requestOtp: (email) => ipcRenderer.invoke('dropai:authRequestOtp', clampStr(email, 160)),
    verifyOtp: (email, otp, name) => ipcRenderer.invoke('dropai:authVerifyOtp', { email: clampStr(email, 160), otp: clampStr(otp, 12), name: clampStr(name, 120) }),
    logout: () => ipcRenderer.invoke('dropai:authLogout'),
    // Phase E: user token for authenticated backend calls (chat, etc.)
    userToken: () => ipcRenderer.invoke('dropai:authUserToken'),
  },
  billing: {
    plans: () => ipcRenderer.invoke('dropai:billingPlans'),
    order: (plan) => ipcRenderer.invoke('dropai:billingOrder', clampStr(plan, 40)),
    verify: (payload) => ipcRenderer.invoke('dropai:billingVerify', payload),
  },
  chat: {
    // Opens the OS file picker in the main process; the renderer has no fs access.
    attach: () => ipcRenderer.invoke('dropai:chatAttach'),
  },
  profile: {
    // Local display name + avatar, persisted in the main process (userData).
    get: () => ipcRenderer.invoke('dropai:getProfile'),
    set: (patch) =>
      ipcRenderer.invoke('dropai:setProfile', {
        name: clampStr(patch?.name, 120),
        avatar: typeof patch?.avatar === 'string' ? patch.avatar.slice(0, 3000000) : '',
      }),
    pickAvatar: () => ipcRenderer.invoke('dropai:pickAvatar'),
  },
  knowledge: {
    list: () => ipcRenderer.invoke('dropai:knowledgeList'),
    // paths: undefined -> main opens the file dialog; an array of file paths
    // (from drag-drop) is imported directly.
    upload: (paths) =>
      ipcRenderer.invoke(
        'dropai:knowledgeUpload',
        paths === undefined
          ? undefined
          : clampStrArray(paths, 50, 1024),
      ),
    remove: (id) => ipcRenderer.invoke('dropai:knowledgeDelete', clampStr(id, 200)),
    removeAll: () => ipcRenderer.invoke('dropai:knowledgeRemoveAll'),
    retry: (source) => ipcRenderer.invoke('dropai:knowledgeRetry', source),
    getSeedEnabled: () => ipcRenderer.invoke('dropai:knowledgeGetSeedEnabled'),
    setSeedEnabled: (enabled) => ipcRenderer.invoke('dropai:knowledgeSetSeedEnabled', !!enabled),
    getWatchDir: () => ipcRenderer.invoke('dropai:knowledgeGetWatchDir'),
    openWatchDir: () => ipcRenderer.invoke('dropai:knowledgeOpenWatchDir'),
    scanWatchDir: () => ipcRenderer.invoke('dropai:knowledgeScanWatchDir'),
    onWatchUpdate: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_event, info) => cb(info);
      ipcRenderer.on('knowledge:watch-update', listener);
      return () => ipcRenderer.removeListener('knowledge:watch-update', listener);
    },
    onIngestProgress: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_event, evt) => cb(evt);
      ipcRenderer.on('knowledge:ingest-progress', listener);
      return () => ipcRenderer.removeListener('knowledge:ingest-progress', listener);
    },
    reindex: () => ipcRenderer.invoke('dropai:knowledgeReindex'),
    search: (query) => ipcRenderer.invoke('dropai:knowledgeSearch', clampStr(query, 500)),
    onProgress: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_event, progress) => cb(progress);
      ipcRenderer.on('dropai:knowledgeProgress', listener);
      return () => ipcRenderer.removeListener('dropai:knowledgeProgress', listener);
    },
  },
  assets: {
    list: () => ipcRenderer.invoke('dropai:assetList'),
    search: (query) => ipcRenderer.invoke('dropai:assetSearch', clampStr(query, 500)),
    add: (args) =>
      ipcRenderer.invoke('dropai:assetAdd', {
        type: ASSET_TYPES.includes(args?.type) ? args.type : 'other',
        tags: clampStrArray(args?.tags),
        description: clampStr(args?.description, 500),
      }),
    remove: (id) => ipcRenderer.invoke('dropai:assetRemove', clampStr(id, 200)),
    place: (args) =>
      ipcRenderer.invoke('dropai:assetPlace', {
        assetId: clampStr(args?.assetId, 200),
        trackType: TRACK_TYPES.includes(args?.trackType) ? args.trackType : 'video',
        trackIndex: clampInt(args?.trackIndex, 0, 99, 0),
        positionTimecode: clampStr(args?.positionTimecode, 16),
        clipName: clampStr(args?.clipName, 120),
      }),
  },
  reference: {
    analyze: (args) =>
      ipcRenderer.invoke('dropai:referenceAnalyze', {
        videoPath: typeof args?.videoPath === 'string' ? args.videoPath : '',
        name: clampStr(args?.name, 120),
      }),
    list: () => ipcRenderer.invoke('dropai:referenceList'),
    get: (slug) => ipcRenderer.invoke('dropai:referenceGet', clampStr(slug, 120)),
    remove: (slug) => ipcRenderer.invoke('dropai:referenceDelete', clampStr(slug, 120)),
    materializeLut: (slug) => ipcRenderer.invoke('dropai:referenceMaterializeLut', clampStr(slug, 120)),
    onProgress: (listener) => {
      ipcRenderer.on('dropai:referenceProgress', listener);
      return () => ipcRenderer.removeListener('dropai:referenceProgress', listener);
    },
  },
};

contextBridge.exposeInMainWorld('dropai', api);
