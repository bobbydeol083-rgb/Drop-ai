# Drop AI — Asset Manifest

**Copyright by Dork Industry**

The asset manifest is Drop AI's private, local library of reusable creative
assets: `.mogrt` motion-graphics templates, `.cube` LUTs, and b-roll clips.
The LLM searches it by keyword or tag (`asset_search`) and places assets onto
the timeline at exact tracks and timecodes (`asset_place`).

## Manifest

- Location: `<app-data>/assets/assets-manifest.json`, where `<app-data>` is
  `%APPDATA%/DropAI` (Windows), `~/Library/Application Support/DropAI` (macOS),
  or `~/.config/dropai` (Linux). Override with `DORK_DROP_AI_DATA_DIR`.
- Written with mode `0600` (directory `0700`) — private to the user.
- Schema per asset:

```json
{
  "id": "a_9f2c4b1e77aa",
  "name": "Neon Titles.mogrt",
  "type": "mogrt",
  "path": "/Users/you/Assets/Neon Titles.mogrt",
  "tags": ["titles", "neon", "youtube"],
  "description": "Animated neon lower-third pack, 12 variants",
  "addedAt": "2026-10-06T00:40:12.311Z",
  "seq": 7
}
```

`type` is one of `mogrt` | `lut` | `broll` | `other`. `seq` is a monotonic
sequence number that keeps newest-first ordering stable when two assets are
added within the same millisecond.

## Supported types and validation

| type    | accepted extensions                              |
|---------|--------------------------------------------------|
| `mogrt` | `.mogrt`                                         |
| `lut`   | `.cube`                                          |
| `broll` | `.mp4` `.mov` `.m4v` `.avi` `.mkv`               |
| `other` | anything                                         |

`asset_add` validates that the file exists and that its extension matches the
declared type. Validation failures are reported as tool-call errors with
`code: 'ASSET_VALIDATION'`.

## Search

`asset_search` is keyword/tag search (not vector search — the library is small
and tags are deliberate). Scoring per query token: tag match **3**, name
match **2**, description match **1**; results ranked by score, ties broken
newest-first.

Tagging conventions (enforced by habit, not by code — tag well):

- What it is: `titles`, `transition`, `luts`, `broll`, `sfx-bed`, `overlay`
- Style/mood: `neon`, `cinematic`, `warm`, `vintage`, `minimal`
- Project/use: `youtube`, `client-acme`, `wedding`, `reels`
- Keep tags lowercase, single words or hyphenated.

## Placing assets on the timeline

`asset_place` takes an asset id **or** a search query (top hit wins), plus
placement:

- **Media** (`mogrt`, `broll`, `other`): imported into the project, then
  inserted on `trackType`/`trackIndex` at exactly one of `positionTicks` or
  `positionTimecode` (`HH:MM:SS:FF`, converted with the active sequence
  timebase). This composes the Phase 1 `import_media` + `insert_clip_to_timeline`
  path — same guarantees, same error envelopes.
- **LUTs** (`lut`): a `.cube` is not timeline media, so it is not imported or
  inserted. Instead:
  1. The file is copied into the OS Adobe **Creative LUTs** folder
     (`%APPDATA%/Adobe/Common/LUTs/Creative` on Windows,
     `~/Library/Application Support/Adobe/Common/LUTs/Creative` on macOS),
     so the look appears in Premiere's Lumetri **Creative → Look** dropdown.
  2. `__dropai.applyLut(clipName, lookName)` runs in the CEP panel: it finds
     the timeline clip by name, locates its **Lumetri Color** component, and
     sets the Look property.

  `asset_place` for a LUT therefore requires `clipName` (the timeline clip to
  grade) and takes no position. Honest limits, by design:
  - The target clip must already have the **Lumetri Color** effect applied.
    ExtendScript exposes no supported API for adding effects to a clip, so if
    it is missing the tool returns a clear error telling you to apply Lumetri
    once in Premiere and retry.
  - Look selection goes through the property whose display name matches
    `/look/i`; the result envelope reports `lookApplied: true/false` plus a
    human-readable `note`, so the LLM never has to guess whether it worked.

`DORK_DROP_AI_LUT_DIR` overrides the Creative LUTs destination (used by
tests/CI; on Linux, where Premiere doesn't run, LUT installation throws a
meaningful error instead of failing silently).

## Launcher

The launcher's **Assets** screen (Overview | Knowledge | Assets) shows the
library as cards with type badges and tag pills, supports search, an add flow
(file picker, type select, comma-separated tags), and a **Place** dialog that
asks for track type/index, timecode, and — for LUTs — the target clip name.

## Remote storage (Google Drive)

Asset bytes don't have to live on local disk. See **[STORAGE.md](STORAGE.md)**
for the full design:

- New `@drop-ai/storage` package: storage-backend abstraction with a `local`
  default (everything above is unchanged when Drive isn't configured).
- The catalog stores Drive file IDs + metadata (`storage: { backend:
  "gdrive", fileId, … }`); the launcher downloads on demand with progress,
  caches in `<app-data>/assets/cache/gdrive/`, verifies the md5 checksum,
  then places through the normal pipeline.
- Auth is OAuth 2.0 on the boss's own Google account (one-time consent via
  `packages/storage/scripts/gdrive-auth.js`); the service-account alternative
  is documented for team/shared-drive setups.

## Privacy

Everything is local: the manifest, the asset files' registered paths, and the
Creative-LUT copies never leave the machine. The manifest file is `0600`.
