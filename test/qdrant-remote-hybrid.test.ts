import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QdrantClient } from '../src/core/qdrant-client';
import { qdrantConfig, saveQdrantConfig, ensureQdrant } from '../src/core/qdrant-process';
import { ServerEmbeddingClient } from '../src/core/server-embedding-client';

function installZoteroPrefsStub() {
  const prefs = new Map<string, any>();
  (globalThis as any).Zotero = {
    isWin: false,
    Prefs: {
      get: (k: string) => prefs.get(k),
      set: (k: string, v: any) => prefs.set(k, v),
      clear: (k: string) => prefs.delete(k),
    },
    debug: () => {},
  };
  return prefs;
}

test('remote Qdrant mode saves URL, API key, sharedCollection and sends api-key header', async () => {
  installZoteroPrefsStub();
  saveQdrantConfig({
    mode: 'remote',
    remoteUrl: 'https://qdrant.in.rileyw.top/',
    apiKey: 'secret-key-123',
    sharedCollection: 'zotero_library_v4l',
    binary: '',
    dataDir: '',
    port: 6333,
  });

  const cfg = qdrantConfig();
  assert.equal(cfg.mode, 'remote');
  assert.equal(cfg.remoteUrl, 'https://qdrant.in.rileyw.top');
  assert.equal(cfg.apiKey, 'secret-key-123');
  assert.equal(cfg.sharedCollection, 'zotero_library_v4l');

  const seen: Array<{ url: string; method: string; headers: any; body: any }> = [];
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init: any) => {
    seen.push({
      url,
      method: init?.method || 'GET',
      headers: init?.headers || {},
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    if (url.endsWith('/exists')) {
      return { ok: true, json: async () => ({ result: { exists: false } }) };
    }
    if (url.includes('/points/query/groups')) {
      return { ok: true, json: async () => ({ result: { groups: [{ hits: [{ id: 'p1', score: 0.03, payload: { title: 'Test', text: 'Snippet' } }] }] } }) };
    }
    return { ok: true, json: async () => ({ result: { collections: [] } }) };
  };

  try {
    await ensureQdrant();
    assert.equal(seen[0].url, 'https://qdrant.in.rileyw.top/collections');
    assert.equal(seen[0].headers['api-key'], 'secret-key-123');

    const client = new QdrantClient();
    await client.create('zotero_library_v4l', 1024, { hybrid: true });
    const createCall = seen.find(c => c.url === 'https://qdrant.in.rileyw.top/collections/zotero_library_v4l' && c.method === 'PUT');
    assert.ok(createCall, 'expected PUT collection creation');
    assert.equal(createCall.body.vectors.dense.on_disk, true);
    assert.equal(createCall.body.vectors.dense.size, 1024);
    assert.equal(createCall.body.sparse_vectors.sparse.modifier, 'idf');
    assert.equal(createCall.body.hnsw_config.on_disk, true);
    assert.equal(createCall.body.on_disk_payload, true);

    // Hybrid Prefetch RRF query
    (globalThis as any).fetch = async (url: string, init: any) => {
      seen.push({ url, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/exists')) return { ok: true, json: async () => ({ result: { exists: true } }) };
      return { ok: true, json: async () => ({ result: { groups: [{ hits: [{ id: 'p1', score: 0.03, payload: { title: 'Test' } }] }] } }) };
    };
    const hits = await client.query(
      'zotero_library_v4l',
      [0.1, 0.2],
      { must: [] },
      5,
      true,
      0.3,
      { namedDense: true, sparse: { indices: [10, 20], values: [1.5, 2.0] } },
    );
    assert.equal(hits.length, 1);
    const qCall = seen[seen.length - 1];
    assert.equal(qCall.body.query.fusion, 'rrf');
    assert.equal(qCall.body.prefetch.length, 2);
    assert.equal(qCall.body.prefetch[0].using, 'dense');
    assert.equal(qCall.body.prefetch[1].using, 'sparse');
    assert.equal(qCall.body.group_by, 'documentKey');

    // Facet API for remote sharedCollection stats & cross-client deduplication
    (globalThis as any).fetch = async (url: string, init: any) => {
      seen.push({ url, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/exists')) return { ok: true, json: async () => ({ result: { exists: true } }) };
      if (url.endsWith('/facet')) {
        return {
          ok: true,
          json: async () => ({
            result: {
              hits: [
                { value: '["user","UKKX33TY"]', count: 92 },
                { value: '["user","3QNGWNH6"]', count: 84 },
              ],
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ result: {} }) };
    };
    const counts = await client.facet('zotero_library_v4l', 'documentKey', { must: [] });
    assert.equal(counts.size, 2);
    assert.equal(counts.get('["user","UKKX33TY"]'), 92);
    assert.equal(counts.get('["user","3QNGWNH6"]'), 84);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('ServerEmbeddingClient supports asymmetric modelOverride, input_type, and output_dimension', async () => {
  const bodies: any[] = [];
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return {
      ok: true,
      json: async () => ({ data: [{ index: 0, embedding: [0.5, 0.5] }] }),
    };
  };
  try {
    const client = new ServerEmbeddingClient({
      baseUrl: 'https://llm.in.rileyw.top/v1',
      serverModelName: 'voyage/voyage-4-large',
      apiKey: 'k-test',
    });
    await client.embed(['doc text'], 0, undefined, {
      modelOverride: 'voyage/voyage-4-large',
      inputType: 'document',
      outputDimension: 1024,
    });
    await client.embed(['query text'], 0, undefined, {
      modelOverride: 'voyage/voyage-4-lite',
      inputType: 'query',
      outputDimension: 1024,
    });
    assert.equal(bodies[0].model, 'voyage/voyage-4-large');
    assert.equal(bodies[0].input_type, 'document');
    assert.equal(bodies[0].output_dimension, 1024);
    assert.equal(bodies[1].model, 'voyage/voyage-4-lite');
    assert.equal(bodies[1].input_type, 'query');
  } finally {
    globalThis.fetch = origFetch;
  }
});
