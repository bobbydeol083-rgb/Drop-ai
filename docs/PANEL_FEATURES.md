# Drop AI — One-Click Panel Features

How the CEP panel's Quick Actions buttons work, what the matching MCP tools
do, and — stated plainly — what Premiere's ExtendScript API cannot do.

## New MCP tool naming convention

Existing Premiere tool names are mixed (`get_project_info` next to
`premiere_ping`) and are **byte-identical and untouched**. All NEW tools in
this build follow one convention:

```
{feature}_{action}
```

`{feature}` is the panel feature name (`silence`, `reframe`, `lut`,
`transcribe`, `captions`, `transitions`); `{action}` is the verb phrase.

| Tool | Feature | What it does |
|---|---|---|
| `silence_detect` | Silence Cutter | ffmpeg `silencedetect` on each audio clip's source media → timeline-mapped, merged spans |
| `silence_ripple_delete` | Silence Cutter | detect + razor/remove/ripple-close on the active sequence (`dryRun` to preview) |
| `reframe_apply` | Auto Reframe | apply the Auto Reframe effect to video clips |
| `lut_apply` | Style Transfer | install `.cube` (or materialize from a reference slug) + apply Lumetri Look to clips |
| `transcribe_sequence` | Transcribe | Whisper-transcribe sequence audio → timeline-mapped words |
| `captions_create` | Captions | transcribe → HyperFrames transparent WebM (+SRT) → import + place on V2 |
| `transitions_apply` | Transitions | place overlay-style transitions at edit points |

## Per-feature: implemented vs. honestly impossible

### 1. Silence Cutter — `silence_detect` / `silence_ripple_delete` + panel button

**Real and implemented.**
- Detection reuses the existing `detectSilence` ffmpeg helper in
  `@drop-ai/reference` (not reinvented); new pure helpers `mergeSpans` /
  `mapSpansToTimeline` map source-file spans onto timeline seconds.
- Deletion is a genuine ripple delete built from documented primitives:
  `Track.razorClip` at span boundaries → `TrackItem.remove()` for the silence
  segment → `TrackItem.move()` to shift everything after left (gap closed).
  Spans are processed last-to-first so earlier timeline positions stay valid.
- The panel button shows every span with a checkbox (untick to keep), then
  ripple-deletes the selection — no fake "success": every ExtendScript call is
  feature-detected (`razorClip`/`remove`/`move`) and reports an honest error
  when the host lacks it.

**Honest limits.**
- The range is removed from **all tracks** (video + audio) to keep sync.
  Designed for talking-head / A-roll dead-air removal — do NOT use on
  multi-cam music edits where the video must keep playing.
- Detection runs per source audio file; pure timeline gaps (no audio clip)
  are not detected.
- Markers, keyframes outside clips, and nested-sequence internals are not
  shifted by the ripple.

### 2. Auto Reframe — `reframe_apply` + panel button

**Real and implemented:** applies the Auto Reframe effect to all (or named)
video clips. Effect application is the one place this build knowingly uses
the **unofficial QE DOM** (`app.enableQE()` + `addVideoEffect`), because the
official ExtendScript DOM has *no* API to add effects to clips — there is no
official alternative. It is strictly feature-detected: when QE is unavailable
the tool reports `qeAvailable: false` and applies nothing (this deliberately
deviates from the "avoid QE" note in
`knowledge/adobe-extendscript/premiere-api.md`, with the rationale recorded
here).

**Honestly impossible:** changing the SEQUENCE frame size (e.g. 1920×1080 →
1080×1920) via scripting. `Sequence.getSettings()` is read-only in practice
— there is no `setSettings` in the official DOM, and the tool probes for it
at runtime and reports `sequenceSettingsWritable: false`. For a true vertical
sequence use Premiere's **Sequence > Auto Reframe Sequence** (a modal
workflow ExtendScript cannot drive), then fine-tune each clip's reframing in
Effect Controls. The panel and tool both say this in plain language.

### 3. Style Transfer — `lut_apply` + panel button

**Real and implemented.** The missing apply step now exists end to end:
`reference_analyze` → `reference_materialize_lut` → `lut_apply` (or the panel
button: pick a reference → launcher materializes the `.cube` and installs it
via the existing `installLutFile` into Premiere's user Creative LUTs folder →
ExtendScript applies it as the Lumetri **Look** on every video clip, adding
Lumetri Color first when missing via the feature-detected QE path).

