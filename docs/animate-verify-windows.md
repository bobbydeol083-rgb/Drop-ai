# Drop AI — Animate plugin: Windows verification procedure

One page. Goal: prove the CEP → JSFL round-trip works on a real machine
(this cannot run on the Linux build VM — no Adobe apps there).

## Prerequisites

- Adobe Animate 2021+ installed (the panel manifest targets CSXS host `FLPR`, version range `[21.0, 99.9]`).
- The Drop AI launcher installed from the latest build (the one-click CEP panel installer supports plugins).
- An Animate document open (any `.fla`, even a blank one).

## Steps

1. **Install the panel.** In the Drop AI launcher, go to the Plugins section and install the Animate plugin's CEP panel (target folder `DropAIAnimate` under `%APPDATA%\Adobe\CEP\extensions\`). This supersedes any manual copy.
2. **Enable unsigned extensions** (one time): registry key `HKCU\Software\Adobe\CSXS.11` → string value `PlayerDebugMode` = `1`.
3. **Open Animate**, then **Window > Extensions > Drop AI**. The panel should show a green dot and "Connected".
4. **Install the spike panel** (diagnostic): copy `plugins/animate/spike/` to `%APPDATA%\Adobe\CEP\extensions\DropAIAnimateSpike\`, restart Animate, then **Window > Extensions > DropAI Animate Spike**.
5. **Watch the spike panel.** On load it runs `__dropai.getDocumentInfo()` and prints the result.

## Expected output

A green block of JSON like:

```json
{
  "ok": true,
  "name": "Untitled-1",
  "path": null,
  "width": 1280,
  "height": 720,
  "frameRate": 24,
  "backgroundColor": "#FFFFFF"
}
```

`ok: true` + your document's real name/dimensions = the round-trip works.

## If it fails, paste this back

1. The exact text in the spike panel (screenshot or copy-paste).
2. Launcher log tab lines mentioning `animate` / `DropAIAnimate`.
3. Animate version (Help > About) and Windows version.
4. Whether the main Drop AI panel (step 3) shows green "Connected" or not.

## Known honest limits

- The evalScript JSFL context has no native `JSON` object — the shipped `animate-lib.jsfl` installs a minimal `JSON.stringify` polyfill. If you see "JSON is not defined", the ScriptPath file did not load: check the panel folder contains `jsfl/animate-lib.jsfl`.
- `animate_export` with profile `video`/`mp4` intentionally returns an error: Export Video has no scriptable JSFL API (GUI + Adobe Media Encoder only). Use profile `swf` for the scriptable path.
