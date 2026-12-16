# Premiere Pro ExtendScript API Reference

Condensed, field-tested reference for the ExtendScript objects Drop AI drives
through the CEP panel. Anything marked "verify in your Premiere version" is
believed correct but should be double-checked on the machine you ship to —
Adobe changes the API between major releases.

> Scope: Premiere Pro's ExtendScript host. All scripting runs in the CEP
> panel context (CSInterface `evalScript`).

## Conventions used here

- `Time` values below are shown as `.ticks` strings (e.g. `"6350400000000"`).
- `Boolean`/`String`/`Number` are ExtendScript primitives; the API has no
  classes, Promises, or arrow functions (see Gotchas).

## app

The top-level host object.

- `app.project` — `Project` for the currently open project, or `null` when no
  project is open. Always null-check before touching `.sequences`.
- `app.version` — `String`, e.g. `"24.0"`. Useful for version-gating.
- `app.encoder` — `Encoder` object (see Encoder section; Phase 3 pointer).
- `app.anywhere` — `Anywhere` object for Productions/shared projects; not
  covered here.
- `app.setSDKEventMessage(msg, type)` — post a message to the Events panel.
  `type` is `"info"`, `"warning"`, or `"error"`. Handy for progress updates.
- `app.getProjectViewIDs()` — array of open Project panel view IDs
  (verify in your Premiere version).

## app.project (Project)

- `.name` — `String`, the project file name, e.g. `"Demo.prproj"`.
- `.path` — `String`, absolute path to the open `.prproj` file.
- `.sequences` — `SequenceCollection`: `.numSequences`, indexed `[i]`.
- `.rootItem` — `ProjectItem`, the root bin of the Project panel.
- `.activeSequence` — `Sequence`, or `null` when no sequence/timeline is open.
  Always null-check: a project can be open with no active sequence.
- `.importFiles(fileOrFilesToImport[, suppressUI][, targetBin][, importAsNumberedStills])`
  — imports media; returns `Boolean`. Paths must be absolute (see Gotchas).
  `suppressUI` skips import dialogs when `true`.
- `.getInsertionPoint()` — verify in your Premiere version.

## ProjectItem

An item in the Project panel (bin, clip, or file).

- `.name` — `String`.
- `.type` — `Number`; compare against the `ProjectItemType` enum:
  `ProjectItemType.BIN` (2), `ProjectItemType.CLIP` (1), `ProjectItemType.FILE` (4).
- `.children` — `ProjectItemCollection` for bins: `.numItems`, indexed `[i]`.
- `.getMediaPath()` — `String`, absolute path to the source media file
  (empty for bins and generated items).
- `.nodeId` — `String`, unique id of the item (stable within the project).
- `.treePath` — `String`, e.g. `"MyBin/SubBin"`; the bin path of the item.
- `.findItemsMatchingMediaPath(mediaPath)` — returns matching items
  (verify in your Premiere version).
- `.createSubClip(name, startTimeTicks, endTimeTicks)` — creates a subclip
  (verify in your Premiere version).

## Sequence

An open timeline.

- `.name` — `String`, the sequence name as shown in the Project panel.
- `.sequenceID` — `String`, GUID identifying the sequence.
- `.timebase` — `String`, e.g. `"25"` or `"29.97"`. It is a string, not a
  number — never do arithmetic on it directly.
- `.videoTracks`, `.audioTracks` — `TrackCollection`: `.numTracks`, indexed `[i]`.
- `.getPlayerPosition()` — `Time`, the playhead position.
- `.end` — `Time`, the end of the sequence.
- `.getInsertionPoint()` — `Time`, the current insertion point.
- `.setPlayerPosition(ticksString)` — moves the playhead; ticks as string.
- `.setInPoint(ticksString)`, `.setOutPoint(ticksString)` — set in/out points.
- `.getSettings()` — `SequenceSettings` object (frame size, pixel aspect, …).
- `.createSubsequence(ignoreTrackTargeting)` — nests the sequence
  (verify in your Premiere version).
- `.exportAsMediaDirect(outputPath, presetPath, workAreaType)` — queue a
  direct export without Media Encoder UI. `workAreaType` is one of
  `app.encoder.ENCODE_IN_TO_OUT` (0), `ENCODE_ENTIRE` (1), `ENCODE_WORKAREA` (2).
  Verify in your Premiere version — added in recent releases.

## Track / TrackCollection

