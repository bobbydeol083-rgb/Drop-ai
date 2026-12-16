# CUA driver — packaging + user guide

The CUA driver (`cua-driver`) is the bounded sidecar that performs
on-screen automation steps. It is NOT part of the JavaScript bundle: it
ships as a native binary resource **outside the ASAR**, so the launcher
can spawn it as a real executable.

## Status 2026-10-24 — read this first

- CUA is a BACKEND tool now: there is no "On-screen automation" card
  in the launcher UI anymore (removed 2026-10-24). A connected LLM
  discovers CUA in MCP tools/list (`cua_status`, `cua_run_task`,
  `cua_stop_task`, `cua_list_tasks` in packages/mcp-server/cua-tools.js)
  and drives the PC through MCP tools. Driver status that used to live
  on the card now lives in the `cua_status` MCP tool.
- The driver binary IS in this folder since 2026-10-24: official
  trycua/cua release cua-driver-rs-v0.37.0 (zip hash verified against
  the release's published SHA256SUMS). The FULL release contents are
  kept flat beside the exe (cua-driver-uia.exe helper, SDK dll, node
  runtime, cursor theme, LICENSE, notices) because the driver expects
  its siblings next to it, exactly like the official install.
  Detection below still finds an existing official install as a
  fallback (notably the per-user `%LOCALAPPDATA%\Programs\Cua`
  location), but a fresh install no longer needs one.
- Detection order (launcher + MCP process, same order):
  1. Bundled resource: `<resources>/cua-driver/cua-driver.exe`.
  2. `CUA_DRIVER_PATH` env override (dev/diagnostics).
  3. `PATH` scan for `cua-driver.exe` (an existing official install).
  4. `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`
     (Windows only; falls back to `%USERPROFILE%\AppData\Local`).

## What ships in the Windows installer

`electron-builder.yml` declares:

```json
"extraResources": [{"from": "resources/cua-driver", "to": "cua-driver", "filter": ["**/*"]}]
```

At packaging time, everything in this folder is copied to
`<resources>/cua-driver/` next to (not inside) `app.asar`. The launcher
resolves it via `findDriverBinary()` / `detectCuaDriver()` in
`lib/cua-driver-process.js`.

**Before running the Windows build, place the signed driver binary here:**

```
packages/launcher/resources/cua-driver/cua-driver.exe
```

This folder intentionally contains no binary in the repo: the binary is
a vendor artifact, signed by its publisher, and must be placed at build
time — never committed unsigned, never downloaded by the launcher at
runtime.

## How the launcher detects an existing driver install

Detection order (same in dev and packaged builds; see the status note
at the top): bundled → `CUA_DRIVER_PATH` env → `PATH` → the official
per-user install under `%LOCALAPPDATA%\Programs\Cua`.

If none is found, starting a CUA task fails with a clear "not
installed" error naming the official installer — it never silently
falls back to an unbounded mode. The `cua_status` MCP tool reports the
detection result ("CUA driver: bundled / env / PATH / localappdata /
not found"); there is no UI card for it anymore.

If you already installed the driver with the official installer, the
launcher finds it via the `PATH` or per-user-location steps and the
bundled copy is not required.

## Signing — explicitly PENDING (not done on this VM)

- The Windows installer + the driver binary must be code-signed before
  they reach boss's machine. Signing cannot happen on this Linux VM:
  it needs a Windows build host with the code-signing certificate.
- At build time, electron-builder picks up signing from the
  `CSC_LINK` (certificate file) and `CSC_KEY_PASSWORD` environment
  variables on the Windows build host. No certificate, password, or
  signing key is stored in this repo.
- Until signing is done, Windows SmartScreen will warn on the
  installer, and the bundled driver must be treated as untrusted by
  the same standard as any unsigned binary: verify its hash against
  the publisher's published release before placing it here.

## Still pending his-machine validation

- That the packaged installer actually contains
  `<resources>/cua-driver/cua-driver.exe` after NSIS packaging, and
  that electron-updater (NSIS differential updates) preserves it.
- That the bundled driver launches from the installed location
  (integrity level, SmartScreen, antivirus) and its `list_windows`
  shape matches what the launcher parses.
- Driver tree richness, menu/Enter key names, CEP window targeting,
  and background vs foreground drags — all still pending, as before.
