# Local Qdrant and model settings

ZotSeek now uses a standalone Qdrant process for vector storage and ANN retrieval.
SQLite keeps passage text, metadata, coverage and recovery records. Searches do
not load a whole library's vectors into JavaScript. Qdrant may use its own full
scan for tiny segments; larger segments use its HNSW index.

## First-time development setup

Read [AGENTS.md](../AGENTS.md) for the binary download instructions. Development
paths, relative to the repository root, are:

- `runtime-data/qdrant/bin/qdrant` (`qdrant.exe` on Windows)
- `runtime-data/qdrant/data/`

The Linux binary validated here is the official **v1.20.1 musl** build. The GNU
build of that version requires GLIBC_2.43 and does not run on this development
host. All runtime files are ignored by Git and excluded from XPI packages.

Run `npm ci` and `npm run build:dev` for a development build with these paths
prefilled. A normal `npm run build` does not embed the developer's absolute path.
In Zotero Settings → ZotSeek → Vector database, choose the executable and data
root, save paths, then click Start / test. The root contains `storage/`,
`snapshots/`, and the generated `zotseek-qdrant.yaml`. Port 6333 is bound only to
127.0.0.1; choose another port if it is already occupied.

The plugin starts Qdrant on demand and only stops its own process. Stop before
changing paths. Existing data is never automatically moved or erased. Logs show
startup failures, including wrong architecture, missing libraries and occupied
ports. The binary is external to the plugin; Docker is not required.

## Model library

Settings has Overview, Models, Vector database, Indexing and Advanced tabs.

1. In Models, save a service connection with a display name, API base URL and
   optional Bearer key. Connections are shared by multiple models.
2. Choose that connection and the model's purpose: Embedding or Reranker.
3. Fetch models: the results appear in a visible **Available models** dropdown.
   Selecting a result fills **API model ID**. Manual entry is also supported;
   discovery does not reliably report model capabilities.
4. Give the model a friendly display name, test it, then save it. Check **Set as
   default** to activate it, or use the two default selectors above the list.
5. Reranker has its own library and optional default. Choose Off to disable it.

Display names can change without changing API model IDs or vector identities.
Changing an embedding model's URL, API ID, dimensions or prefixes requires a
new identity. Editing credentials does not. Configuration deletion preserves
index data; Clear index is a separate confirmed action. Select a replacement or
None/Off before deleting a default. Downloadable local models remain available;
removing downloaded weights does not delete their index.

## Batch indexing

Each server embedding model has a texts-per-request setting (default 32, range
1–128) and concurrency (default 2, range 1–8). Requests finish independently;
results are mapped back to their original chunks. HTTP 413 splits batches; 429
honors Retry-After with bounded retries. Authentication errors fail directly.

While embedding one ten-paper checkpoint, the next checkpoint is extracted.
Only one future batch is buffered. Writes remain serialized. Pause stops new
work, cancellation aborts requests when AbortController is available, and
completed checkpoints survive a later failure. Timings distinguish extraction
wait, embedding, and Qdrant writes. Concurrency does not guarantee a speedup if
the model server is already saturated.

Collections are isolated by installation namespace and embedding model.
Document search uses Qdrant grouping; passage search returns matching points.
Similar-paper lookup reads only the source paper's vectors, and keyword
backfill retrieves only the specified papers. Mutations have a durable SQLite
journal. A failed or interrupted operation is replayed before serving results.
Rebuild writes a shadow collection and switches its alias only after success.

## Explicit SQLite overwrite import

Vector database → Import an old SQLite index defaults to
`<Zotero data directory>/zotseek.sqlite`. Select another file if needed, click
Detect old index, review its models/counts/dimensions, then Import and overwrite
Qdrant. The importer currently reads the v10 schema used by this branch; older
schemas must first be opened by a compatible ZotSeek version.

Import snapshots SQLite consistently using VACUUM INTO, including committed WAL
content. It uploads existing vectors in pages without calling an embedding
server. Only this installation's ZotSeek aliases are replaced; unrelated
collections are untouched. The source snapshot is retained. An interrupted
publication resumes from its recorded snapshot before searches continue.
Nothing is imported automatically at startup. Connections missing from the
current model library must be configured with the same model identity before
querying that imported vector space.

## Checks

Use Node 24 for the native SQLite integration fixture. The normal unit tests
run without a Qdrant executable; the native integration test is skipped unless
`ZOTSEEK_TEST_QDRANT_BIN` is supplied. For the full native check:

```bash
ZOTSEEK_TEST_QDRANT_BIN="$PWD/runtime-data/qdrant/bin/qdrant" npm test
npm run typecheck
npm run build
npm run check:versions
```

The native test uses an ephemeral port and a temporary data directory. It must
never use `runtime-data/qdrant/data/` or the user's actual Zotero index. DOM tests
exercise model discovery, selection, rename, defaults and deletion; a real
Zotero smoke test is still needed for native preference layout and file pickers.