- `sequence.videoTracks` / `sequence.audioTracks` — `TrackCollection` with
  `.numTracks` and index access `[i]` (0-based).
- `track.name` — `String`, e.g. `"V1"`.
- `track.clips` — `TrackItemCollection`: `.numItems`, indexed `[i]`.
- `track.insertClip(projectItem, ticksString)` — insert at the given time
  (ticks as string); downstream clips ripple forward.
- `track.overwriteClip(projectItem, ticksString)` — overwrite at the given
  time (ticks as string); existing clips are replaced, nothing ripples.
- `track.getItemAtTime(time)` — verify in your Premiere version.

## TrackItem (clip)

A clip instance on a track.

- `.name` — `String`, the clip name on the timeline.
- `.start`, `.end`, `.inPoint`, `.outPoint`, `.duration` — `Time` objects
  (read `.ticks` for the string form).
- `.components` — `ComponentCollection`: effects applied to the clip.
  `.numItems`, indexed `[i]`; each has `.displayName` and `.properties`.
- `.projectItem` — the source `ProjectItem` in the Project panel.
- `.remove()` — delete the clip from the track. Extra arguments
  (transitions, ripple behavior) vary by version — verify in your Premiere version.
- `.move(newStartTimeTicksString)` — move the clip; ticks as string.
- `.isSelected()` / `.setSelected(state, updateUI)` — selection state.
- `.nodeId` — `String`, unique id.

## Time

- `.ticks` — `String`, the time in ticks, e.g. `"6350400000000"`.
- `Time.TICKS_PER_SECOND` — `"254016000000"`. Ticks are the only lossless
  unit; convert to seconds only for display.
- `.seconds` — `Number`, time in seconds (verify in your Premiere version).

## Lumetri Color via components

Effects live on `clip.components`. To read/write Lumetri:

1. Iterate `clip.components`; find the one whose `displayName` is
   `"Lumetri Color"`. **Gotcha:** `displayName` is localized — on a German
   Premiere it is not "Lumetri Color". Match against a small list of known
   translations or let the user pick.
2. On that component, iterate `.properties`; each has `.displayName`
   (also localized, e.g. `"Exposure"`, `"Contrast"`) and:
   - `.getValue()` — current value.
   - `.setValue(value, updateUI)` — set the value; pass `true` for updateUI.
   - `.isTimeVarying()` — whether the property is keyframed
     (verify in your Premiere version).
3. There is no stable numeric id for Lumetri sliders — display names are the
   lookup key. If a lookup fails, the Premiere version or locale renamed it.

## app.encoder (Phase 3 pointer)

Drop AI Phase 3 will drive exports through the encoder. Pointer only for now:

- `app.encoder.encodeSequence(sequence, outputFilePath, presetPath, workAreaType, removeOnCompletion)`
- Work-area constants: `app.encoder.ENCODE_IN_TO_OUT` (0),
  `ENCODE_ENTIRE` (1), `ENCODE_WORKAREA` (2).
- Job events fire on the encoder: `app.encoder.bind('onEncoderJobComplete', fn)`
  and `'onEncoderJobError'` (verify in your Premiere version).

## Gotchas

- **ExtendScript is ES3.** No arrow functions, no classes, no template
  literals, no destructuring, no `let`/`const` in older hosts. Write plain
  `var` + `function` or the script fails to compile.
- **There is no `JSON` object in ExtendScript.** `JSON.stringify` does not
  exist — result strings must be built by hand (this is why Drop AI's JSX
  layer hand-builds every JSON envelope).
- **Ticks are strings.** `clip.start.ticks` is a string like `"254016000000"`;
  pass strings to `insertClip`, `setPlayerPosition`, etc.
- **`timebase` is a string** like `"25"` or `"29.97"`, not a number.
- **`app.project` is `null` with no project open**, and
  `app.project.activeSequence` is `null` with no open sequence. Null-check both.
- **`importFiles` needs absolute paths.** Relative paths silently fail.
- **Modal dialogs block ExtendScript.** Any open dialog (including import
  dialogs — use `suppressUI`) freezes script execution until dismissed.
- **evalScript failures return an empty string.** No exception, no message —
  a blank result means the JSX threw or never ran. Validate outputs.
- **`displayName` is localized** for components and their properties.
- **Avoid the `qe` (QE) DOM** in shipped code: undocumented, internal, and
  fragile across versions. The PProPanel sample uses it for demos only.
- **`$.sleep(ms)` blocks the whole host UI** — never sleep on the main
  thread in production code.
