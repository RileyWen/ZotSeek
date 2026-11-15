/** Native Qdrant lifetime is owned by the main plugin, shared with dialog bundles via its API. */
declare const Zotero: any;
declare const __ZOTSEEK_PROJECT_ROOT__: string | null;
declare const ChromeUtils: any;
declare const IOUtils: any;
declare const PathUtils: any;
export interface QdrantConfig {
    binary: string;
    dataDir: string;
    port: number;
}
let child: any = null;
let starting: Promise<void> | null = null;
let stopping = false;
let status = 'Stopped';
let logTail = '';
export function qdrantConfig(): QdrantConfig {
    let raw: any = {};
    try {
        raw = JSON.parse(Zotero.Prefs.get('zotseek.qdrant', true) || '{}');
    }
    catch { /* defaults */ }
    const root = typeof __ZOTSEEK_PROJECT_ROOT__ !== 'undefined' ? __ZOTSEEK_PROJECT_ROOT__ : null;
    return { binary: raw.binary || (root ? PathUtils.join(root, 'runtime-data', 'qdrant', 'bin', Zotero.isWin ? 'qdrant.exe' : 'qdrant') : ''), dataDir: raw.dataDir || (root ? PathUtils.join(root, 'runtime-data', 'qdrant', 'data') : ''), port: Number(raw.port) || 6333 };
}
export function saveQdrantConfig(config: QdrantConfig): void {
    if (child || starting)
        throw new Error('Stop Qdrant before changing its paths or port');
    const absolute = (s: string) => /^\//.test(s) || /^[A-Za-z]:[\\/]/.test(s);
    if (!absolute(config.binary) || !absolute(config.dataDir))
        throw new Error('Choose absolute executable and data directory paths');
    if (!config.binary || !config.dataDir || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535)
        throw new Error('Choose an executable, data directory and port (1024–65535)');
    Zotero.Prefs.set('zotseek.qdrant', JSON.stringify(config), true);
}
export function qdrantStatus() { return { status, running: !!child, log: logTail }; }
export async function stopQdrant(): Promise<void> {
    stopping = true;
    try {
        if (starting)
            await starting.catch(() => { });
        if (child) {
            const proc = child;
            proc.kill(3000);
            await proc.wait();
        }
        child = null;
        status = 'Stopped';
    }
    finally {
        stopping = false;
    }
}
async function ready(port: number): Promise<boolean> {
    const AC = typeof AbortController !== 'undefined' ? AbortController : Zotero.getMainWindow?.()?.AbortController;
    const ctrl = AC ? new AC() : null;
    let timer: any;
    try {
        return await Promise.race([
            fetch(`http://127.0.0.1:${port}/readyz`, { ...(ctrl ? { signal: ctrl.signal } : {}), redirect: 'error' }).then(r => r.ok),
            new Promise<boolean>(resolve => { timer = setTimeout(() => { resolve(false); ctrl?.abort(); }, 800); }),
        ]);
    }
    catch {
        return false;
    }
    finally {
        clearTimeout(timer);
    }
}
export async function ensureQdrant(): Promise<void> {
    // A window has a separate module instance. Always use the main plugin's owner.
    const owner = Zotero.ZotSeek?.api?.ensureQdrant;
    if (owner && owner !== ensureQdrant && typeof window !== 'undefined')
        return owner();
    if (stopping)
        throw new Error('Qdrant is stopping');
    const cfg = qdrantConfig();
    if (child) {
        if (await ready(cfg.port))
            return;
        throw new Error('The owned Qdrant process is not ready. Check its log, then restart it.');
    }
    if (starting)
        return starting;
    starting = (async () => {
        if (!cfg.binary || !cfg.dataDir)
            throw new Error('Configure the Qdrant executable and data directory in Settings → ZotSeek → Vector database');
        if (await ready(cfg.port))
            throw new Error(`Port ${cfg.port} is already in use. Choose a different port; ZotSeek will not take over another process.`);
        const stat = await IOUtils.stat(cfg.binary);
        if (stat.type !== 'regular')
            throw new Error('Qdrant executable is not a regular file');
        await IOUtils.makeDirectory(cfg.dataDir, { createAncestors: true, ignoreExisting: true });
        const configPath = PathUtils.join(cfg.dataDir, 'zotseek-qdrant.yaml');
        const quote = (s: string) => JSON.stringify(s);
        await IOUtils.writeUTF8(configPath, `storage:\n  storage_path: ${quote(PathUtils.join(cfg.dataDir, 'storage'))}\n  snapshots_path: ${quote(PathUtils.join(cfg.dataDir, 'snapshots'))}\nservice:\n  host: "127.0.0.1"\n  http_port: ${cfg.port}\n  grpc_port: null\ntelemetry_disabled: true\n`);
        const { Subprocess } = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
        status = 'Starting';
        logTail = '';
        child = await Subprocess.call({ command: cfg.binary, arguments: ['--config-path', configPath], workdir: cfg.dataDir, stderr: 'stdout', environmentAppend: true, environment: { QDRANT__SERVICE__HOST: '127.0.0.1', QDRANT__SERVICE__HTTP_PORT: String(cfg.port), QDRANT__STORAGE__STORAGE_PATH: PathUtils.join(cfg.dataDir, 'storage'), QDRANT__STORAGE__SNAPSHOTS_PATH: PathUtils.join(cfg.dataDir, 'snapshots'), QDRANT__TELEMETRY_DISABLED: 'true' } });
        const proc = child;
        void (async () => { let s; while ((s = await proc.stdout.readString())) {
            logTail = (logTail + s).slice(-24000);
        } })().catch(() => { });
        void proc.wait().then(() => { if (child === proc) {
            child = null;
            status = 'Stopped';
        } });
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
            if (!child)
                throw new Error(`Qdrant exited during startup. ${logTail.slice(-1200) || 'Open its log for details.'}`);
            if (await ready(cfg.port)) {
                status = 'Ready';
                return;
            }
            await new Promise(r => setTimeout(r, 150));
        }
        proc.kill(1000);
        await proc.wait();
        throw new Error('Qdrant did not become ready within 15 seconds');
    })();
    try {
        await starting;
    }
    catch (e) {
        status = 'Failed';
        throw e;
    }
    finally {
        starting = null;
    }
}
export async function shutdownQdrant(): Promise<void> { await stopQdrant(); stopping = true; }
