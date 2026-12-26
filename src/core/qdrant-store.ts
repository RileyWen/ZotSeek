/** Qdrant vectors + SQLite text/metadata. No global vector reads in application queries. */
import { vectorStoreSQLite as local, PaperEmbedding } from './vector-store-sqlite';
import { QdrantClient, CollectionSchemaInfo, match, qdrantNamespace, stableUUID } from './qdrant-client';
import { qdrantConfig } from './qdrant-process';
import { getJiebaTokenizer } from './jieba-sparse';
import { getActiveModelId, getModel } from './model-registry';
import { identityFromItem, localItemIDFromIdentity, localLibraryIDFromKey, libraryKeyFromLocalID } from './identity-resolver';
import type { SearchOptions, SearchResult } from './search-engine';
declare const Zotero: any;
const client = new QdrantClient();
const docKey = (e: {
    libraryKey: string;
    itemKey: string;
}) => JSON.stringify([e.libraryKey, e.itemKey]);
export const aliasFor = (modelId: string) => {
    const shared = qdrantConfig().sharedCollection;
    if (shared) return shared;
    return qdrantNamespace() + stableUUID(modelId).replace(/-/g, '');
};
const FULLTEXT_SOURCES = ['fulltext', 'content', 'methods', 'findings', 'section'];
interface RemoteDocStatus {
    all: Map<string, number>;
    fulltext: Map<string, number>;
}
const schemaCache = new Map<string, CollectionSchemaInfo>();
let remoteStatusCache: { collection: string; at: number; data: RemoteDocStatus } | null = null;
function invalidateRemoteCounts() { remoteStatusCache = null; }
async function remoteDocStatus(forceRefresh = false): Promise<RemoteDocStatus | null> {
    const cfg = qdrantConfig();
    if (cfg.mode !== 'remote' || !cfg.sharedCollection)
        return null;
    const now = Date.now();
    if (!forceRefresh && remoteStatusCache && remoteStatusCache.collection === cfg.sharedCollection && now - remoteStatusCache.at < 15000)
        return remoteStatusCache.data;
    try {
        const [all, fulltext] = await Promise.all([
            client.facet(cfg.sharedCollection, 'documentKey', { must: [match('published', true)] }),
            client.facet(cfg.sharedCollection, 'documentKey', { must: [match('published', true), match('textSource', FULLTEXT_SOURCES)] }).catch(() => new Map<string, number>()),
        ]);
        const data: RemoteDocStatus = { all, fulltext };
        remoteStatusCache = { collection: cfg.sharedCollection, at: now, data };
        return data;
    } catch {
        return remoteStatusCache?.collection === cfg.sharedCollection ? remoteStatusCache.data : null;
    }
}
async function getSchema(collection: string): Promise<CollectionSchemaInfo> {
    const cached = schemaCache.get(collection);
    if (cached) return cached;
    const s = await client.schema(collection);
    schemaCache.set(collection, s);
    return s;
}
async function tryBuildSparse(text: string, isQuery: boolean) {
    if (!text) return undefined;
    try {
        const tok = await getJiebaTokenizer();
        const sv = tok.buildSparseVector(text, isQuery);
        return sv.indices.length > 0 ? sv : undefined;
    } catch {
        return undefined;
    }
}
const filterFor = (lk?: string, ik?: string) => ({ must: [...(lk ? [match('libraryKey', lk)] : []), ...(ik ? [match('itemKey', ik)] : [])] });
const JOURNAL = 'qdrant.pending';
let writing: Promise<any> = Promise.resolve();
async function serial<T>(work: () => Promise<T>): Promise<T> {
    const result = writing.then(work);
    writing = result.catch(() => { });
    return result;
}
export async function collectionFor(model: string, dims?: number): Promise<string> {
    const shared = qdrantConfig().sharedCollection;
    const alias = aliasFor(model);
    if (!await client.exists(alias)) {
        if (!dims)
            return alias;
        if (shared) {
            await client.create(alias, dims, { hybrid: true });
            schemaCache.delete(alias);
        } else {
            const physical = `${alias}_d${dims}`;
            await client.create(physical, dims, { hybrid: true });
            try {
                await client.request('/collections/aliases', { actions: [{ create_alias: { collection_name: physical, alias_name: alias } }] });
            }
            catch (e) {
                if (!await client.exists(alias))
                    throw e;
            }
            schemaCache.delete(alias);
        }
    }
    if (dims) {
        const sc = await getSchema(alias);
        if (sc.dims !== dims)
            throw new Error('Qdrant vector dimension mismatch: create a different embedding model identity');
    }
    return alias;
}
async function metadataOnly(rows: PaperEmbedding[], replaceItems = true, skipItemModelsFor?: Set<string> | string[]) {
    const skipSet = skipItemModelsFor ? new Set(skipItemModelsFor) : undefined;
    await local.putBatch(rows.map(e => ({ ...e, embedding: [] })), { replaceItems, ...(skipSet ? { skipItemModelsFor: skipSet } : {}) });
}
async function applyWrite(op: any): Promise<void> {
    if (op.type === 'put') {
        const rows: PaperEmbedding[] = op.rows;
        const model = rows[0].modelId;
        const alias = op.target || await collectionFor(model, rows[0].embedding.length);
        const sc = await getSchema(alias);
        const revision = op.revision;
        const docs = [...new Set(rows.map(docKey))];
        const points = await Promise.all(rows.map(async e => {
            const sparse = sc.hasSparse ? await tryBuildSparse(`${e.title || ''}\n\n${e.chunkText || ''}`.trim(), false) : undefined;
            const vector = sc.namedDense
                ? { dense: e.embedding, ...(sparse ? { sparse } : {}) }
                : e.embedding;
            return {
                id: stableUUID(JSON.stringify([model, docKey(e), revision, e.chunkIndex ?? 0])),
                vector,
                payload: {
                    ...e,
                    text: e.chunkText,
                    embedding: undefined,
                    itemId: undefined,
                    libraryId: undefined,
                    documentKey: docKey(e),
                    revision,
                    published: false,
                },
            };
        }));
        await client.upsert(alias, points);
        // Queries are blocked while this durable journal is present. Replaying any
        // phase is idempotent, including after a remote success / local crash.
        await client.request(`/collections/${alias}/points/payload?wait=true`, { payload: { published: true }, filter: { must: [match('revision', revision)] } });
        if (op.replaceItems)
            await client.remove(alias, { must: [match('documentKey', docs)], must_not: [match('revision', revision)] });
        if (op.rebuild) {
            await stageTable();
            for (const e of rows)
                await Zotero.DB.queryAsync('INSERT INTO zotseek.qdrant_rebuild (body) VALUES (?)', [JSON.stringify({ ...e, embedding: [] })]);
        }
        else
            await metadataOnly(rows, op.replaceItems, op.skipItemModelsFor);
    }
    else if (op.type === 'rebuild') {
        await publishRebuild(op);
    }
    else if (op.type === 'delete') {
        const targets = new Set<string>((op.models as string[]).map(aliasFor));
        for (const col of targets)
            await client.remove(col, op.filter);
        if (op.scope === 'model')
            await local.deleteModelEmbeddings(op.models[0]);
        else if (op.scope === 'item')
            await local.deleteItem(op.libraryKey, op.itemKey);
        else
            await local.deleteChunksForItem(op.libraryKey, op.itemKey, op.modelId);
    }
    else if (op.type === 'clear') {
        await dropOwned();
        await local.clear();
    }
}
export async function recoverQdrantWrites(): Promise<void> {
    await local.init();
    const raw = await Zotero.DB.valueQueryAsync('SELECT value FROM zotseek.metadata WHERE key = ?', [JOURNAL]);
    const pending = raw ? JSON.parse(raw) : null;
    if (!pending)
        return;
    if (pending.type === 'import') {
        const { finishImportedSnapshot } = await import('./qdrant-import');
        await finishImportedSnapshot(pending.backup, pending.staged);
        return;
    }
    await applyWrite(pending);
    await local.setMetadata(JOURNAL, null);
}
async function write(op: any) {
    return serial(async () => {
        await recoverQdrantWrites();
        await local.setMetadata(JOURNAL, op);
        await applyWrite(op);
        await local.setMetadata(JOURNAL, null);
        invalidateRemoteCounts();
    });
}
export async function synchronizeQdrant() { await writing; await recoverQdrantWrites(); }
async function readable() {
    if (typeof window !== 'undefined' && Zotero.ZotSeek?.api?.synchronizeQdrant)
        await Zotero.ZotSeek.api.synchronizeQdrant();
    else
        await synchronizeQdrant();
}
async function models(): Promise<string[]> {
    const list = (await local.getPerModelStats()).map(e => e.modelId);
    const active = getActiveModelId();
    if (active && !list.includes(active))
        list.push(active);
    return list;
}
async function dropOwned() {
    const ns = qdrantNamespace();
    for (const name of await client.collections())
        if (name.startsWith(ns))
            await client.drop(name);
}
export async function putQdrant(rows: PaperEmbedding[], options?: {
    replaceItems?: boolean;
    skipItemModelsFor?: Set<string>;
}) {
    if (!rows.length)
        return;
    const skipList = options?.skipItemModelsFor ? [...options.skipItemModelsFor] : undefined;
    for (const model of [...new Set(rows.map(e => e.modelId))]) {
        const batch = rows.filter(e => e.modelId === model);
        const dims = batch[0].embedding.length;
        if (!dims || batch.some(e => e.embedding.length !== dims || e.embedding.some(n => !Number.isFinite(n))))
            throw new Error('Invalid vectors: refusing to publish an incomplete index');
        const staging = rebuildState();
        await write({ type: 'put', target: staging?.model === model ? staging.physical : undefined, rebuild: staging?.model === model, rows: batch, replaceItems: !!options?.replaceItems, ...(skipList?.length ? { skipItemModelsFor: skipList } : {}), revision: stableUUID(JSON.stringify(batch.map(e => [e.itemKey, e.contentHash, e.indexedAt, e.chunkIndex]))) });
    }
}
export async function queryQdrant(vector: number[], options: SearchOptions = {}, excludedDocs: string[] = [], queryText?: string): Promise<SearchResult[]> {
    await readable();
    const alias = await collectionFor(getActiveModelId());
    if (!await client.exists(alias)) {
        const coverage = await local.getCoverage(getActiveModelId());
        if (coverage.covered > 0)
            throw new Error('An old SQLite index exists. Import it in Vector database settings, or rebuild the index into Qdrant.');
        return [];
    }
    const sc = await getSchema(alias);
    const must: any[] = [match('published', true)];
    const must_not: any[] = [match('libraryKey', 'orphan')];
    if (options.libraryId !== undefined) {
        const lk = libraryKeyFromLocalID(options.libraryId);
        if (!lk)
            return [];
        must.push(match('libraryKey', lk));
    }
    for (const id of options.excludeItemIds || []) {
        const item = Zotero.Items.get(id);
        const ident = identityFromItem(item);
        if (ident)
            excludedDocs.push(docKey(ident));
    }
    if (excludedDocs.length)
        must_not.push(match('documentKey', excludedDocs));
    const sparse = (sc.hasSparse && queryText) ? await tryBuildSparse(queryText, true) : undefined;
    const points = await client.query(
        alias,
        vector,
        { must, must_not },
        options.topK ?? 20,
        !options.returnAllChunks,
        options.minSimilarity ?? 0.3,
        { namedDense: sc.namedDense, sparse },
    );
    return Promise.all(points.map(async (p: any) => {
        const e = p.payload;
        const itemPk = await Zotero.DB.valueQueryAsync('SELECT item_pk FROM zotseek.items WHERE library_key = ? AND item_key = ?', [e.libraryKey, e.itemKey]);
        return {
            ...e,
            chunkText: e.chunkText ?? e.text,
            itemPk: Number(itemPk) || e.itemPk || 0,
            itemId: localItemIDFromIdentity(e) ?? undefined,
            libraryId: localLibraryIDFromKey(e.libraryKey) ?? undefined,
            similarity: p.score,
            matchedChunkIndex: e.chunkIndex ?? 0,
        };
    }));
}
export async function qdrantItemChunks(libraryKey: string, itemKey: string, model = getActiveModelId()): Promise<PaperEmbedding[]> {
    await readable();
    const points = await client.scroll(aliasFor(model), { must: [...filterFor(libraryKey, itemKey).must, match('published', true)] });
    const pk = await Zotero.DB.valueQueryAsync('SELECT item_pk FROM zotseek.items WHERE library_key = ? AND item_key = ?', [libraryKey, itemKey]);
    return points.map(p => {
        const rawVec: any = p.vector;
        const denseVec = Array.isArray(rawVec) ? rawVec : (Array.isArray(rawVec?.dense) ? rawVec.dense : []);
        return {
            ...p.payload,
            chunkText: p.payload?.chunkText ?? p.payload?.text,
            embedding: denseVec,
            itemPk: Number(pk) || 0,
            itemId: localItemIDFromIdentity(p.payload) ?? undefined,
            libraryId: localLibraryIDFromKey(libraryKey) ?? undefined,
        };
    });
}
export async function deleteQdrantModel(modelId: string) {
    await write({ type: 'delete', scope: 'model', models: [modelId], filter: { must: [match('modelId', modelId)] }, modelId });
}
const overrides: Record<string, any> = {
    putBatch: putQdrant,
    put: (e: PaperEmbedding) => putQdrant([e]),
    clear: () => write({ type: 'clear' }),
    getAll: () => { throw new Error('Global vector loading is disabled. Use Qdrant query or the explicit SQLite importer.'); },
    getByLibrary: () => { throw new Error('Global vector loading is disabled'); },
    getByLibraryKey: () => { throw new Error('Global vector loading is disabled'); },
    getItemChunksByIdentity: qdrantItemChunks,
    getByIdentity: async (lk: string, ik: string) => (await qdrantItemChunks(lk, ik)).sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0))[0],
    getChunkTextEmbeddings: async (lk: string, ik: string, model: string) => new Map((await qdrantItemChunks(lk, ik, model)).map(e => [e.chunkText || '', e.embedding])),
    getStats: async () => {
        const st = await local.getStats();
        const remote = await remoteDocStatus(true);
        if (remote && remote.all.size > 0) {
            let totalChunks = 0;
            for (const c of remote.all.values()) totalChunks += c;
            const indexedPapers = remote.all.size;
            const fulltextPapers = remote.fulltext.size;
            return {
                ...st,
                totalPapers: Math.max(st.totalPapers, indexedPapers),
                indexedPapers,
                totalChunks,
                avgChunksPerPaper: indexedPapers > 0 ? totalChunks / indexedPapers : 0,
                fulltextPapers,
                abstractOnlyPapers: Math.max(0, indexedPapers - fulltextPapers),
            };
        }
        return st;
    },
    getCoverage: async (modelId: string) => {
        const cov = await local.getCoverage(modelId);
        const remote = await remoteDocStatus(false);
        if (remote && remote.all.size > 0) {
            return {
                covered: Math.max(cov.covered, remote.all.size),
                total: Math.max(cov.total, remote.all.size),
            };
        }
        return cov;
    },
    getIndexStatusByIdentity: async (identities: Array<{ libraryKey: string; itemKey: string }>) => {
        const localMap = await local.getIndexStatusByIdentity(identities);
        const remote = await remoteDocStatus(false);
        if (!remote)
            return localMap;
        for (const id of identities) {
            const dk = docKey(id);
            const totalChunks = remote.all.get(dk);
            if (!totalChunks)
                continue;
            const mapKey = `${id.libraryKey}|${id.itemKey}`;
            const isFull = remote.fulltext.has(dk);
            const existing = localMap.get(mapKey);
            localMap.set(mapKey, {
                libraryKey: id.libraryKey,
                itemKey: id.itemKey,
                indexedAt: existing?.indexedAt || '',
                wasTruncated: existing?.wasTruncated || false,
                pagesIndexed: isFull ? Math.max(existing?.pagesIndexed || 0, 1) : 0,
                pagesTotal: existing?.pagesTotal || 0,
                chunkCount: Math.max(existing?.chunkCount || 0, totalChunks),
                indexLevel: isFull ? 'fulltext' : 'abstract',
            });
        }
        return localMap;
    },
    isIndexedByIdentity: async (lk: string, ik: string) => {
        if (await local.isIndexedByIdentity(lk, ik))
            return true;
        const remote = await remoteDocStatus(false);
        return remote ? remote.all.has(docKey({ libraryKey: lk, itemKey: ik })) : false;
    },
    isIndexed: async (id: number) => {
        if (await local.isIndexed(id))
            return true;
        const ident = identityFromItem(Zotero.Items.get(id));
        if (!ident)
            return false;
        const remote = await remoteDocStatus(false);
        return remote ? remote.all.has(docKey(ident)) : false;
    },
    deleteItem: async (lk: string, ik: string) => write({ type: 'delete', scope: 'item', libraryKey: lk, itemKey: ik, models: await models(), filter: filterFor(lk, ik) }),
    deleteChunksForItem: async (lk: string, ik: string, modelId?: string) => write({ type: 'delete', scope: 'chunks', libraryKey: lk, itemKey: ik, modelId, models: modelId ? [modelId] : await models(), filter: filterFor(lk, ik) }),
};
for (const method of ['getItemChunks', 'get', 'deleteItemChunks', 'delete'])
    overrides[method] = async (id: number, modelId?: string) => {
        const ident = identityFromItem(Zotero.Items.get(id));
        if (!ident)
            return method.startsWith('get') ? undefined : undefined;
        const target = { getItemChunks: 'getItemChunksByIdentity', get: 'getByIdentity', deleteItemChunks: 'deleteChunksForItem', delete: 'deleteItem' }[method]!;
        return overrides[target](ident.libraryKey, ident.itemKey, modelId);
    };
