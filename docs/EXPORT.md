# Drop AI — Job-based AME export (Phase 3)

Export a Premiere Pro sequence through **Adobe Media Encoder** as a background
job, driven by four MCP tools: `export_sequence_start`, `export_job_status`,
`export_job_cancel`, `export_job_list`.

## How it works

`encodeSequence()` only **queues** a job in Adobe Media Encoder — it returns
the Adobe job-ID string immediately and never blocks (ExtendScript is
single-threaded, so blocking is not an option). Progress arrives
asynchronously through Premiere's encoder events, which the CEP panel binds
once per session (`app.encoder.bind('onEncoderJobQueued', …)` etc.) and uses
to maintain a panel-side job table (`{jobId: {state, progress}}`).

```
MCP client
  │ export_sequence_start {sequenceName, presetPath, outputPath, in/outTimecode?}
  ▼
mcp-server validates (preset .epr exists, output dir writable) and queues
  │ __dropai.exportSequence(name, preset, output, inTicks, outTicks)  [60s exec timeout]
  ▼
CEP panel: app.encoder.launchEncoder() → encodeSequence() → startBatch()
  │ returns {jobId} immediately
  ▼
onEncoderJobQueued / onEncoderJobProgress / onEncoderJobComplete|Error|Canceled
  update the panel-side table
  ▲
  │ export_job_status {jobId}  → polls the panel table every call
  │ export_job_cancel {jobId}  → local cancel (see honest limits)
  │ export_job_list            → recent jobs, newest first, cap 50
```

The MCP-side registry (`plugins/premiere/mcp/export-jobs.js`) mirrors the
panel table. Job states: `queued` → `encoding` → `done` / `failed`, plus two
local-only states:

- **`interrupted`** — the relay ping threw or reported `premiere: false`
  while a job was `encoding`. The encode's fate is genuinely unknown (AME may
  still be rendering), so it is marked interrupted rather than stuck on
  `encoding` forever.
- **`cancelled`** — assigned locally by `export_job_cancel` (see below).

The registry is **in-memory only**: jobs do not survive an MCP server
restart. The panel-side table lives as long as the CEP panel session.

## Preset requirements

`presetPath` must be an existing `.epr` export-preset file. There is no
fallback: passing a format name (`"H.264"`) instead of a preset path makes
`encodeSequence` return no job id, so the tool rejects it up front. Create one
in Premiere via **Export > Media > Save Preset**. Prefer presets saved from
**Adobe Media Encoder's** preset folder over Premiere's install-folder
presets — the former are known-good for `encodeSequence`.

The `outputPath` parent directory must exist and be writable (checked before
queueing).

## Ranges (in/out timecodes)

The real `encodeSequence` takes a `workArea` integer, **not** start/end times:

- `0` = `ENCODE_ENTIRE`, `1` = `ENCODE_IN_TO_OUT`, `2` = `ENCODE_WORK_AREA`
  (also exposed as `app.encoder.ENCODE_*` constants).

When `inTimecode`/`outTimecode` (`HH:MM:SS:FF`) are given, the panel sets the
sequence's in/out points — in **seconds**, per Adobe's own PProPanel sample
(`seq.setInPoint(seconds)`), *not* ticks — queues with `ENCODE_IN_TO_OUT`,
then restores the previous in/out points immediately after the call, mirroring
the sample. The MCP layer converts timecodes to ticks with
`@drop-ai/common` using the **active sequence's** timebase, so export a range
on the active sequence (or confirm both sequences share the timebase).

## Honest API limits

1. **No cancel API.** The documented `Encoder` object exposes
   `encodeFile`, `encodeProjectItem`, `encodeSequence`, `launchEncoder`,
   `setEmbeddedXMPEnabled`, `setSidecarXMPEnabled`, and `startBatch` — no
   `cancelJob`/`removeJob`/`stopBatch`. `export_job_cancel` therefore marks
   the job `cancelled` in Drop AI's registry while the encode **keeps running
   in AME**; stop it from the AME queue UI. (There *is* an
   `onEncoderJobCanceled` event — it fires when the user cancels in AME.)
2. **Queueing ≠ rendering.** `encodeSequence` alone only queues. The panel
   also calls `launchEncoder()` (ensure AME is up) and `startBatch()` (start
   the queue) — both documented methods. Without them, jobs can sit queued
   forever.
3. **removeUponCompletion = 1.** Jobs are removed from the AME queue on
   completion (documented integer flag).
4. **Callback delivery is host-driven.** Progress updates depend on Premiere
   firing the `onEncoderJob*` events to the panel; if events stop arriving,
   `export_job_status` keeps returning the last known state.
5. **`app.encoder` is absent on some builds** (notably Premiere 14.3.1–15 on
   Mac; fixed in 22+). The panel reports an honest error in that case.

## Verified API facts (sources)

