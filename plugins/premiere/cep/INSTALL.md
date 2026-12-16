# Drop AI — CEP Panel Manual Install

This installs the "Drop AI" panel extension into Adobe Premiere Pro.
No build step, no npm: copy the `cep-panel/` folder contents and enable
unsigned (debug) extensions.

## 1. Copy the extension files

Copy the **contents** of `cep-panel/` (the `CSXS/`, `icons/`, `js/`, `jsx/`
folders and `index.html`) into the target folder for your OS.

**Windows (per-user, recommended):**

```
%APPDATA%\Adobe\CEP\extensions\DropAI\
```

i.e. `C:\Users\<you>\AppData\Roaming\Adobe\CEP\extensions\DropAI\`

**Windows (alternative, all users):**

```
C:\Program Files\Common Files\Adobe\CEP\extensions\DropAI\
```

**macOS:**

```
/Library/Application Support/Adobe/CEP/extensions/DropAI/
```

The folder name must be exactly `DropAI`. Verify the layout afterwards:

```
DropAI/
├── CSXS/manifest.xml
├── icons/ (4 PNGs)
├── js/CSInterface.js
├── js/main.js
├── jsx/premiere-lib.jsx
└── index.html
```

## 2. Enable unsigned extensions (PlayerDebugMode)

The panel is unsigned, so Premiere must be told to load debug extensions.

**Windows:** open Registry Editor, go to

```
HKEY_CURRENT_USER\Software\Adobe\CSXS.11
```

(create the `CSXS.11` key if it doesn't exist), then add a **String value**
named `PlayerDebugMode` with value `1`.

**macOS:** in Terminal:

```
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
```

## 3. Start the relay, then Premiere

1. Start the Drop AI relay server (it listens on `127.0.0.1:3040` by default;
   the port is configurable server-side via `DORK_PREMIERE_RELAY_PORT`).
2. Restart Premiere Pro.
3. Open the panel: **Window > Extensions > Drop AI**.

The panel should show a green dot and **Connected**. The relay port is shown
next to the status. The activity log at the bottom records connects,
exec calls, and errors.

## 4. Manual test steps (run on your machine — live CEP testing is deferred)

Premiere Pro cannot run on the build VM, so verify on a real machine:

1. **Panel loads:** Window > Extensions > Drop AI opens the panel, shows
   "Drop AI" title, status dot, and the activity log. (If the panel is
   blank, the `MainPath`/`index.html` path is wrong — see troubleshooting.)
2. **Relay connect:** with the relay running, the dot turns green and the log
   shows `Connected to relay.` followed by `Premiere <version> detected.`
3. **Ping/pong:** from the relay side, send `{"id":"t1","type":"ping"}` and
   confirm the panel replies with a `pong` carrying `premiere:true`,
   `busy:false`, and the Premiere version string.
4. **Exec round-trip:** send
   `{"id":"t2","type":"exec","jsx":"__dropai.ping()"}` and confirm an
   `execResult` with `status:"ok"` and a JSON result containing `"version"`.
5. **Error path:** send `{"id":"t3","type":"exec","jsx":"__dropai.getActiveSequenceInfo()"}`
   with no sequence open and confirm `status:"ok"` with
   `{"error":"no active sequence"}` (an uncaught exception would return an
   empty string instead — that must never happen).
6. **Reconnect:** stop the relay, watch the dot turn red and the log show
   backoff retries (1s, 2s, 4s … capped at 30s), then restart the relay and
   confirm it reconnects on its own.

## Troubleshooting

- **Panel not listed under Window > Extensions:** the folder must be named
  exactly `DropAI` under `.../CEP/extensions/`; `PlayerDebugMode` must be `1`
  under `CSXS.11` (not `CSXS.10`); restart Premiere after changing it.
- **Panel opens but is blank:** `CSXS/manifest.xml` `MainPath` must point at
  `./index.html` relative to the extension root; check the folder layout in
  step 1.
- **"premiere-not-connected" / panel shows Disconnected:** the relay server
  is not running on port 3040 (or on the port set via
  `DORK_PREMIERE_RELAY_PORT`). Start the relay first, then watch the panel
  reconnect automatically. If it never connects, check that nothing else is
  bound to 127.0.0.1:3040 and that no firewall blocks localhost WebSockets.
- **Exec calls hang with "Executing command in Premiere…":** an ExtendScript
  call is stuck (e.g. a modal dialog is open in Premiere). Dismiss dialogs in
  Premiere; the busy flag clears when the callback returns.