export const qdrantStore = new Proxy(local, { get(target, key: string) { return overrides[key] || (typeof (target as any)[key] === 'function' ? (target as any)[key].bind(target) : (target as any)[key]); } });
/** A rebuild writes a shadow collection and text staging table, leaving the live alias intact. */
function rebuildState(): any { try {
    return JSON.parse(Zotero.Prefs.get('zotseek.qdrantRebuild', true) || 'null');
}
catch {
    return null;
} }
async function stageTable() { await local.init(); await Zotero.DB.queryAsync('CREATE TABLE IF NOT EXISTS zotseek.qdrant_rebuild (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)'); }
export async function beginQdrantRebuild(model: string, dims: number) {
    await synchronizeQdrant();
    await stageTable();
    const shared = qdrantConfig().sharedCollection;
    if (shared) {
        await collectionFor(model, dims);
        await Zotero.DB.queryAsync('DELETE FROM zotseek.qdrant_rebuild');
        Zotero.Prefs.set('zotseek.qdrantRebuild', JSON.stringify({ model, physical: shared, shared: true }), true);
        return;
    }
    const physical = `${aliasFor(model)}_rebuild_${Date.now().toString(36)}`;
    await client.create(physical, dims);
    await Zotero.DB.queryAsync('DELETE FROM zotseek.qdrant_rebuild');
    Zotero.Prefs.set('zotseek.qdrantRebuild', JSON.stringify({ model, physical }), true);
}
async function publishRebuild(op: any) {
    await local.deleteModelEmbeddings(op.model);
    let offset = 0;
    for (;;) {
        const bodies = await Zotero.DB.columnQueryAsync('SELECT body FROM zotseek.qdrant_rebuild ORDER BY id LIMIT 128 OFFSET ?', [offset]);
        if (!bodies?.length)
            break;
        await metadataOnly(bodies.map((s: string) => JSON.parse(s)), false);
        offset += bodies.length;
    }
    if (!op.shared) {
        const alias = aliasFor(op.model);
        const aliases = (await client.request('/aliases')).aliases;
        const actions: any[] = [];
        if (aliases.some((a: any) => a.alias_name === alias))
            actions.push({ delete_alias: { alias_name: alias } });
        actions.push({ create_alias: { collection_name: op.physical, alias_name: alias } });
        await client.request('/collections/aliases', { actions });
    }
    Zotero.Prefs.clear('zotseek.qdrantRebuild', true);
}
export async function finishQdrantRebuild(success: boolean) {
    await writing;
    const state = rebuildState();
    if (!state)
        return;
    if (!success) {
        // Complete any staged request first; its explicit target remains the shadow collection.
        try {
            await recoverQdrantWrites();
            if (!state.shared)
                await client.drop(state.physical);
        }
        finally {
            Zotero.Prefs.clear('zotseek.qdrantRebuild', true);
        }
        return;
    }
    const op = { type: 'rebuild', ...state };
    await local.setMetadata(JOURNAL, op);
    await publishRebuild(op);
    await local.setMetadata(JOURNAL, null);
}
