# Drop AI — Storage backends: Google Drive as live asset storage

> **Boss decision needed (flagged, not blocking):** whose Google Drive holds the
> assets, and which auth method to use. The implementation below is built for
> the **recommended** path — **OAuth 2.0 on your own Google account** — and the
> default stays **local disk**, so nothing changes until you decide. The
> service-account alternative is documented at the bottom.

## What this is

Heavy asset files (B-roll, .mogrt packs, LUTs) can live on Google Drive
instead of the machine's disk. The asset catalog (launcher manifest /
`panel-assets.json`) stores **Drive file IDs + metadata**; the launcher (and
the CEP panel one-click flow) downloads a file **on demand, with progress**,
caches it locally, verifies its checksum, then places it into
Premiere/AE through the existing place pipeline.

New package: `@drop-ai/storage` (`packages/storage/`) — pure Node, **zero new
npm dependencies**.

```
packages/storage/
  index.js          public surface
  config.js         loadStorageConfig / writeStorageConfig (0600), env overrides
  backends.js       LocalBackend + GoogleDriveBackend (Drive v3 REST, injectable HTTP)
  manager.js        createStorageManager — backend-per-asset, ensureLocal(), local cache
  fetch-bridge.js   watchAssetFetchRequests — panel↔launcher file protocol w/ progress
  scripts/gdrive-auth.js   one-time OAuth consent helper (node builtins only)
```

### Data flow (one-click Place in the CEP panel)

```
Panel click "Download & Place"
  → panel writes <dataDir>/panel/asset-fetch-request.json { assetId }
  → launcher watchAssetFetchRequests() picks it up
  → storageManager.ensureLocal(asset)
      local asset  → manifest path returned as-is (unchanged behavior)
      Drive asset  → metadata lookup → cache hit? return cached path
                     else stream download (progress) → md5 verify → cache
  → launcher writes asset-fetch-progress.json (while downloading)
  → launcher writes asset-fetch-result.json { ok, localPath }
  → panel polls, then runs the existing ExtendScript import+insert with localPath
```

Cache: `<dataDir>/assets/cache/gdrive/<fileId>.<md5-16>.<ext>` (0700).
The checksum in the file name auto-invalidates the cache when the Drive file
changes; stale variants are pruned.

The MCP `asset_place` tool takes the same path: the MCP server builds one
storage manager at boot and passes it to the Premiere plugin's tool
(`deps.storage`), so `asset_place` on a Drive asset downloads it first.
Tool names are unchanged.

## Auth: OAuth 2.0 (recommended) vs service account

| | **OAuth 2.0 — desktop app (RECOMMENDED)** | Service account |
|---|---|---|
| Whose Drive | **Yours** — the boss's own Google account. Files stay exactly where you put them; nothing to re-upload or re-share. | The service account's own Drive (a separate identity). Every asset folder must be shared with the SA, or assets must live in a Shared Drive. |
| Setup | One-time browser consent (~5 min), then the launcher refreshes tokens silently. | Create SA, download JSON key, share every folder / set up a Shared Drive, grant domain-wide delegation if needed. |
| Secret to protect | Refresh token (revocable in one click at myaccount.google.com/permissions). | SA private key JSON (if leaked, anyone can act as the SA until the key is deleted). |
| Team use | Per-user: each machine consents with its own account. | Better fit: one SA + Shared Drive for a team library. |
| Failure modes | Refresh token revoked/expired → clear error telling you to re-run the auth script. | Key rotation discipline; sharing misconfigurations ("file not found" that is really "not shared"). |

**Recommendation: OAuth 2.0.** This is a single-user product running on the
boss's machine against the boss's Drive — OAuth is less setup, fewer moving
parts, and the files never leave his account. Implement the service-account
path only if a shared team library on a Shared Drive becomes a requirement.

### Scopes

`https://www.googleapis.com/auth/drive.readonly` — least privilege. Drop AI
never writes to your Drive. (Uploading assets to Drive is done by you, in the
Drive web UI or Drive for Desktop.)

## Setup walkthrough (OAuth 2.0, ~5 minutes, one time)