| Fact | Source |
|---|---|
| `app.encoder.encodeSequence(sequence, outputPath, presetPath, workArea, removeUponCompletion)` — 5 args; `workArea` integer 0/1/2 = `ENCODE_ENTIRE`/`ENCODE_IN_TO_OUT`/`ENCODE_WORK_AREA`; returns job-ID **String**, or `0` when unsuccessful; `removeUponCompletion` integer (`1` = remove on completion) | [Premiere Pro Scripting Guide 22.5 — Encoder object](https://ppro-scripting.docsforadobe.dev/general/encoder.html) |
| `app.encoder.launchEncoder()` launches AME; `app.encoder.startBatch()` starts its queue; returns `0` on success | same docs page |
| Encoder methods are exactly: `encodeFile`, `encodeProjectItem`, `encodeSequence`, `launchEncoder`, `setEmbeddedXMPEnabled`, `setSidecarXMPEnabled`, `startBatch` — **no cancel method** | same docs page (complete method list) |
| Events subscribed via `app.encoder.bind('onEncoderJobComplete', fn)`; known event names: `onEncoderLaunched`, `onEncoderJobQueued`, `onEncoderJobProgress`, `onEncoderJobComplete`, `onEncoderJobError`, `onEncoderJobCanceled` | [adobe-cep/cep-resources#92](https://github.com/adobe-cep/cep-resources/issues/92) (bind pattern); [sir-editor/superbind](https://github.com/sir-editor/superbind) (event names); [Adobe forums](https://forums.creativeclouddeveloper.com/t/premiere-event-listeners/9918) |
| Adobe's own PProPanel sample passes `app.encoder.ENCODE_IN_TO_OUT` and sets range via `seq.setInPoint(seconds)` / `seq.setOutPoint(seconds)` — **seconds, not ticks** — restoring via `oldInPoint.seconds` immediately after the call | [seed-atara research notes](https://github.com/seed-atara/seed-adobe/blob/HEAD/docs/research/ADOBE_INTEGRATION_NOTES.md) quoting Adobe's sample |
| `.epr` must be an absolute preset-file path; format-name strings are rejected by `encodeSequence` (returns no job id) | [hetpatel-11/adobe_premiere_pro_mcp](https://github.com/hetpatel-11/adobe_premiere_pro_mcp/commit/b6e29c57bb84382e124b13bdd2b90e7bb106c888) |

## Unverified / assumptions

Anything here is implemented defensively and must be confirmed on a real
Premiere install (see checklist).

- **Callback argument shapes.** The `onEncoderJobProgress(jobId, progress)`
  / `onEncoderJobError(jobId, message)` signatures are taken from community
  samples, not official docs. The panel coerces defensively
  (`Number(detail)`, clamped to 0–100) and never throws inside a callback, so
  a different shape degrades to "state without progress" rather than a crash.
- **`bind` idempotency.** The panel registers the five callbacks once per
  panel lifetime (`__dropaiEncoderEventsBound` flag) on the assumption that
  rebinding is harmless but wasteful.
- **Sixth `startQueueImmediately` argument.** Adobe's PProPanel sample is
  quoted as calling `encodeSequence` with a 6th `startQueueImmediately` arg;
  the official docs document only 5. We use the documented 5-arg form plus
  `launchEncoder()`/`startBatch()`.
- **In/out restore timing.** The sample restores in/out points immediately
  after the call; we mirror it. If a Premiere version reads the range lazily
  (after the call returns), the export could silently cover the wrong range.
- **`onEncoderJobCanceled` firing.** Assumed to fire on user cancellation in
  the AME UI; not observable without a live AME.
- **Job-id uniqueness across panel reloads.** Job ids come from Adobe; the
  panel table is keyed by them and resets with the panel session.

## Live-test checklist (user's machine — Premiere required)

Premiere is not installed on the build VM, so none of this has run against
the real host yet.

1. Open a project, load the Drop AI CEP panel, run `premiere_ping` → `premiere: true`.
2. `export_sequence_start` with a real `.epr` preset and writable output dir
   → returns `{jobId}`; AME opens with the job queued.
3. `export_job_status` repeatedly → `queued` → `encoding` with rising
   `progress` → `done` at 100; the output file exists on disk.
4. Range export: `inTimecode`/`outTimecode` → output duration matches the
   range; the sequence's in/out points in Premiere are unchanged afterwards.
5. Failure path: bad preset path → clear error, no job registered.
6. Cancel path: `export_job_cancel` mid-encode → `cancelled` in Drop AI;
   confirm the encode keeps running in AME (documented), then stop it in AME
   → panel fires `onEncoderJobCanceled` (check the next `export_job_status`
   shows `cancelled`).
7. Disconnect: quit Premiere mid-encode → next `export_job_status` shows
   `interrupted`.
8. `export_job_list` after a server restart → empty (in-memory, by design).
