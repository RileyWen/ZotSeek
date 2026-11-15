import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installZoteroStub } from './helpers/zotero-stub';
import { inferenceBaseUrl, InferenceHttpClient } from '../src/core/inference-http';
import { ServerEmbeddingClient } from '../src/core/server-embedding-client';
import { ServerRerankerClient, saveRerankerConfig, getRerankerConfig } from '../src/core/reranker';
import { addServerModel, getModel, getServerModelEntries, serverModelIdentity } from '../src/core/model-registry';
import { EmbeddingPipeline } from '../src/core/embedding-pipeline';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { SearchResultsTable } from '../src/ui/results-table';

const cfg = { baseUrl: 'https://gateway.test/proxy/v1', apiKey: 'test-token', serverModelName: 'test-model' };
let zotero = installZoteroStub();
const originalFetch = globalThis.fetch;
beforeEach(() => { zotero = installZoteroStub(); });
afterEach(() => { globalThis.fetch = originalFetch; });
const reply = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
const result = (itemId: number, score: number, rank?: number) => ({
  itemId, itemKey: String(itemId), title: `Paper ${itemId}`, creators: '', year: 2025,
  chunkText: `Passage ${itemId}`, pageNumber: itemId, paragraphIndex: 2,
  semanticScore: score, keywordScore: null, rrfScore: score,
  semanticRank: itemId, keywordRank: null, source: 'semantic' as const,
  ...(rank ? { rerankScore: 1 / rank, rerankRank: rank } : {}),
});

test('API bases preserve proxy paths and reject embedded secrets', () => {
  assert.equal(inferenceBaseUrl('https://gateway.test'), 'https://gateway.test/v1');
  assert.equal(inferenceBaseUrl('http://localhost:1234/'), 'http://localhost:1234/v1');
  assert.equal(inferenceBaseUrl(cfg.baseUrl + '/'), cfg.baseUrl);
  assert.throws(() => inferenceBaseUrl('https://user:secret@gateway.test'), /without embedded credentials/);
});

test('discovery and embedding carry authentication; indexed batches are restored', async () => {
  const seen: string[] = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url));
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-token');
    assert.equal(init?.redirect, 'error');
    if (String(url).endsWith('/models')) return reply({ data: [{ id: 'test-model' }] });
    const input = JSON.parse(String(init?.body)).input;
    return reply({ data: typeof input === 'string' ? [{ index: 0, embedding: [1, 2] }] : [
      { index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] },
    ] });
  };
  assert.deepEqual(await new InferenceHttpClient(cfg).listModels(), ['test-model']);
  const client = new ServerEmbeddingClient(cfg);
  assert.deepEqual(await client.embed(['first', 'second'], 0), [[1, 2], [3, 4]]);
  assert.deepEqual(await client.embed('single', 0), [[1, 2]]);
  assert.deepEqual(seen, [cfg.baseUrl + '/models', cfg.baseUrl + '/embeddings', cfg.baseUrl + '/embeddings']);
});

test('invalid vectors and authentication failures fail without leaking the response body', async () => {
  const client = new ServerEmbeddingClient(cfg);
  globalThis.fetch = async () => reply({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1, 2] }] });
  await assert.rejects(client.embed(['a', 'b'], 0), /inconsistent vectors/);
  globalThis.fetch = async () => reply({ message: 'do-not-echo-this-secret' }, 401);
  await assert.rejects(client.embed('a', 0), e => /HTTP 401/.test(String(e)) && !String(e).includes('do-not-echo'));
});

test('reranker validates full index coverage and uses stable tie ordering', async () => {
  const client = new ServerRerankerClient(cfg);
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), cfg.baseUrl + '/rerank');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-token');
    assert.equal(JSON.parse(String(init?.body)).top_n, 2);
    return reply({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.9 }] });
  };
  assert.deepEqual((await client.rerank('q', ['a', 'b'])).map(r => r.index), [0, 1]);
  for (const results of [[], [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 2 }],
    [{ index: 0, relevance_score: 1 }, { index: 3, relevance_score: 2 }],
    [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: null }]]) {
    globalThis.fetch = async () => reply({ results });
    await assert.rejects(client.rerank('q', ['a', 'b']), /invalid scores/);
  }
});

test('a stalled inference request times out', async t => {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void) => realSetTimeout(callback, 0)) as typeof setTimeout);
  globalThis.fetch = async () => new Promise<Response>(() => {});
  await assert.rejects(new ServerRerankerClient({ ...cfg, timeoutSeconds: 5 }).rerank('q', ['a']), /timed out/);
});

