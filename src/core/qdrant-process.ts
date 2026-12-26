/** Native Qdrant lifetime or remote Qdrant connection, shared with dialog bundles via Zotero.ZotSeek.api. */
declare const Zotero: any;
declare const __ZOTSEEK_PROJECT_ROOT__: string | null;
declare const ChromeUtils: any;
declare const IOUtils: any;
declare const PathUtils: any;

export type QdrantMode = 'managed' | 'remote';

export interface QdrantConfig {
    mode?: QdrantMode;
    remoteUrl?: string;
    apiKey?: string;
    sharedCollection?: string;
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
    const mode: QdrantMode = raw.mode === 'remote' ? 'remote' : 'managed';
    return {
        mode,
        remoteUrl: typeof raw.remoteUrl === 'string' ? raw.remoteUrl.trim().replace(/\/+$/, '') : '',
        apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
        sharedCollection: typeof raw.sharedCollection === 'string' ? raw.sharedCollection.trim() : '',
        binary: raw.binary || (root ? PathUtils.join(root, 'runtime-data', 'qdrant', 'bin', Zotero.isWin ? 'qdrant.exe' : 'qdrant') : ''),
        dataDir: raw.dataDir || (root ? PathUtils.join(root, 'runtime-data', 'qdrant', 'data') : ''),
        port: Number(raw.port) || 6333,
    };
}

export function saveQdrantConfig(config: QdrantConfig): void {
    if (child || starting)
        throw new Error('Stop Qdrant before changing its paths or port');
    const mode: QdrantMode = config.mode === 'remote' ? 'remote' : 'managed';
    if (mode === 'remote') {
        const url = (config.remoteUrl || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/.+/.test(url))
            throw new Error('Enter a valid remote Qdrant URL starting with http:// or https://');
        Zotero.Prefs.set('zotseek.qdrant', JSON.stringify({
            ...qdrantConfig(),
            ...config,
            mode: 'remote',
            remoteUrl: url,
            apiKey: (config.apiKey || '').trim(),
            sharedCollection: (config.sharedCollection || '').trim(),
        }), true);
        status = 'Remote configured';
        return;
    }
    const absolute = (s: string) => /^\//.test(s) || /^[A-Za-z]:[\\/]/.test(s);
    if (!absolute(config.binary) || !absolute(config.dataDir))
        throw new Error('Choose absolute executable and data directory paths');
    if (!config.binary || !config.dataDir || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535)
        throw new Error('Choose an executable, data directory and port (1024–65535)');
    Zotero.Prefs.set('zotseek.qdrant', JSON.stringify({
        ...config,
        mode: 'managed',
        sharedCollection: (config.sharedCollection || '').trim(),
    }), true);
}

export function qdrantStatus() {
    const cfg = qdrantConfig();
    return { status, running: cfg.mode === 'remote' ? status === 'Remote ready' : !!child, mode: cfg.mode, log: logTail };
}

export async function stopQdrant(): Promise<void> {
    if (qdrantConfig().mode === 'remote') {
        status = 'Remote configured';
        return;
    }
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

async function ready(baseUrl: string, apiKey?: string, path = '/readyz'): Promise<{ ok: boolean; detail?: string }> {
    const AC = typeof AbortController !== 'undefined' ? AbortController : Zotero.getMainWindow?.()?.AbortController;
    const ctrl = AC ? new AC() : null;
    let timer: any;
    const headers: Record<string, string> = {};
    if (apiKey) headers['api-key'] = apiKey;
    try {
        return await Promise.race([
            fetch(`${baseUrl}${path}`, { ...(ctrl ? { signal: ctrl.signal } : {}), headers, redirect: 'error' })
                .then(r => r.ok ? { ok: true } : { ok: false, detail: `HTTP ${r.status} ${r.statusText || ''}`.trim() }),
            new Promise<{ ok: boolean; detail: string }>(resolve => {
                timer = setTimeout(() => { ctrl?.abort(); resolve({ ok: false, detail: 'timed out after 8s' }); }, 8000);
            }),
        ]);
    }
    catch (e: any) {
        return { ok: false, detail: e?.message || String(e) };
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
    const cfg = qdrantConfig();
    if (cfg.mode === 'remote') {
        if (!cfg.remoteUrl)
            throw new Error('Configure the remote Qdrant URL in Settings → ZotSeek → Vector database');
        const probe = await ready(cfg.remoteUrl, cfg.apiKey, '/collections');
        if (!probe.ok) {
            status = `Remote unreachable (${probe.detail || 'unknown error'})`;
            throw new Error(`Remote Qdrant at ${cfg.remoteUrl} failed: ${probe.detail || 'unreachable or rejected API key'}`);
        }
        status = 'Remote ready';
        return;
    }
    if (stopping)
        throw new Error('Qdrant is stopping');
    if (child) {
        if ((await ready(`http://127.0.0.1:${cfg.port}`)).ok)
            return;
        throw new Error('The owned Qdrant process is not ready. Check its log, then restart it.');
    }
    if (starting)
        return starting;
    starting = (async () => {
        if (!cfg.binary || !cfg.dataDir)
            throw new Error('Configure the Qdrant executable and data directory in Settings → ZotSeek → Vector database');
        if ((await ready(`http://127.0.0.1:${cfg.port}`)).ok)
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
            if ((await ready(`http://127.0.0.1:${cfg.port}`)).ok) {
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
