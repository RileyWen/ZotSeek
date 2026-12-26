import { ensureQdrant, qdrantConfig } from './qdrant-process';
import type { SparseVectorData } from './jieba-sparse';

declare const Zotero: any;

export function stableUUID(text: string): string {
    const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
    for (let j = 0; j < text.length; j++)
        for (let i = 0; i < 4; i++)
            words[i] = Math.imul(words[i] ^ text.charCodeAt(j), 16777619 + i * 2) >>> 0;
    const h = words.map(n => n.toString(16).padStart(8, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`;
}

export function qdrantNamespace(): string {
    let ns = Zotero.Prefs.get('zotseek.qdrantNamespace', true);
    if (!ns) {
        ns = stableUUID(`${Date.now()}-${Math.random()}`);
        Zotero.Prefs.set('zotseek.qdrantNamespace', ns, true);
    }
    return `zs_${String(ns).replace(/-/g, '')}_`;
}

export interface VectorPoint {
    id: string;
    vector?: number[] | { dense: number[]; sparse?: SparseVectorData };
    payload: any;
    score?: number;
}

export interface CollectionSchemaInfo {
    dims: number;
    namedDense: boolean;
    hasSparse: boolean;
}

export interface QueryHybridOptions {
    namedDense?: boolean;
    sparse?: SparseVectorData;
    prefetchLimit?: number;
}

export class QdrantClient {
    constructor(private endpoint?: string, private apiKeyOverride?: string) { }

    private resolvedTarget(): { base: string; apiKey?: string; managed: boolean } {
        if (this.endpoint) {
            return { base: this.endpoint.replace(/\/+$/, ''), apiKey: this.apiKeyOverride, managed: false };
        }
        const cfg = qdrantConfig();
        if (cfg.mode === 'remote' && cfg.remoteUrl) {
            return { base: cfg.remoteUrl, apiKey: cfg.apiKey || undefined, managed: false };
        }
        return { base: `http://127.0.0.1:${cfg.port}`, apiKey: undefined, managed: true };
    }

    async request(path: string, body?: any, method = body === undefined ? 'GET' : 'POST'): Promise<any> {
        const target = this.resolvedTarget();
        if (target.managed)
            await ensureQdrant();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (target.apiKey)
            headers['api-key'] = target.apiKey;
        const AC = typeof AbortController !== 'undefined' ? AbortController : Zotero.getMainWindow?.()?.AbortController;
        const ctrl = AC ? new AC() : null;
        let timer: any;
        try {
            const json = await Promise.race([
                (async () => {
                    const r = await fetch(target.base + path, {
                        method,
                        redirect: 'error',
                        headers,
                        ...(ctrl ? { signal: ctrl.signal } : {}),
                        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                    });
                    if (!r.ok) {
                        const e: any = new Error(`Qdrant request failed (HTTP ${r.status})`);
                        e.status = r.status;
                        throw e;
                    }
                    return r.json();
                })(),
                new Promise((_, reject) => { timer = setTimeout(() => { reject(new Error('Qdrant request timed out')); ctrl?.abort(); }, 30000); }),
            ]);
            return (json as any).result;
        }
        finally {
            clearTimeout(timer);
        }
    }

    async exists(collection: string) {
        return (await this.request(`/collections/${collection}/exists`))?.exists === true;
    }

    async schema(collection: string): Promise<CollectionSchemaInfo> {
        const info = await this.request(`/collections/${collection}`);
        const params = info?.config?.params || {};
        const vectors = params.vectors || {};
        const namedDense = typeof vectors.size !== 'number' && typeof vectors.dense?.size === 'number';
        const dims = namedDense ? Number(vectors.dense.size) : Number(vectors.size || 0);
        const hasSparse = !!(params.sparse_vectors && params.sparse_vectors.sparse);
        return { dims, namedDense, hasSparse };
    }

    async create(collection: string, dims: number, options?: { hybrid?: boolean }) {
        if (await this.exists(collection))
            return;
        const hybrid = options?.hybrid !== false;
        const body = hybrid
            ? {
                vectors: { dense: { size: dims, distance: 'Cosine', on_disk: true } },
                sparse_vectors: { sparse: { modifier: 'idf' } },
                hnsw_config: { on_disk: true },
                on_disk_payload: true,
                optimizers_config: { deleted_threshold: 0.2, vacuum_min_vector_number: 1000 },
            }
            : {
                vectors: { size: dims, distance: 'Cosine', on_disk: true },
                hnsw_config: { on_disk: true },
                on_disk_payload: true,
            };
        await this.request(`/collections/${collection}`, body, 'PUT');
        for (const key of ['documentKey', 'libraryKey', 'itemKey', 'collectionKeys', 'revision', 'modelId', 'textSource'])
            await this.request(`/collections/${collection}/index?wait=true`, { field_name: key, field_schema: 'keyword' }, 'PUT');
        await this.request(`/collections/${collection}/index?wait=true`, { field_name: 'published', field_schema: 'bool' }, 'PUT').catch(() => { });
    }

    async upsert(collection: string, points: VectorPoint[]) {
        for (let i = 0; i < points.length; i += 64)
            await this.request(`/collections/${collection}/points?wait=true`, { points: points.slice(i, i + 64) }, 'PUT');
    }

    async remove(collection: string, filter: any) {
        if (await this.exists(collection))
            await this.request(`/collections/${collection}/points/delete?wait=true`, { filter });
    }

    async scroll(collection: string, filter: any, vectors = true): Promise<VectorPoint[]> {
        if (!await this.exists(collection))
            return [];
        const out: VectorPoint[] = [];
        let offset: any;
        do {
            const r = await this.request(`/collections/${collection}/points/scroll`, {
                filter,
                limit: 128,
                with_payload: true,
                with_vector: vectors,
                ...(offset ? { offset } : {}),
            });
            out.push(...r.points);
            offset = r.next_page_offset;
        } while (offset);
        return out;
    }

    async query(
        collection: string,
        vector: number[],
        filter: any,
        limit: number,
        grouped: boolean,
        threshold?: number,
        hybridOpts?: QueryHybridOptions,
    ) {
        if (!await this.exists(collection))
            return [];
        const endpoint = `/collections/${collection}/points/query${grouped ? '/groups' : ''}`;
        const groupFields = grouped ? { group_by: 'documentKey', group_size: 1 } : {};
        const namedDense = !!hybridOpts?.namedDense;
        const sparse = hybridOpts?.sparse;

        let body: any;
        if (namedDense && sparse && sparse.indices.length > 0) {
            const prefetchLimit = Math.max(limit * 2, hybridOpts?.prefetchLimit ?? 40);
            body = {
                prefetch: [
                    {
                        query: vector,
                        using: 'dense',
                        filter,
                        limit: prefetchLimit,
                        ...(threshold !== undefined ? { score_threshold: threshold } : {}),
                    },
                    {
                        query: { indices: sparse.indices, values: sparse.values },
                        using: 'sparse',
                        filter,
                        limit: prefetchLimit,
                    },
                ],
                query: { fusion: 'rrf' },
                limit,
                with_payload: true,
                with_vector: false,
                ...groupFields,
            };
        } else {
            body = {
                query: vector,
                ...(namedDense ? { using: 'dense' } : {}),
                filter,
                limit,
                with_payload: true,
                with_vector: false,
                ...(threshold !== undefined ? { score_threshold: threshold } : {}),
                ...groupFields,
            };
        }

        const r = await this.request(endpoint, body);
        return grouped ? r.groups.flatMap((g: any) => g.hits) : r.points;
    }

    async facet(collection: string, key: string, filter?: any, limit = 100000): Promise<Map<string, number>> {
        if (!await this.exists(collection))
            return new Map();
        const r = await this.request(`/collections/${collection}/facet`, {
            key,
            limit,
            exact: true,
            ...(filter ? { filter } : {}),
        });
        const out = new Map<string, number>();
        for (const h of r?.hits || []) {
            if (h && h.value !== undefined)
                out.set(String(h.value), Number(h.count) || 0);
        }
        return out;
    }

    async collections(): Promise<string[]> {
        return (await this.request('/collections')).collections.map((c: any) => c.name);
    }

    async drop(name: string) {
        await this.request(`/collections/${name}`, undefined, 'DELETE');
    }
}

export const match = (key: string, value: any) => ({ key, match: Array.isArray(value) ? { any: value } : { value } });
