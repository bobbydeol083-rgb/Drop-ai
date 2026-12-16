# Drop AI — Plugin Architecture (design doc, 2026-10-12)

Boss-authorized build: break the Premiere Pro support out of the Drop AI core
and rebuild it as a plugin; add the plugin layer; ship Adobe Animate as plugin #2.
Consult-only phase is over — this doc is the build contract.

## Standing rules (never break)

- Production-ready, never demos.
- NO inline styles/scripts in launcher renderer HTML — CSP forbids them; styles.css classes only.
- Existing Premiere behavior must not regress (boss uses it nightly). All 23
  existing MCP tool names stay byte-identical (his Claude Desktop config).
- The Oct-11 heartbeat fix ships in this build; this build supersedes that pending install.
- The live CEP<->JSFL round-trip CANNOT run on this Linux VM (no Adobe apps).
  Mark it clearly; ship a spike panel + one-page Windows verification procedure.

## 1. Plugin layout (on disk)

```
plugins/
  premiere/                 # built-in plugin #1 (migrated Premiere support)
    plugin.json
    mcp/                    # MCP tool modules (moved from packages/mcp-server)
    cep/                    # CEP panel (moved from cep-panel/)
    jsx/                    # ExtendScript lib (moved from cep-panel/jsx)
  animate/                  # plugin #2
    plugin.json
    mcp/animate-tools.js
    cep/                    # Animate CEP panel (CSXS manifest targets ANIMATE host)
    jsfl/animate-lib.jsfl   # __dropai JSFL contract
    spike/                  # minimal round-trip spike panel (Windows verify only)
```

Built-in plugin sources: `<repo>/plugins` in dev, `<resources>/app/plugins` when
packaged. User-installed plugins: `<dataDir>/plugins`. plugin-host merges both;
on id conflict the built-in wins; built-ins cannot be uninstalled.

A distributable plugin file is a zip named `<id>-<version>.dropai-plugin`
containing `plugin.json` at its root.

## 2. plugin.json schema (manifestVersion: 1)

```jsonc
{
  "manifestVersion": 1,
  "id": "premiere",                 // ^[a-z0-9-]{2,32}$
  "name": "Premiere Pro",
  "version": "3.0.0",              // /^\d+\.\d+\.\d+(-[\w.]+)?$/
  "hostApp": "Premiere Pro",
  "hostId": "premiere",            // ^[a-z0-9-]{2,32}$ — wire identity
  "jsEngine": "extendscript",      // "extendscript" | "jsfl"
  "minHostVersion": "24.0",
  "description": "…",
  "builtin": true,
  "cepPanel": {
    "dir": "cep",
    "extensionId": "com.dorkindustry.dropai.premiere",
    "dirName": "DropAI"            // target folder under Adobe/CEP/extensions
  },
  "mcp": { "module": "mcp/index.js", "registerExport": "registerPluginTools" },
  "ui": {
    "sectionTitle": "Premiere Pro",
    "tabs": [{ "id": "overview", "title": "Overview" }]
  },
  "assetTypes": [
    { "type": "mogrt", "label": ".mogrt titles", "compatibleHosts": ["premiere"] },
    { "type": "music", "label": "Music", "compatibleHosts": ["premiere", "animate"] }
  ],
  "integrity": { "sha256": { "plugin.json": "<hex>", "mcp/index.js": "<hex>" } }
}
```

`validateManifest(obj) -> { ok, errors[] }`. All fields above except
`description`, `minHostVersion`, `ui.tabs`, `integrity` are required.
`compatibleHosts` entries must match `^[a-z0-9-]{2,32}$`.

## 3. packages/plugin-host (@drop-ai/plugin-host)

- `validateManifest(obj)` — schema check, pure, no I/O.
- `discoverPlugins({ builtinDir, userDir }) -> [{ manifest, dir, builtin }]` —
  reads each subdir's plugin.json, validates, skips invalid with a warning
  (never throws the whole discovery).
- `verifyIntegrity(dir, manifest) -> { ok, mismatches[] }` — sha256 over
  `manifest.integrity.sha256`; v1 first-party tamper-evidence (real code-signing
  is a documented v2 item).
- `installPluginFile(zipPath, userDir) -> { ok, manifest?, error? }` —
  validates zip shape, manifest, integrity; extracts to `userDir/<id>`.