Do this on the machine whose Drive holds the assets (the boss's Windows PC),
signed in to the Google account that owns the asset files.

### 1. Create the OAuth client (Google Cloud Console)

1. Go to <https://console.cloud.google.com/> → create (or select) a project,
   e.g. `drop-ai-assets`.
2. **APIs & Services → Library** → search **Google Drive API** → **Enable**.
3. **APIs & Services → OAuth consent screen**:
   - User type: **External** → Continue.
   - App name: `Drop AI`, user support email: your email → Continue.
   - Scopes: add `.../auth/drive.readonly` (or leave empty; the consent URL
     requests it) → Continue.
   - Test users: add your Gmail address → Continue.
   - ⚠️ **Publishing status: keep "Testing".** In Testing, refresh tokens for
     unverified apps **expire after 7 days** — you'll re-run the auth script
     weekly. To stop that, either publish the app (Google verification is
     required for the sensitive `drive.readonly` scope) or accept the weekly
     re-consent. For a single-user setup this is usually fine.
4. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Desktop app**, name `Drop AI launcher`.
   - Copy the **Client ID** and **Client secret**.

### 2. Run the one-time consent script

In the Drop AI folder (Node 20+ required):

```powershell
node packages/storage/scripts/gdrive-auth.js `
  --client-id <YOUR_CLIENT_ID> `
  --client-secret <YOUR_CLIENT_SECRET>
```

- It prints a Google consent URL → open it, sign in with the Drive-owner
  account, approve **read-only** Drive access.
- A local page says "Drop AI is authorized".
- The script writes `<dataDir>/storage/storage.json` with **0600**
  permissions (`%APPDATA%\DropAI\storage\storage.json` on Windows):

```json
{
  "backend": "gdrive",
  "gdrive": {
    "clientId": "...",
    "clientSecret": "...",
    "refreshToken": "..."
  }
}
```

**Never commit this file, never paste it into chat.** Treat the refresh token
like a password. Revoke anytime at
<https://myaccount.google.com/permissions>.

### 3. Restart the launcher

The launcher log (`storage` section) should show:

```
storage backend: gdrive (config: file)
Google Drive credentials present — remote assets download on demand
```

### 4. Register a Drive asset

Via the MCP `asset_add` tool (Claude Desktop) or `dropai:assetAdd` IPC:

```
asset_add({
  type: "broll",
  name: "Aerial coastline",
  storage: {
    backend: "gdrive",
    fileId: "1AbC…",          # from the Drive share URL
    fileName: "coastline.mp4" # used for extension validation
  },
  tags: ["broll", "aerial"]
})
```

The `fileId` is the long id in the Drive URL:
`https://drive.google.com/file/d/<FILE_ID>/view`. The file must be **owned
by (or shared with)** the account you consented with.

### 5. One-click Place from the CEP panel

The asset card shows **"Download & Place"**. Click → the button shows live
`Downloading… 42%` → the file lands in
`%APPDATA%\DropAI\assets\cache\gdrive\` → it's imported and inserted at the
playhead. Second click is instant (cache hit).

## Configuration reference

`loadStorageConfig()` resolution (later wins):

| Source | Keys |
|---|---|
| `%APPDATA%\DropAI\storage\storage.json` (0600) | `backend`, `gdrive.{clientId,clientSecret,refreshToken}` |
| Environment | `DROP_AI_STORAGE_BACKEND` (`local`\|`gdrive`), `DROP_AI_GDRIVE_CLIENT_ID`, `DROP_AI_GDRIVE_CLIENT_SECRET`, `DROP_AI_GDRIVE_REFRESH_TOKEN` |

Default: `local` — every existing behavior is byte-for-byte unchanged when
Drive is not configured.

### How the launcher obtains/refreshes tokens

1. At boot the launcher loads the config (file → env).
2. `GoogleDriveBackend.getAccessToken()` mints a short-lived access token
   from the stored refresh token via `POST oauth2.googleapis.com/token`,
   caches it until ~60s before expiry, and reuses it for all Drive calls.
3. A `401` triggers exactly one forced refresh + retry; a failed refresh
   surfaces `drive_auth` with "re-run scripts/gdrive-auth.js" — never a raw
   token in logs or errors.

## Service-account alternative (documented, not implemented)

If you later want a **team library** on a Shared Drive: create a service
account, download its JSON key, share the Drive folder(s) with the SA's
email (or use a Shared Drive with the SA as member), then extend
`GoogleDriveBackend` with JWT-bearer assertion auth (`getAccessToken`
signs a JWT with the SA private key instead of the refresh-token POST).
Everything downstream (`ensureLocal`, cache, panel flow, `asset_place`)
works unchanged — only the token-minting step differs.

## Troubleshooting

| Symptom | Cause → fix |
|---|---|
| `Google Drive selected but credentials are missing` | `storage.json` absent and no `DROP_AI_GDRIVE_*` env — run `scripts/gdrive-auth.js`. |
| `token refresh failed (HTTP 400/401)` | Refresh token revoked/expired (or the 7-day Testing expiry) — re-run the auth script. |
| `Drive file not found` | Wrong fileId, file deleted/trashed, or not visible to the consent account. |
| `Drive access denied (403)` | File isn't shared with the consent account. Share it or move it into the owner's Drive. |
| `cannot place "X" — it is a Google Workspace file` | Google Docs/Sheets/Slides can't go on a timeline — export to a media format in Drive first. |
| `checksum mismatch` | Corrupted download — the partial file is deleted; retry. |
| Panel stuck on "Downloading… 0%" | Launcher not running (or old launcher without the fetch bridge) — the panel stalls out after 10 min with a clear message. |

## Verification checklist (boss's Windows machine)

See the worker report — the short version: default local behavior unchanged;
`storage` log lines appear at boot; `asset_add` with a Drive `fileId`
registers; panel card reads "Download & Place"; progress shows; second place
is instant (cache); `asset_place` MCP tool works on the Drive asset; revoke
the token at myaccount.google.com/permissions and confirm the panel shows a
clear auth error, then re-run the auth script.
