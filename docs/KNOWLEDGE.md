# Drop AI Knowledge RAG

How Drop AI remembers Premiere Pro and your house style: a local,
private retrieval-augmented-generation (RAG) knowledge base. No cloud, no
API keys, no network at runtime.

## How it works

```
Markdown sources ──▶ chunker ──▶ embedder ──▶ LanceDB (local) ──▶ vector search
(seed docs, uploads,      headers-aware,      local model or        embedded,
 rulebooks)               ~2000 chars          test embedder         <data-dir>/lancedb
```

1. **Ingest.** Seed docs ship in `knowledge/` (`premiere-api.md`, rulebook
   templates) and are ingested with `syncSeedKnowledge()`. Users add their
   own rulebooks via `importUpload()` (copies the file into the private
   knowledge dir) or `addText()`/`addFile()`. Re-ingesting a source is
   idempotent: old chunks are deleted before new ones are written.
2. **Chunk.** `chunkMarkdown()` splits on Markdown `#` headers so every chunk
   carries its header path (e.g. `Sequence > Tracks`), then packs sections
   into ~2000-character windows (~500 tokens) with ~200 characters of
   overlap. Window boundaries backtrack to whitespace — words are never split.
3. **Embed.** Each chunk becomes a 384-dim vector via a local transformers.js
   model (`Xenova/all-MiniLM-L6-v2`), mean-pooled and L2-normalized. Tests
   use a deterministic SHA-256 hashing-trick embedder instead (no download).
4. **Store.** LanceDB runs **embedded** — a native library, not a server.
   The table lives at `<data-dir>/lancedb`, chunks in a `chunks` table
   (`id, source, title, section, text, vector`). A small JSON registry
   (`knowledge-registry.json`) tracks sources for listing/removal.
5. **Retrieve.** `search()` embeds the query, runs a LanceDB vector search,
   and returns `{ source, title, section, text, score }` with
   `score = 1 / (1 + distance)` and text truncated to ~1200 chars.

Package: `@drop-ai/knowledge` (`packages/knowledge/`), re-exporting
`createKnowledgeStore`, `createTestEmbedder`, `createTransformersEmbedder`,
`chunkMarkdown`.

## First-run model download and caching

The embedding model is **not** bundled with Drop AI (it would add ~23MB+ to
every install) and is **never** downloaded at construction time.

- `createTransformersEmbedder()` is lazy: constructing it touches nothing —
  no network, no files.
- The first `embed()` call downloads `Xenova/all-MiniLM-L6-v2` (~23MB,
  quantized ONNX) from Hugging Face into `<data-dir>/models` and caches it
  there. **That first run needs one network connection.**
- After the download, `embed()` makes **zero** network calls — inference is
  fully local, forever.

Default cache location: `<data-dir>/models` (see Directories below). Pass
`cacheDir` to relocate it. Set `DORK_DROP_AI_DATA_DIR` to relocate everything
(tests and portable installs use this).

## How users upload rulebooks

Two paths, same store:

- **Launcher UI** — the Drop AI launcher offers an upload surface that calls
  the store's `importUpload()`: the file is copied into the private knowledge
  dir with mode `0600` and ingested.
- **`knowledge_add` MCP tool** — the agent itself can add documents
  (`knowledge_search` queries them, `knowledge_list_sources` lists them).

Rulebooks are plain Markdown. Start from `knowledge/rulebooks/_template.md`:
a header block (`applies_to`, `version`, `owner`) plus numbered rules, each
with a checkable `WHEN` and a concrete `DO`. Keep 5–15 rules per file.

## Directories

`@drop-ai/common` exposes (honoring `DORK_DROP_AI_DATA_DIR` first):

| Function | Default location |
|---|---|
| `getDropAiDataDir()` | Win: `%APPDATA%/DropAI` · macOS: `~/Library/Application Support/DropAI` · Linux: `~/.config/dropai` |
| `getKnowledgeDir()` | `<data-dir>/knowledge` — uploaded files live here |
| `getAssetsDir()` | `<data-dir>/assets` — asset library |

The knowledge dir is created `0700`; uploaded copies are `0600`.

## Privacy

- Everything is local: chunking, embeddings, the vector DB, and the model
  cache all live under the OS app-data dir. Nothing leaves the machine.
- Uploaded rulebooks are copied with mode `0600` into that private dir;
  the registry file is written `0600` too.
- At runtime the store makes zero network calls (after the one-time model
  download). There are no API keys, no telemetry, no cloud sync.

## Failure mode: model can't download

If the first `embed()` cannot fetch the model (no network on first run,
blocked host, corrupt cache), it throws a clear `Error`:

> Drop AI could not load the embedding model "Xenova/all-MiniLM-L6-v2".
> The first run needs one network connection to download it (~90MB) into
> `<data-dir>/models`. Check your connection and try again. Original error: …

(The shipped model is the quantized build, ~23MB in practice.)

**What to do:** connect the machine to the network once and retry the
operation that triggered the embedding (any knowledge search or ingest).
The download resumes into the cache; once it completes, the machine can go
offline permanently. If the download keeps failing, check that
`huggingface.co` is reachable — Drop AI does not bundle or mirror the model.

Note: MCP knowledge tools surface this as a tool error rather than crashing
the server, so the rest of Drop AI keeps working while knowledge search is
unavailable.