- `uninstallPlugin(id, userDir)` — refuses when builtin.
- `createToolRegistry()` — `{ register(hostId, toolsArray), getTools(hostId), allHostIds() }`.
- `getPluginDirs({ resourcesPath, isPackaged, dataDir, repoRoot })` — resolves
  builtin + user plugin dirs for dev/packaged.
- After `npm install` linking is unavailable offline, link manually:
  `node_modules/@drop-ai/plugin-host -> ../../packages/plugin-host`.

## 4. Wire protocol (all additive — old panels/launchers keep working)

- `pong` gains optional `hostId: string`. Relay panel entry:
  `hostId = msg.hostId || (msg.premiere === true ? 'premiere' : null)`.
  `null` → tracked non-panel socket (dead), exactly as today.
- `exec` gains optional `hostId` (default `'premiere'`) and optional `engine`
  (`'extendscript' | 'jsfl'`, default `'extendscript'`).
- `ping` gains optional `hostId` (default `'premiere'`). Relay pong reply keeps
  the top-level `premiere` boolean AND the existing top-level `state` field, and
  adds `hosts: { [hostId]: { connected, busy, version, state } }`.
- Error strings: `${hostId}-not-connected`, BUT the literal
  `'premiere-not-connected'` is kept when hostId is `'premiere'` (existing
  tests, launcher string parsing, and the boss's pending install depend on it).
- Panels MUST ignore `exec` whose `msg.hostId` does not equal their own hostId
  (defense in depth; relay routes correctly, panel double-checks).

## 5. Relay (packages/relay/index.js)

- Panels map value: `{ lastPongAt, hostId, busy, version }` (keep reading the
  legacy `premiere` boolean from pongs for backward compat).
- `firstAlivePanel(hostId = 'premiere')`, `firstPanel(hostId = 'premiere')`
  replace the premiere-only lookups. Heartbeat/state-machine/storm-protection
  logic is host-agnostic and unchanged.
- `handleExec`: route to `firstAlivePanel(msg.hostId || 'premiere')`.
- `handlePing`: answer for `msg.hostId || 'premiere'`, additive `hosts` map.

## 6. relay-client (packages/mcp-server/relay-client.js) + protocol

- `createExecMessage(id, code, { timeoutMs, hostId, engine })`.
- `exec(code, { timeoutMs, hostId })`, `ping(hostId)`,
  `forHost(hostId) -> { exec(code, opts), ping() }`.
- `validateMessage` already tolerates unknown fields — no tightening.

## 7. MCP server (packages/mcp-server/index.js)

- On boot: `discoverPlugins` via plugin-host, then for each loaded plugin
  `await import(plugin.mcp.module)` and call
  `registerExport(server, relayClient.forHost(plugin.hostId))`.
- Host-agnostic tools (knowledge, reference) stay registered directly in core,
  unchanged.
- MCP server name stays `drop-ai-premiere` (boss's Claude Desktop config).

## 8. Premiere migration (plugins/premiere/)

- Move Premiere-ExtendScript-touching modules from `packages/mcp-server/` into
  `plugins/premiere/mcp/` (tools.js, export-tools.js, export-jobs.js, and the
  Premiere placement part of asset-tools.js). Pure store/RAG code stays in core.
- Move `cep-panel/` → `plugins/premiere/cep/`, `cep-panel/jsx` → `plugins/premiere/jsx/`.
- `plugins/premiere/mcp/index.js` exports `registerPluginTools(server, relayClient)`
  calling the existing register functions with the host-scoped client.
- plugin.json: `builtin: true`, `hostId: 'premiere'`, `jsEngine: 'extendscript'`,
  `cepPanel.dirName: 'DropAI'` (install target UNCHANGED — no reinstall needed
  on the boss's machine), all 23 existing tool names byte-identical.
- Update test imports that referenced the moved files; every existing suite
  must stay green.

## 9. Animate plugin (plugins/animate/)

- plugin.json: `id`/`hostId: 'animate'`, `jsEngine: 'jsfl'`,
  `cepPanel: { dir: 'cep', extensionId: 'com.dorkindustry.dropai.animate', dirName: 'DropAIAnimate' }`.
- `cep/`: CSXS manifest.xml targeting the ANIMATE host, index.html, js/main.js
  (CSInterface; `evalScript` JSFL bridge; proactive 5s heartbeat pong with
  `hostId: 'animate'`; exec handler checks `msg.hostId === 'animate'` and runs
  JSFL via the `__dropai` contract, returning JSON strings).
- `jsfl/animate-lib.jsfl`: `__dropai.getDocumentInfo / getTimelineInfo /
  importToLibrary / placeSymbol / exportVideo`.
- `mcp/animate-tools.js` exports `registerPluginTools(server, relayClient)`:
  `animate_ping`, `animate_get_document_info`, `animate_get_timeline_info`,
  `animate_import_to_library`, `animate_place_symbol`, `animate_execute_jsfl`
  (JSFL-aware danger scan in `mcp/jsfl-danger.js`), `animate_export`.
- `spike/` + `docs/animate-verify-windows.md`: minimal round-trip panel and the
  one-page Windows verification procedure for the boss's machine.

## 10. Launcher (packages/launcher/)

- main.js: load plugins at startup via plugin-host; render one status section
  per installed plugin (Premiere section markup/labels identical to today).
  New IPC: `dropai:listPlugins`, `dropai:installPlugin` (file picker for
  `.dropai-plugin`), `dropai:uninstallPlugin`. Existing IPC names unchanged.
- renderer/: sections/tabs built from the plugin list; new Plugins manager
  section (list / install / uninstall). NO inline styles/scripts — styles.css only.
- lib/cep-install.js: `installCepPanel({ plugin })` installs a plugin's panel
  (source dir from manifest, target dirName from manifest); bare
  `installCepPanel()` keeps today's exact Premiere behavior (default source dir
  becomes `plugins/premiere/cep`).
- Library: assets carry a `hosts` array derived from each plugin's
  `assetTypes[].compatibleHosts`; library UI filters by the active plugin's
  hostId; panel-sync includes `hosts` per asset (keep `panel-assets.json` name
  for Premiere).
- Test only pure functions (lib/, plugin-host, protocol) — follow the existing
  `cep-install.test.js` pattern; Electron main/renderer are not unit-tested here.

## 12. Integration amendments (coordinator pass, 2026-10-12)

- `cepPanel.extraDirs` (new optional manifest field, e.g. `["jsx"]`): the CEP
  installer stages these plugin-root directories into the install target after
  copying `cepPanel.dir`. Required because the premiere plugin keeps
  `jsx/premiere-lib.jsx` at the plugin root while the CSXS manifest loads it
  via `<ScriptPath>./jsx/premiere-lib.jsx</ScriptPath>` — without staging, the
  installed `DropAI/` target would miss the `__dropai` contract (regression).
  Implemented as `stageExtraDirs()` in `packages/launcher/lib/cep-install.js`
  (single-segment names only, no traversal).
- Animate plugin is `builtin: true` (was `false` in the first draft): it ships
  inside the installer, so the Plugin Manager shows a built-in badge instead of
  a broken uninstall button, and the MCP-server boot warning about the
  location/flag mismatch is gone.
- `scripts/build-windows-exe.sh` updated for the new layout: stages `plugins/`
  instead of `cep-panel/`, electron-builder `files` include `plugins/**/*` and
  `packages/plugin-host/**/*`, packaged-tree verification covers
  `@drop-ai/plugin-host`.
- Animate CEP host ID is `FLPR` (web-verified), not `ANIMATE`.
- Premiere plugin owns 12 ExtendScript tools (not 23 — the "23" count predates
  the current 32-tool server); all names byte-identical.
- New core module `packages/mcp-server/envelopes.js` (textEnvelope/errorEnvelope)
  so host-agnostic core tools don't depend on the premiere plugin.

## 11. Test plan

- Existing suites (relay, tools-e2e, cep-install, asset-place, export, …) stay green.
- New: `tests/plugin-host.test.js`, `tests/relay-hosts.test.js`,
  `tests/premiere-plugin.test.js`, `tests/animate-tools.test.js`,
  `tests/launcher-plugins.test.js`.
- Explicit "not exercised on this VM" list in the final report: Electron GUI,
  CEP panels, JSFL/ExtendScript execution, Windows registry/CEP paths,
  .dropai-plugin end-to-end install on Windows.
