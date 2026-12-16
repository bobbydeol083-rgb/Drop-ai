# Drop AI — Preset Library Backend (MERN)

Copyright by Dork Industry.

The cloud backend behind the desktop app's **Library tab**. Boss pushes presets
(music, caption styles, LUTs, fonts, .mogrts, transitions, effects, thumbnail
packs…) through the admin panel; the Electron app fetches the catalog, filter
chips, and downloads from this API. **Free for now — the schema is
subscription-ready** (`plan` on presets, `User` model stubbed) so paid presets
can be added later without a migration.

Preset catalog updates are **independent of desktop app updates**: the app polls
`GET /api/catalog/version` and refreshes when the cloud changes.

## Layout

```
backend/
  server/          Express + Mongoose API
    src/
      models/      Preset, Filter, User (subscription seam)
      routes/      presets (public), filters (public), admin (x-admin-key)
      middleware/  adminAuth, upload (multer), storage helpers
      index.js     app entry
    tests/         API tests (node:test + supertest + mongodb-memory-server)
    uploads/       local file storage (swap for S3/R2 later via lib/storage.js)
  client/          React (Vite) admin panel — presets CRUD + filter manager
```

## Quick start

```bash
# 1. MongoDB running locally (or set MONGO_URI)
# 2. Install
cd backend && npm run install:all
# 3. Configure
cp server/.env.example server/.env   # set ADMIN_KEY, PUBLIC_BASE_URL
# 4. Run API + admin panel
npm run dev
# API: http://localhost:3101   Admin: http://localhost:5174
```

## API

Public (Electron app):

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | liveness |
| GET | `/api/catalog/version` | poll for catalog changes |
| GET | `/api/filters` | filter chips — **fully backend-controlled** |
| GET | `/api/presets?type=&filter=&q=&page=&limit=` | published presets only |
| GET | `/api/presets/:id` | id or slug |
| GET | `/api/presets/:id/download?file=` | streams file, counts download |
| GET | `/api/presets/meta/types` | preset type enum |

Admin (`x-admin-key` header):

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/api/admin/presets` | POST is multipart (`files[]`) |
| PUT/DELETE | `/api/admin/presets/:id` | DELETE unpublishes; `?hard=1` deletes files |
| POST | `/api/admin/presets/:id/files` | append files |
| DELETE | `/api/admin/presets/:id/files/:relPath` | remove one file |
| GET/POST/PUT/DELETE | `/api/admin/filters` | filter chip management |

Preset types: `music, caption-style, lut, font, mogrt, transition, effect,
thumbnail-pack, shot-pack`.

## Electron integration (for the Library tab build)

```js
const BASE = 'https://presets.dropai.example'; // your deployed URL
// 1. Filters (chips) — never hardcode in the app
const { filters } = await fetch(`${BASE}/api/filters`).then(r => r.json());
// 2. Presets under a filter
const { items } = await fetch(`${BASE}/api/presets?filter=transitions`).then(r => r.json());
// 3. Download to %APPDATA%/DropAI/presets/<slug>/
await download(`${BASE}/api/presets/<id>/download?file=<relPath>`, localPath);
// 4. Poll for updates (e.g. on app start)
const { version } = await fetch(`${BASE}/api/catalog/version`).then(r => r.json());
```

Install rules per type (app side): `music`/`lut`/`mogrt` → register in asset
store; `font` → per-user Windows font install (no admin needed on Win10+);
`caption-style` → JSON config for the caption tool.

## Going paid later

1. Add user auth (the `User` model is ready) and issue license keys.
2. Enforce `preset.plan` in `GET /api/presets/:id/download` (the seam is marked).
3. Filter `GET /api/presets` by the caller's plan.

## Deploy

Stateless except MongoDB + the uploads dir. Set `PUBLIC_BASE_URL` to the public
origin, put it behind HTTPS, and keep `ADMIN_KEY` secret. For scale, replace
`src/lib/storage.js` with an S3/R2 implementation — routes don't change.