**Honest limits.**
- The Look must appear in Lumetri's Creative > Look dropdown. Premiere
  rescans the user LUTs folder on launch — if the Look is missing from the
  dropdown, **restart Premiere** and retry. The tool reports per-clip
  success/failure; a missing dropdown entry is reported, not hidden.
- Effect/property display names are localized; on non-English Premiere the
  Lumetri/look lookup may fail and the error says so.

### 4. Transcribe / Captions — `transcribe_sequence` / `captions_create` + panel buttons

**Real and implemented.**
- Transcribe: each audio clip's source file is Whisper-transcribed locally
  (existing `transcribeVideo`), words mapped to timeline seconds via the new
  `mapWordsToTimeline`. The panel imports the generated SRT into the project
  as native editable captions.
- Captions: chains transcription → `hyperframes.renderCaptions` (transparent
  WebM) + SRT sidecar (shared `wordsToSrt` in `@drop-ai/common`) → imports
  the WebM and places it at the timeline start on V2. Placement failure is
  reported with the files still delivered — never a fake "placed".

### 5. Transitions — `transitions_apply` + panel button

**Real and implemented for overlay-style transitions** (whip-pan, glitch,
flash, light-leak, zoom-punch): resolves a matching transition asset from
the library and places it at every V1 cut (or the playhead) via
`importAndInsertOnTrack`. The panel's Transitions button opens the Library
filtered to the Transitions category for one-click placement at the playhead
(existing machinery, now wired).

**Honestly impossible:** native NLE transitions at edit points (Dip to
Black, Dip to White, Cross Dissolve). Premiere's ExtendScript DOM exposes **no
API** for edit-point transitions, and no reliable QE equivalent exists — so
`transitions_apply` refuses these with a plain-language error telling the
user to drag the transition from Effects > Video Transitions. This is
deliberate: a fake "transition applied" would be worse than no tool.

## Architecture notes

- Panel ↔ launcher heavy lifting (ffmpeg, Whisper, HyperFrames, LUT
  materialization) goes through the file bridge in `<dataDir>/panel/`
  (`<kind>-request.json` / `<kind>-result.json`), handled by
  `watchPanelRequests()` in `packages/launcher/panel-sync.js` — the same
  pattern as the b-roll watcher. The launcher must be running for the panel
  buttons (the MCP tools need the relay + panel anyway).
- New ExtendScript in `plugins/premiere/jsx/premiere-lib.jsx` follows the
  existing contract: ES3, every function returns a JSON string, never throws.
- No inline styles/scripts were added to panel HTML/JS (CSP) — new UI uses
  the `.action-*` CSS classes in `cep/index.html`.

## Verification checklist (boss's Windows machine)

ExtendScript/CEP cannot run on the Linux VM — verify each item below in
Premiere Pro with the launcher running and the panel reinstalled from the
new build's Overview tab.

- [ ] **Silence Cutter:** open a talking-head sequence → click Silence Cutter
      → spans appear with checkboxes → untick one → Ripple-delete selected →
      dead air is gone from ALL tracks, gaps closed, A/V still in sync.
- [ ] **Silence dry-run (Claude):** `silence_ripple_delete` with
      `dryRun: true` returns spans without touching the timeline.
- [ ] **Auto Reframe:** click Auto Reframe on a 16:9 sequence → clips get the
      Auto Reframe effect (check Effect Controls) → the panel states plainly
      that the sequence itself is still 16:9 and names Sequence > Auto
      Reframe Sequence for true vertical.
- [ ] **Style Transfer:** deconstruct a reference (`reference_analyze`) →
      click Style Transfer → pick the reference → every video clip gets the
      Look. If the Look is missing from the dropdown: restart Premiere,
      retry — then it must appear.
- [ ] **Transcribe:** click Transcribe → word list appears → Import SRT into
      Premiere → captions land in the Project panel.
- [ ] **Captions:** click Transcribe, then Captions → Place overlay on V2 →
      transparent WebM sits at the timeline start on V2 with styled captions.
- [ ] **Transitions:** click Transitions → Library opens filtered to
      Transitions → place an overlay at the playhead. In Claude:
      `transitions_apply` with `style: "cross-dissolve"` must FAIL with the
      honest "cannot be automated" message (not a fake success).
- [ ] **MCP names:** all 19 Premiere tools listed (12 old byte-identical +
      7 new) respond in Claude Desktop.
- [ ] **Launcher log:** no errors from `watchPanelRequests` during the above.
