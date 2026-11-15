/** Explicit, staged import. Never runs at startup. */
import { QdrantClient, qdrantNamespace, stableUUID } from './qdrant-client';
import { aliasFor } from './qdrant-store';
import { vectorStoreSQLite as local } from './vector-store-sqlite';
declare const ChromeUtils: any;
declare const Zotero: any;
const client = new QdrantClient();
async function open(path: string) {
    const { Sqlite } = ChromeUtils.importESModule('resource://gre/modules/Sqlite.sys.mjs');
    return Sqlite.openConnection({ path, readOnly: true });
}
export async function inspectLegacy(path: string) {
    const db = await open(path);
    try {
        const rows = await db.execute("SELECT model_id, COUNT(*) AS chunks FROM chunks WHERE embedding IS NOT NULL AND length(embedding)>0 GROUP BY model_id");
        const models = await Promise.all(rows.map(async (r: any) => {
            const modelId = r.getResultByName('model_id');
            const sample = await db.execute('SELECT embedding FROM chunks WHERE model_id=? AND length(embedding)>0 LIMIT 1', [modelId]);
            return { modelId, chunks: r.getResultByName('chunks'), dimensions: decode(sample[0].getResultByName('embedding')).length };
        }));
        return { path, models, total: models.reduce((n: number, m: any) => n + m.chunks, 0) };
    }
    finally {
        await db.close();
    }
}
function decode(base64: string): number[] {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    if (bytes.length % 4)
        throw new Error('Invalid vector bytes in SQLite');
    return Array.from(new Float32Array(bytes.buffer));
}
async function runImport(path: string, progress: (s: string) => void = () => { }): Promise<string> {
    if (Zotero.ZotSeek?.indexing)
        throw new Error('Wait for indexing to finish before importing');
    const info = await inspectLegacy(path);
    if (!info.total)
        throw new Error('No stored vectors found; the current Qdrant index was not changed');
    const backup = `${path}.zotseek-backup-${Date.now()}.sqlite`;
    const source = await open(path);
    // VACUUM INTO makes a consistent snapshot, including an active WAL. Never copy just the main file.
    try {
        await source.execute(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    }
    finally {
        await source.close();
    }
    const db = await open(backup);
    const generation = Date.now().toString(36);
    const staged: {
        model: string;
        physical: string;
        count: number;
    }[] = [];
    let promoted = false;
    try {
        for (const model of info.models) {
            let cursor = 0, count = 0, dims = 0;
            const physical = `${aliasFor(model.modelId)}_import_${generation}`;
            const entry = { model: model.modelId, physical, count: 0 };
            staged.push(entry);
            for (;;) {
                const rows = await db.execute(`SELECT c.rowid AS source_row, c.*, i.library_key, i.item_key, i.title, i.abstract, i.indexed_at, i.content_hash FROM chunks c JOIN items i ON i.item_pk=c.item_pk WHERE c.model_id=? AND c.rowid>? AND length(c.embedding)>0 ORDER BY c.rowid LIMIT 128`, [model.modelId, cursor]);
                if (!rows.length)
                    break;
                const points = rows.map((r: any) => {
                    const get = (k: string) => r.getResultByName(k);
                    cursor = Number(get('source_row'));
                    const vector = decode(get('embedding'));
                    if (!vector.length || vector.some(n => !Number.isFinite(n)) || (dims && dims !== vector.length))
                        throw new Error('Invalid or mixed vector dimensions in source SQLite');
                    dims = vector.length;
                    const documentKey = JSON.stringify([get('library_key'), get('item_key')]);
                    return { id: stableUUID(JSON.stringify([model.modelId, documentKey, get('chunk_index')])), vector, payload: {
                            modelId: model.modelId, libraryKey: get('library_key'), itemKey: get('item_key'), title: get('title'), abstract: get('abstract'), indexedAt: get('indexed_at'), contentHash: get('content_hash'), chunkIndex: get('chunk_index'), chunkText: get('chunk_text'), textSource: get('text_source'), pageNumber: get('page_number'), paragraphIndex: get('paragraph_index'), noteKey: get('note_key'), documentKey, revision: generation, published: true,
                        } };
                });
                await client.create(physical, dims);
                await client.upsert(physical, points);
                count += points.length;
                progress(`${model.modelId}: ${count}/${model.chunks}`);
            }
            if (count !== Number(model.chunks))
                throw new Error('Source vector count changed or contains unmatched items; import stopped');
            const remoteCount = await client.request(`/collections/${physical}/points/count`, { exact: true });
            if (remoteCount.count !== count)
                throw new Error('Imported Qdrant count does not match SQLite');
            entry.count = count;
        }
        await local.init();
        await local.setMetadata('qdrant.pending', { type: 'import', backup, staged });
        promoted = true; // The durable journal now owns recovery/cleanup.
        await finishImportedSnapshot(backup, staged);
        return `Imported ${info.total} vectors. SQLite backup: ${backup}`;
    }
    catch (e) {
        if (!promoted)
            for (const s of staged)
                await client.drop(s.physical).catch(() => { });
        throw e;
    }
    finally {
        await db.close();
    }
}
export async function importLegacy(path: string, progress: (s: string) => void = () => { }): Promise<string> {
    const owner = Zotero.ZotSeek;
    if (owner?.indexing || owner?.qdrantImporting)
        throw new Error('Wait for the current indexing/import operation to finish');
    if (owner)
        owner.qdrantImporting = true;
    try {
        return await runImport(path, progress);
    }
    finally {
        if (owner)
            owner.qdrantImporting = false;
    }
}
/** Idempotent alias publication + metadata hydration, also used after a crash. */
export async function finishImportedSnapshot(backup: string, staged: {
    model: string;
    physical: string;
}[]) {
    const old = (await client.request('/aliases')).aliases.filter((a: any) => a.alias_name.startsWith(qdrantNamespace()));
    const actions = [...old.map((a: any) => ({ delete_alias: { alias_name: a.alias_name } })), ...staged.map(s => ({ create_alias: { collection_name: s.physical, alias_name: aliasFor(s.model) } }))];
    await client.request('/collections/aliases', { actions });
    const db = await open(backup);
    try {
        await local.clear();
        let cursor = 0;
        for (;;) {
            const rows = await db.execute(`SELECT c.rowid AS source_row,c.*,i.library_key,i.item_key,i.title,i.abstract,i.indexed_at,i.content_hash FROM chunks c JOIN items i ON i.item_pk=c.item_pk WHERE c.rowid>? AND length(c.embedding)>0 ORDER BY c.rowid LIMIT 128`, [cursor]);
            if (!rows.length)
                break;
            const metadata = rows.map((r: any) => { const g = (k: string) => r.getResultByName(k); cursor = Number(g('source_row')); return { libraryKey: g('library_key'), itemKey: g('item_key'), title: g('title'), abstract: g('abstract'), modelId: g('model_id'), indexedAt: g('indexed_at'), contentHash: g('content_hash'), chunkIndex: g('chunk_index'), chunkText: g('chunk_text'), textSource: g('text_source'), pageNumber: g('page_number'), paragraphIndex: g('paragraph_index'), noteKey: g('note_key'), embedding: [] }; });
            await local.putBatch(metadata, { replaceItems: false });
        }
        await local.setMetadata('qdrant.pending', null);
    }
    finally {
        await db.close();
    }
}
