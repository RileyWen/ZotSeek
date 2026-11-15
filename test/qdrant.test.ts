import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:net';
import { installZoteroStub } from './helpers/zotero-stub';
import { embedBatches } from '../src/core/embedding-batches';
import { services, saveService, rerankProfiles, saveRerankProfile, selectReranker, activeReranker, renameModel, modelLabel, removeProfile } from '../src/core/model-profiles';
import { ServerEmbeddingClient } from '../src/core/server-embedding-client';
import { addServerModel, setActiveModelId } from '../src/core/model-registry';
import { vectorStoreSQLite as local } from '../src/core/vector-store-sqlite';
import { QdrantClient, stableUUID } from '../src/core/qdrant-client';
import { queryQdrant, putQdrant, qdrantItemChunks, qdrantStore, beginQdrantRebuild, finishQdrantRebuild } from '../src/core/qdrant-store';
import { saveQdrantConfig, ensureQdrant, stopQdrant, qdrantStatus } from '../src/core/qdrant-process';
import { SearchEngine } from '../src/core/search-engine';
import { inspectLegacy, importLegacy } from '../src/core/qdrant-import';
test('bounded embedding pool really overlaps requests, preserves order and reports completed work', async () => {
    let active = 0, peak = 0;
    const reports: number[] = [];
    const out = await embedBatches([1, 2, 3, 4, 5], { batchSize: 2, concurrency: 2, checkpoint: async () => { }, progress: async (n) => { reports.push(n); }, embed: async (rows) => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, rows[0] === 1 ? 8 : 1)); active--; return rows.map(n => [n]); } });
    assert.equal(peak, 2);
    assert.deepEqual(out, [[1], [2], [3], [4], [5]]);
    assert.equal(reports.at(-1), 5);
    assert.deepEqual(reports, [...reports].sort((a, b) => a - b));
});
test('pool failure aborts other requests and does not dispatch the rest of the library', async () => {
    let dispatched = 0, aborted = false;
    await assert.rejects(embedBatches([1, 2, 3, 4, 5], { batchSize: 1, concurrency: 2, checkpoint: async () => { }, progress: async () => { }, embed: async (rows, signal) => { dispatched++; if (rows[0] === 1) {
            await new Promise(r => setTimeout(r, 1));
            throw new Error('failed');
        } return new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); })); } }), /failed/);
    assert.equal(dispatched, 2);
    assert.equal(aborted, true);
});
test('oversized embedding batches split without changing input order', async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (_u, init) => { const input = JSON.parse(String(init?.body)).input; if (input.length > 1)
        return new Response('{}', { status: 413 }); return new Response(JSON.stringify({ data: [{ index: 0, embedding: [input[0].length, 1] }] })); };
    assert.deepEqual(await new ServerEmbeddingClient({ baseUrl: 'https://test.invalid', serverModelName: 'test' }).embed(['a', 'bbb'], 0), [[1, 1], [3, 1]]);
});
test('model discovery profiles preserve old reranker, labels and independent defaults', () => {
    const z = installZoteroStub();
    z.Prefs.set('zotseek.reranker', JSON.stringify({ enabled: true, baseUrl: 'https://test.invalid/v1', serverModelName: 'old' }));
    assert.equal(rerankProfiles().length, 1);
    assert.equal(activeReranker()?.serverModelName, 'old');
    saveService({ id: 'service', label: 'Campus', baseUrl: 'https://test.invalid/v1', apiKey: 'fake-key' });
    assert.ok(services().some(s => s.label === 'Campus'));
    saveRerankProfile({ id: 'r2', label: 'Second', baseUrl: 'https://test.invalid/v1', serverModelName: 'real-id' });
    selectReranker('r2');
    renameModel('r2', 'My reranker');
    assert.equal(activeReranker()?.serverModelName, 'real-id');
    assert.equal(modelLabel('r2', 'Second'), 'My reranker');
    assert.throws(() => removeProfile('r2', 'reranker'), /another default/);
    selectReranker('');
    removeProfile('r2', 'reranker');
    assert.equal(rerankProfiles().length, 1);
});
test('native Qdrant: managed startup, grouped ANN, isolation, recovery, rebuild and explicit SQLite overwrite', async (t) => {
    const binary = process.env.ZOTSEEK_TEST_QDRANT_BIN;
    if (!binary) {
        t.skip('Set ZOTSEEK_TEST_QDRANT_BIN for the isolated native integration test');
        return;
    }
    const z = installZoteroStub();
    const globals = globalThis as any;
    const dir = mkdtempSync(join(tmpdir(), 'zotseek-qdrant-'));
    const port = await new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
    const { DatabaseSync } = require('node:sqlite');
    globals.PathUtils = { join };
    globals.IOUtils = { stat: async (p: string) => ({ type: statSync(p).isFile() ? 'regular' : 'directory' }), makeDirectory: async (p: string) => { mkdirSync(p, { recursive: true }); }, writeUTF8: async (p: string, s: string) => { writeFileSync(p, s); } };
    globals.ChromeUtils = { importESModule: (uri: string) => {
            if (uri.includes('Subprocess'))
                return { Subprocess: { call: async (opts: any) => { const p = spawn(opts.command, opts.arguments, { cwd: opts.workdir, stdio: ['pipe', 'pipe', 'pipe'] }); const merged = new PassThrough(); p.stdout.pipe(merged, { end: false }); p.stderr.pipe(merged, { end: false }); p.once('close', () => merged.end()); const iterator = merged[Symbol.asyncIterator](); const wait = new Promise(resolve => p.once('exit', exitCode => resolve({ exitCode }))); return { stdout: { readString: async () => { const n = await iterator.next(); return n.done ? '' : n.value.toString(); } }, wait: () => wait, kill: () => { p.kill('SIGTERM'); } }; } } };
            if (uri.includes('Sqlite'))
                return { Sqlite: { openConnection: async ({ path }: any) => { const db = new DatabaseSync(path, { readOnly: true }); return { execute: async (sql: string, args: any[] = []) => { const stmt = db.prepare(sql); if (!stmt.columns().length) {
                                stmt.run(...args);
                                return [];
                            } return stmt.all(...args).map((row: any) => ({ getResultByName: (key: string) => row[key] })); }, close: async () => db.close() }; } } };
            throw new Error(uri);
        } };
    const meta = new Map<string, any>(), papers = new Map<string, any>(), stage: string[] = [];
    z.DB = { valueQueryAsync: async (sql: string, args: any[]) => sql.includes('metadata') ? JSON.stringify(meta.get(args[0]) ?? null) : 1,
        queryAsync: async (sql: string, args: any[] = []) => { if (sql.startsWith('INSERT INTO zotseek.qdrant_rebuild'))
            stage.push(args[0]);
        else if (sql.startsWith('DELETE FROM zotseek.qdrant_rebuild'))
            stage.length = 0; },
        columnQueryAsync: async (_sql: string, args: any[] = []) => stage.slice(Number(args[0] || 0), Number(args[0] || 0) + 128) };
    const original: any = {};
    for (const name of ['init', 'setMetadata', 'putBatch', 'getPerModelStats', 'clear', 'deleteModelEmbeddings', 'getChunkTextsContaining', 'deleteItem'])
        original[name] = (local as any)[name];
    Object.assign(local, { deleteItem: async (lk: string, ik: string) => { for (const [k, r] of papers)
            if (r.libraryKey === lk && r.itemKey === ik)
                papers.delete(k); }, init: async () => { }, setMetadata: async (k: string, v: any) => { meta.set(k, v); }, putBatch: async (rows: any[]) => { for (const r of rows)
            papers.set(`${r.modelId}:${r.itemKey}:${r.chunkIndex}`, r); }, getPerModelStats: async () => [{ modelId: 'server:test' }], clear: async () => papers.clear(), deleteModelEmbeddings: async (model: string) => { for (const [k, r] of papers)
            if (r.modelId === model)
                papers.delete(k); return 0; }, getChunkTextsContaining: async () => new Map() });
    z.Libraries = { userLibraryID: 1, get: (id: number) => ({ libraryType: id === 1 ? 'user' : 'group', groupID: 5 }) };
    z.Groups = { get: () => ({ libraryID: 2 }) };
    z.Items = { getIDFromLibraryAndKey: (_l: number, key: string) => Number(key.slice(-1)), get: (id: number) => ({ key: `ITEM000${id}`, libraryID: 1 }) };
    t.after(async () => { await stopQdrant(); Object.assign(local, original); for (const name of ['PathUtils', 'IOUtils', 'ChromeUtils'])
        delete globals[name]; });
    saveQdrantConfig({ binary, dataDir: dir, port });
    await Promise.all([ensureQdrant(), ensureQdrant()]).catch(e => { throw new Error(e.message + '\n' + qdrantStatus().log); });
    assert.equal(qdrantStatus().status, 'Ready');
    assert.throws(() => saveQdrantConfig({ binary, dataDir: dir, port }), /Stop Qdrant/);
    addServerModel({ id: 'server:test', label: 'Test', baseUrl: 'http://unused', serverModelName: 'test', dimensions: 3, queryPrefix: '', docPrefix: '' });
    setActiveModelId('server:test');
    const row = (key: string, index: number, v: number[], lk = 'user') => ({ libraryKey: lk, itemKey: key, title: key, modelId: 'server:test', indexedAt: 'now', contentHash: 'v1', chunkIndex: index, chunkText: `text ${index}`, textSource: 'content' as const, pageNumber: 7, embedding: v });
    await putQdrant([row('ITEM0001', 0, [1, 0, 0]), row('ITEM0001', 1, [0.9, 0.1, 0]), row('ITEM0002', 0, [0.7, 0.3, 0]), row('ITEM0003', 0, [0, 0, 1], 'group:5')], { replaceItems: true });
    const results = await queryQdrant([1, 0, 0], { topK: 2, libraryId: 1, minSimilarity: 0 });
    assert.equal(results.length, 2);
    assert.equal(results[0].itemKey, 'ITEM0001');
    assert.equal(results[0].pageNumber, 7);
    assert.equal(results[0].chunkText, 'text 0');
    const passages = await queryQdrant([1, 0, 0], { topK: 10, libraryId: 1, minSimilarity: 0, returnAllChunks: true });
    assert.equal(passages.length, 3);
    assert.equal((await qdrantItemChunks('user', 'ITEM0001')).length, 2);
    const engine = new SearchEngine({} as any);
    assert.equal((await engine.search('q', { queryEmbedding: new Float32Array([1, 0, 0]), libraryId: 1, minSimilarity: 0 })).length, 2);
    assert.ok((await engine.findSimilarByIdentity('user', 'ITEM0001', { minSimilarity: 0 })).every(r => r.itemKey !== 'ITEM0001'));
    assert.throws(() => (qdrantStore as any).getAll(), /Global vector/);
    const physicalClient = new QdrantClient(`http://127.0.0.1:${port}`);
    await physicalClient.create('unrelated_fixture', 3);
    await beginQdrantRebuild('server:test', 3);
    await putQdrant([row('ITEM0002', 0, [1, 0, 0])], { replaceItems: true });
    assert.equal((await queryQdrant([1, 0, 0], { minSimilarity: 0, libraryId: 1 }))[0].itemKey, 'ITEM0001');
    await finishQdrantRebuild(false);
    assert.equal((await queryQdrant([1, 0, 0], { minSimilarity: 0, libraryId: 1 })).length, 2);
    await beginQdrantRebuild('server:test', 3);
    await putQdrant([row('ITEM0002', 0, [1, 0, 0])], { replaceItems: true });
    await finishQdrantRebuild(true);
    assert.equal((await queryQdrant([1, 0, 0], { minSimilarity: 0, libraryId: 1 }))[0].itemKey, 'ITEM0002');
    const file = join(dir, 'source.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE items(item_pk INTEGER,library_key TEXT,item_key TEXT,title TEXT,abstract TEXT,indexed_at TEXT,content_hash TEXT);CREATE TABLE chunks(item_pk INTEGER,model_id TEXT,chunk_index INTEGER,chunk_text TEXT,text_source TEXT,embedding TEXT,page_number INTEGER,paragraph_index INTEGER,note_key TEXT);');
    db.prepare('INSERT INTO items VALUES(1,?,?,?,?,?,?)').run('user', 'ITEM0004', 'Imported', null, 'now', 'hash');
    db.prepare('INSERT INTO chunks VALUES(1,?,?,?,?,?,?,?,?)').run('server:test', 0, 'Imported passage', 'content', Buffer.from(new Float32Array([1, 0, 0]).buffer).toString('base64'), 8, 1, null);
    db.close();
    assert.equal((await inspectLegacy(file)).total, 1);
    await importLegacy(file);
    assert.equal((await queryQdrant([1, 0, 0], { minSimilarity: 0 }))[0].itemKey, 'ITEM0004');
    assert.equal(await physicalClient.exists('unrelated_fixture'), true);
    await qdrantStore.deleteItem('user', 'ITEM0004');
    assert.equal((await queryQdrant([1, 0, 0], { minSimilarity: 0 })).length, 0);
    await stopQdrant();
    assert.equal(qdrantStatus().running, false);
});