test('legacy embedding identity survives; service identities and reranker config stay separate', () => {
  addServerModel({ ...cfg, id: 'server:legacy', label: 'Legacy', dimensions: 2, queryPrefix: '', docPrefix: '' });
  assert.equal(serverModelIdentity(cfg.serverModelName, cfg.baseUrl), 'server:legacy');
  assert.notEqual(serverModelIdentity(cfg.serverModelName, 'https://other.test'), 'server:legacy');
  saveRerankerConfig({ ...cfg, enabled: true });
  assert.equal(getRerankerConfig().enabled, true);
  assert.equal(zotero.prefs.get('zotseek.inferenceRevision'), 2);
  assert.equal(getServerModelEntries().length, 1);
  assert.equal(getModel('server:legacy')?.dimensions, 2);
  zotero.Prefs.set('zotseek.embeddingModel', 'server:legacy');
  const pipeline = new EmbeddingPipeline();
  (pipeline as any).ready = true;
  assert.equal(pipeline.isReady(), true);
  addServerModel({ ...getServerModelEntries()[0], apiKey: 'rotated-token' });
  assert.equal(pipeline.isReady(), false, 'another bundle must reload a changed connection');
});

test('search expands candidates before reranking and preserves passage evidence; disabled/keyword skip requests', async () => {
  saveRerankerConfig({ ...cfg, enabled: true });
  const engine = new HybridSearchEngine({} as any);
  const candidates = [result(1, 0.9), result(2, 0.7)];
  (engine as any).retrieve = async (_: string, options: any) => {
    assert.equal(options.finalTopK, 50);
    assert.equal(options.semanticTopK, 50);
    return candidates;
  };
  globalThis.fetch = async () => reply({ results: [{ index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.95 }] });
  const [best] = await engine.search('q', { finalTopK: 1 });
  assert.equal(best.itemId, 2);
  assert.equal(best.semanticScore, 0.7);
  assert.equal(best.pageNumber, 2);
  assert.equal(best.chunkText, 'Passage 2');
  assert.equal(best.rerankRank, 1);
  globalThis.fetch = async () => { throw new Error('must not request'); };
  (engine as any).retrieve = async () => candidates;
  assert.equal((await engine.search('q', { finalTopK: 1, mode: 'keyword' }))[0].itemId, 1);
  saveRerankerConfig({ ...cfg, enabled: false });
  assert.equal((await engine.search('q', { finalTopK: 1 }))[0].itemId, 1);
  saveRerankerConfig({ ...cfg, enabled: true });
  globalThis.fetch = async () => reply({}, 503);
  await assert.rejects(engine.search('q'), /HTTP 503/);
});

test('multi-query rerank fusion preserves AND/OR eligibility and retrieval thresholds', async t => {
  // Loading the standalone dialog registers two browser events; do not run them in Node.
  (globalThis as any).document = { addEventListener() {} };
  (globalThis as any).window = { addEventListener() {} };
  t.after(() => { delete (globalThis as any).document; delete (globalThis as any).window; });
  const { ZotSeekDialogVTable } = await import('../src/ui/search-dialog-vtable');
  const dialog: any = Object.create(ZotSeekDialogVTable.prototype);
  dialog.userTopK = 20; dialog.userMinSimilarity = 0.3; dialog.andFormula = 'min';
  const queries = [[result(1, 0.9, 2), result(2, 0.7, 1), result(3, 0.8, 3)],
    [result(1, 0.9, 2), result(2, 0.7, 1), result(4, 0.8, 3)]];
  dialog.combineOperator = 'and';
  const and = dialog.combineMultiQueryResults(queries, ['q1', 'q2']);
  assert.deepEqual(and.map((r: any) => r.itemId), [2, 1]);
  assert.equal(and[0].semanticScore, 0.7);
  assert.deepEqual(and[0].queryRerankRanks, [1, 1]);
  dialog.combineOperator = 'or';
  assert.deepEqual(dialog.combineMultiQueryResults(queries, ['q1', 'q2']).map((r: any) => r.itemId), [2, 1, 3, 4]);
  dialog.userMinSimilarity = 0.85;
  assert.deepEqual(dialog.combineMultiQueryResults(queries, ['q1', 'q2']).map((r: any) => r.itemId), [1]);
});

test('table relevance sorting respects reranker order rather than cosine', async () => {
  const table = new SearchResultsTable({ containerId: 'unused' });
  (table as any).results = [result(1, 0.95, 2), result(2, 0.6, 1)];
  await table.sortBy('similarity', false);
  assert.equal(table.getResultAt(0)?.itemId, 2);
});
