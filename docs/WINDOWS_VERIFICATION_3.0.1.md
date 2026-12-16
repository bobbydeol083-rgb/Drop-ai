# Drop AI 3.0.1 — Windows Verification Checklist

Build: `Drop-AI-3.0.1-windows.zip` (extract-once). None of the items below can
run on the Linux build machine (no Adobe apps, no Electron GUI there) — the
boss's Windows machine is the real test.

## Install ritual (do this first, every time)

1. **Tray-quit the old launcher completely** (tray icon → Quit; closing the
   window is not enough).
2. Extract the new zip, run `Drop AI.exe`.
3. **Overview tab → reinstall the CEP panel** (Premiere target dir is still
   `DropAI`; this refreshes in place). This step carries the heartbeat fix,
   the `clientId` flap fix, and all new panel buttons — the exe alone does
   not deliver them.
4. Restart Premiere Pro (and Animate, if testing it).

## 1. Flap fix (the connect/disconnect oscillation)

5. Watch the launcher's Premiere card for 2+ minutes — it must stay
   **Connected**, no green→orange→green oscillation.
6. Trigger a reconnect (restart Premiere, or briefly toggle the network) —
   the card must stay Connected through it.
7. Open the launcher log tab after a reconnect — you should see
   `replaced half-open duplicate panel (host 'premiere', clientId panel-...)`.
8. If flapping still occurs, paste the **launcher log tab** output — do not
   theorize further without it.

## 2. One-click panel features (all buttons must do real work now)

9. **Silence Cutter** — open a talking-head sequence, click it: spans appear
   with checkboxes → ripple-delete the selection → A/V stays in sync.
   (Honest limit: removes across all tracks — best for A-roll/talking head.)
10. **Auto Reframe** — click it: effect applies per clip. The panel states
    plainly the sequence is still 16:9 (sequence frame-size change is
    impossible via the API — use Sequence > Auto Reframe Sequence).
11. **Style Transfer** — pick a reference → installs the LUT → applies to all
    clips. If the Look isn't in the dropdown yet, restart Premiere once.
12. **Transcribe** — click it → Whisper runs → Import the generated SRT as
    native captions.
13. **Captions** — click it → styled WebM caption overlay renders → placed on
    V2 at the timeline start.
14. **Transitions** — click it → opens the Library filtered to Transitions;
    overlay-style transitions (whip/glitch/flash) place at V1 cuts.
    `cross-dissolve` must FAIL with a plain-language error (native NLE
    transitions are impossible via the API — it refuses instead of faking).
15. In Claude Desktop: all **19 Premiere tools** respond
    (12 originals unchanged + 7 new: `silence_detect`,
    `silence_ripple_delete`, `reframe_apply`, `lut_apply`,
    `transcribe_sequence`, `captions_create`, `transitions_apply`).

## 3. Library

16. Panel → click the **Library** card → full Library view opens (Back,
    search, category tabs, cards).
17. Add a video asset in the launcher Library tab → within ~1 min the panel
    card shows an **animated GIF** (check
    `%APPDATA%\DropAI\panel\previews\`).
18. Click **Place** → spinner → "Placed ✓" → clip lands at the playhead on
    V2. Try with no active sequence → error note + Retry.
19. Publish a new preset in the backend admin → within 5 min (or launcher
    restart) an **Install** card appears in the panel automatically.
20. Click **Install** → "Downloading…/Installing…" → "Installed ✓" →
    appears as a Place card.
21. Launcher Library-tab download → panel picks it up **without restart**.
22. Claude: `asset_list` / `asset_search` browse, `asset_place` places.

## 4. Google Drive storage (optional — needs the 5-min setup)

23. Fresh launcher, no config → everything works as before (local default);
    log shows `storage backend: local (config: default)`.
24. Follow `docs/STORAGE.md` §Setup (Cloud Console → auth script) → log
    shows `storage backend: gdrive`.
25. Register a Drive asset via `asset_add` with
    `storage: {backend:"gdrive", fileId, fileName}` → panel card reads
    **"Download & Place"**.
26. Click → live `Downloading… N%` → file lands in
    `%APPDATA%\DropAI\assets\cache\gdrive\` → placed at playhead.
27. Click again → instant (cache hit, no re-download).
28. Revoke at myaccount.google.com/permissions → clear auth error (not a
    hang); re-run auth script → works again.

## 5. Plugin Manager

29. Plugins tab: Premiere and Animate listed with **built-in** badges and
    **no Uninstall button**.
30. Install a `.dropai-plugin` file → appears in the list; uninstall it →
    removed. (New plugin *tools* need an MCP-server restart — relaunch
    Claude Desktop / restart the launcher backend — before they appear.)
31. In Claude Desktop: **7 `animate_*` tools** listed. If missing, the
    Animate CEP panel isn't installed/connected — install it from the
    Plugins section and open Animate.
32. `animate_ping` returns connected (needs Animate open with its panel).

## 6. HyperFrames

33. Chrome or Edge installed (headless fallback needs it; override via
    `DORK_DROP_AI_CHROME` env if non-standard). Bundled
    `build-res/ffmpeg-win/ffmpeg.exe` is used automatically.
34. In Claude: `reference_transcribe` on a short clip, then
    `hyperframes_render_captions` with the returned words → WebM + SRT in
    `%APPDATA%\DropAI\hyperframes\`, two new assets tagged `hyperframes`.
35. Import the WebM into Premiere above footage, toggle the transparency
    grid → background transparent, captions bottom-anchored, words popping
    per timing.
36. Import the SRT into Premiere's Text panel → fully editable captions.
