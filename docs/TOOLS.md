# Drop AI — MCP Tool Reference

Nineteen tools, exposed by `packages/mcp-server/` over stdio (7 core + 3
knowledge + 5 asset + 4 export). All inputs are validated
with Zod; validation failures return MCP `-32602` errors. Every tool result is a JSON
**text** envelope, never a bare value.

## `premiere_ping`

Heartbeat + version probe.

- **Input:** none
- **Result:** `{ "premiere": bool, "busy": bool, "version": string|null, "state": "ready|busy|stale|dead|disconnected", "relayConnected": bool }`
- `premiere` is `false` when the CEP panel is not connected; the tool still succeeds
  (it reports state, it doesn't require it).
- `state` is the relay's panel liveness state: `ready` (live, idle), `busy`
  (live, mid-operation), `stale` (not answering heartbeats but kept within the
  grace window), `dead` (known panel dropped) or `disconnected` (no panel ever
  seen / relay answered without panel info).

## `get_project_info`

- **Input:** none
- **Result:** `{ "name": string, "path": string|null, "sequences": [{ "name": string }] }`
- Errors with `premiere-not-connected` when no panel is attached.

## `get_active_sequence_info`

- **Input:** none
- **Result:** `{ "name": string, "timebase": string, "durationTicks": string, "durationTimecode": string, "videoTracks": number, "audioTracks": number }`
- `durationTimecode` is computed locally from `durationTicks` using the sequence
  timebase, so callers get both machine and human-readable forms.
- Errors when there is no active sequence (`no-active-sequence`) or no panel.

## `list_timeline_clips`

Lists every clip on every track of the active sequence.

- **Input:** none
- **Result:** `{ "tracks": [{ "type": "video"|"audio", "index": number, "clips": [{ "name": string, "startTicks": string, "endTicks": string, "startTimecode": string, "endTimecode": string, "inTicks": string, "outTicks": string }] }] }`
- Tick counts are strings (they exceed 53-bit float precision); timecodes are derived
  from the sequence timebase.

## `import_media`

- **Input:** `{ "paths": string[] }` — at least one path. Each path is normalized
  **before** anything reaches Premiere: `~` expansion, `file://` URI decoding,
  relative→absolute resolution, backslash normalization.
- **Result:** `{ "imported": number, "errors": string[] }`
- Files that fail to import are reported in `errors`; the tool does not throw on
  partial failure.

## `insert_clip_to_timeline`

- **Input:**
  - `clipName` (string) — project item name, e.g. `"clipA.mov"`
  - `trackType` (`"video"` | `"audio"`)
  - `trackIndex` (integer ≥ 0)
  - exactly one of `positionTicks` (string) or `positionTimecode` (string, `HH:MM:SS:FF`)
- **Result:** `{ "ok": true, "clipName": string, "track": string, "insertedAtTicks": string }`
- Timecodes are converted to ticks using the active sequence's timebase before the JSX
  runs, so both units are first-class.

## `execute_extendscript` — guarded escape hatch

Runs arbitrary ExtendScript in Premiere after a **danger scan**. Use it for operations
the six scoped tools don't cover.

- **Input:** `{ "jsx": string }`
- **Result on success:** `{ "result": string }` — the raw value the JSX returned.
- **Result when blocked:** `{ "error": "blocked: <reason>" }` — as a normal result
  envelope, not a thrown error.

### What the danger scan blocks, and why

| Pattern | Example | Why |
|---|---|---|
| Quitting Premiere | `app.quit()`, `app.exit()` | Terminating the host mid-session destroys unsaved work and kills every downstream tool |
| File/folder deletion | `new File(p).remove()`, `f.remove()` | Irreversible filesystem destruction outside the project model |
| Shell execution | `app.system.callSystem("…")` | Arbitrary OS command execution — far beyond editing scope |
| Dynamic eval | `eval(…)`, `new Function(…)` | Would let a payload smuggle any of the above past the scanner |
| Infinite loops | `while(true){}`, `for(;;){}` | Would wedge Premiere's single-threaded ExtendScript engine; the relay timeout can't interrupt a wedged host |

Conservative but not neutered: normal project mutation (creating sequences, adding or
removing **clips**, setting in/out points, applying effects) is allowed — the scanner
only matches `File`/`Folder` removals, not `clip.remove()`. Bounded `for`/`while`
loops are allowed. The blocklist is documented in
[`plugins/premiere/mcp/danger.js`](../plugins/premiere/mcp/danger.js) and covered by
[`tests/danger.test.js`](../tests/danger.test.js).

---

## Knowledge tools

Three tools backed by the `@drop-ai/knowledge` RAG store (local
transformers.js embeddings, private app-data storage). The store is built
lazily — never at server boot. `execute_extendscript` now points here first:
call `knowledge_search` before writing raw JSX.

### `knowledge_search`

- **Input:** `{ "query": string, "topK"?: 1–20 (default 5) }`
- **Result:** `{ "results": [{ "source": string, "title": string|null, "section": string|null, "text": string, "score": number }] }`
- Example: `{ "query": "how do I insert a clip at a timecode", "topK": 3 }`

### `knowledge_add`

- **Input:** exactly one source — `{ "filePath": string }` **or** `{ "title": string, "text": string }`
- **Result:** `{ "source": string, "title": string, "chunks": number }`
- Example: `{ "title": "Color workflow", "text": "Always apply Lumetri before exporting…" }`

### `knowledge_list_sources`

- **Input:** none
- **Result:** `{ "sources": [{ "source": string, "title": string, "chunks": number, "updatedAt": string }] }`

## Asset tools

Five tools backed by the `@drop-ai/assets` manifest
(`assets-manifest.json`, mode `0600`, dir `0700`). Asset ids look like
`a_9f2c1ab04e77`. Types: `mogrt` (`.mogrt`), `lut` (`.cube`), `broll`
(`.mp4`/`.mov`/`.m4v`/`.avi`/`.mkv`), `other` (any extension).

### `asset_search`

- **Input:** `{ "query": string, "topK"?: 1–50 (default 10) }`
- **Result:** `{ "assets": [{ "id": string, "name": string, "type": string, "tags": string[], "description": string }] }` — ranked best-first; tags weigh 3, names 2, descriptions 1
- Example: `{ "query": "teal cinematic lut" }`

### `asset_add`

- **Input:** `{ "path": string, "type": "mogrt"|"lut"|"broll"|"other", "tags"?: string[], "description"?: string }`
- **Result:** `{ "asset": { "id": string, "name": string, "type": string, "path": string, "tags": string[], "description": string, "addedAt": string } }`
- Missing files and extension/type mismatches are thrown as tool-call errors.
- Example: `{ "path": "~/luts/TealOrange.cube", "type": "lut", "tags": ["teal", "cinematic"] }`

### `asset_remove`

- **Input:** `{ "id": string }`
- **Result:** `{ "removed": true }`, or an error envelope for unknown ids.
- Example: `{ "id": "a_9f2c1ab04e77" }`

### `asset_list`

- **Input:** none
- **Result:** `{ "assets": [...] }` — newest first, same trimmed shape as `asset_search`.

### `asset_place`

Places a manifest asset into Premiere Pro. `asset` is an id or a search query.

- **Input:**
  - `asset` (string) — asset id or search query
  - `trackType` (`"video"` | `"audio"`, default `"video"`), `trackIndex` (integer ≥ 0, default 0) — media assets
  - exactly one of `positionTicks` (string) or `positionTimecode` (`HH:MM:SS:FF`) — media assets
  - `clipName` (string) — **required for LUT assets** (position is not used for LUTs)
- **Result (media):** `{ "ok": true, "assetId": string, "name": string, "type": string, "imported": true, "inserted": true }`
- **Result (LUT):** `{ "ok": true, "assetId": string, "name": string, "type": "lut", "lut": { "installed": true, "destPath": string, "lookName": string, "applied": <panel result> } }`
- LUTs are copied into the OS Adobe Creative LUTs folder (`%APPDATA%/Adobe/Common/LUTs/Creative`
  on Windows, `~/Library/Application Support/Adobe/Common/LUTs/Creative` on macOS; Linux
  is unsupported since Premiere doesn't run there) and applied by name to the clip's
  existing Lumetri Color effect. The panel reports an honest error when the clip has no
  Lumetri Color effect — ExtendScript has no supported add-effect API, so the effect
  must be applied once in Premiere first.
- Example (media): `{ "asset": "ocean drone", "trackType": "video", "trackIndex": 0, "positionTimecode": "00:00:02:00" }`
- Example (LUT): `{ "asset": "teal cinematic", "clipName": "Interview A" }`

---

## Export tools (Phase 3)

Four tools for job-based Adobe Media Encoder export. Queueing is synchronous;
encoding is asynchronous — `export_sequence_start` returns a `jobId`
immediately and `export_job_status` polls the CEP panel's job table on every
call. Full protocol, verified API facts, and honest limits are in
[`docs/EXPORT.md`](EXPORT.md).

Job states: `queued` → `encoding` → `done` / `failed`, plus `cancelled`
(cancelled locally — the ExtendScript encoder API has **no** cancel method,
so the encode may keep running in AME) and `interrupted` (panel unreachable
mid-encode). The registry is in-memory only; jobs don't survive a server
restart.

### `export_sequence_start`

- **Input:**
  - `sequenceName` (string) — sequence to export
  - `presetPath` (string) — existing `.epr` export-preset file (format names are rejected)
  - `outputPath` (string) — file to write; parent dir must exist and be writable
  - `inTimecode` / `outTimecode` (optional, `HH:MM:SS:FF`) — must be given as a
    pair; converted with the **active** sequence's timebase, so export a range
    on the active sequence
- **Result:** `{ "jobId": string }`
- Validation failures (missing `.epr`, unwritable output dir, bad timecodes)
  are thrown as tool-call errors; panel failures (`sequence not found`,
  `encodeSequence` yielding no job id) come back as error envelopes.

### `export_job_status`

- **Input:** `{ "jobId": string }`
- **Result:** `{ "jobId": string, "state": string, "progress": number, "outputPath": string }`
- Polls the panel on every call; unknown ids return an error envelope.

### `export_job_cancel`

- **Input:** `{ "jobId": string }`
- **Result:** `{ "jobId": string, "state": "cancelled", "note": string }` —
  the note states the encode may still be running in Adobe Media Encoder;
  stop it from the AME queue UI.
- No-op for already-terminal jobs; unknown ids return an error envelope.

### `export_job_list`

- **Input:** none
- **Result:** `{ "jobs": [...] }` — recent jobs, newest first, capped at 50.
- Example job: `{ "id": "…", "sequenceName": "Seq1", "presetPath": "…",
  "outputPath": "…", "state": "done", "progress": 100, "note": "",
  "startedAt": "…", "updatedAt": "…" }`

## One-click edit tools (Premiere plugin)

Seven tools powering the CEP panel's Quick Actions buttons — the same
pipelines are available to Claude. **Naming convention** (new tools only;
all older names are byte-identical and untouched): `{feature}_{action}`,
where `{feature}` is the panel feature name. Full capability matrix, honest
ExtendScript limits, and the Windows verification checklist live in
`docs/PANEL_FEATURES.md`.

### `silence_detect`

- **Input:** `{ "noiseDb": number = -30, "minDur": number = 0.5 }`
- **Result:** `{ "spans": [{ "start": seconds, "end": seconds }], "spanCount", "totalSilenceSec", "clipsAnalyzed", "filesAnalyzed", "perFile", "note" }` — timeline-mapped, merged spans from ffmpeg `silencedetect` on each audio clip's source media.

### `silence_ripple_delete`

- **Input:** `{ "noiseDb" = -30, "minDur" = 0.5, "dryRun" = false }`
- **Result:** `{ "ok", "spansProcessed", "clipsRazored", "clipsRemoved", "clipsShifted", "note" }`
- Real ripple delete: `razorClip` at span boundaries → `remove()` the silence
  → `move()` everything after left (last span first). Removes the range from
  **all tracks** (talking-head / A-roll only). `dryRun: true` previews spans
  without touching the timeline.

### `reframe_apply`

- **Input:** `{ "clipNames"?: string[] }` (omit = all video clips)
- **Result:** `{ "clipsApplied", "clipsSkipped", "failures", "sequenceFrameSize", "sequenceSettingsWritable", "honestNote" }`
- Applies the Auto Reframe effect via the feature-detected QE DOM (the
  official API cannot add effects). **Honest limit:** the sequence frame size
  cannot be changed via scripting (`sequenceSettingsWritable` is always
  `false`); use Sequence > Auto Reframe Sequence for true vertical.

### `lut_apply`

- **Input:** exactly one of `{ "cubePath": string }` / `{ "referenceSlug": string }`, plus optional `{ "clipNames"?: string[] }`
- **Result:** `{ "lutInstalled", "lookName", "clipsApplied", "failures", "note" }`
- Installs the `.cube` into Premiere's Creative LUTs folder (existing
  `installLutFile`) and applies it as the Lumetri Look on clips, adding
  Lumetri Color first when missing (QE, feature-detected). If the Look is
  missing from the dropdown, restart Premiere so it rescans the folder.

### `transcribe_sequence`

- **Input:** none
- **Result:** `{ "text", "wordCount", "words": [{ "text", "start", "end" }] (timeline seconds, capped at 2000), "clipsTranscribed", "filesTranscribed" }`
- Whisper-transcribes each audio clip's source file locally; words are mapped
  to timeline time.

### `captions_create`

- **Input:** `{ "style"?: {...}, "trackIndex" = 1, "width" = 1920, "height" = 1080, "fps" = 30 }`
- **Result:** `{ "webmPath", "srtPath", "wordCount", "placed", "track", "usage" }`
- Transcribe → HyperFrames transparent WebM (+ editable SRT sidecar) →
  import + place at timeline start on V2. Placement failure is reported with
  the files still delivered.

### `transitions_apply`

- **Input:** `{ "style": "whip-pan"|"glitch"|"flash"|"light-leak"|"zoom-punch"|"dip-to-black"|"dip-to-white"|"cross-dissolve", "at" = "each-cut"|"playhead", "trackIndex" = 1 }`
- Overlay styles resolve a matching library asset and are placed at every V1
  cut (or the playhead). **Honest limit:** `dip-to-black`, `dip-to-white`,
  `cross-dissolve` are native NLE transitions with no ExtendScript API — the
  tool refuses with a plain-language error instead of faking it.
