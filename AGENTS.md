# ZotSeek development instructions

<!-- CODEGRAPH_START -->
## CodeGraph

When `.codegraph/` exists at the repository root, use `codegraph_explore` (or
`codegraph explore`) before searching or reading code to understand a feature.
Pass this repository's absolute path as `projectPath`. Do not create or rebuild
an index without the user's instruction. If the tool fails internally, retry
once, then continue with direct source inspection.
<!-- CODEGRAPH_END -->

## Local Qdrant runtime

Keep development binaries and persistent Qdrant data inside this repository:

- Binary directory: `<repo>/runtime-data/qdrant/bin/`
- Linux/macOS executable: `<repo>/runtime-data/qdrant/bin/qdrant`
- Windows executable: `<repo>/runtime-data/qdrant/bin/qdrant.exe`
- Data directory: `<repo>/runtime-data/qdrant/data/`

`runtime-data/` is ignored by Git. Never stage its binaries, data, snapshots or
logs, and never include them in the XPI. Do not install a global Qdrant binary.
Do not replace or clear an existing data directory during setup.

### First-time setup when the executable is missing

1. Check the OS/CPU and whether the executable already exists. Download the
   matching standalone release from the official `qdrant/qdrant` GitHub release
   page only when needed. The Linux x86_64 **musl static build** validated in this project is
   **v1.20.1**. Use the corresponding release asset for other platforms.
   Prefer the musl static build on Linux to avoid requiring the release build
   host's newer glibc. Always check `qdrant --version` before configuring it.
2. Create `runtime-data/qdrant/bin/` and `runtime-data/qdrant/data/`. Extract the
   executable into `bin/` and ensure it is executable on Linux/macOS.
3. In **Zotero → Settings → ZotSeek → Vector database**, select the absolute
   executable path above and the absolute `data/` path. Keep the default port
   `6333`, bound to `127.0.0.1`. Save the paths, then use **Start / test**.
   Development builds (`npm run build:dev`) prefill these repository paths;
   regular XPI builds do not embed the developer's absolute repository path.
4. The plugin starts Qdrant on demand and stops only the process it owns. Do not
   start a second process on the same port or against the same data directory.

Linux x86_64 download example, run from the repository root:

```bash
mkdir -p runtime-data/qdrant/bin runtime-data/qdrant/data
curl -fL --max-time 120 https://github.com/qdrant/qdrant/releases/download/v1.20.1/qdrant-x86_64-unknown-linux-musl.tar.gz -o runtime-data/qdrant/bin/qdrant.tar.gz
tar -xzf runtime-data/qdrant/bin/qdrant.tar.gz -C runtime-data/qdrant/bin
chmod u+x runtime-data/qdrant/bin/qdrant
```

Integration tests must use a temporary, isolated data directory and port. Never
reuse or overwrite the developer's persistent `runtime-data/qdrant/data/` or an
actual Zotero index for tests. SQLite-to-Qdrant overwrite import is a manual
settings action; never trigger it automatically at startup.

## Dependencies and secrets

Install npm packages locally with `npm ci`: dependencies belong in
`node_modules/`, and the project npm cache belongs in `.cache/npm/`. Do not use
global npm installs. `.env.local` may hold development credentials; never print,
commit or bundle those credentials.
