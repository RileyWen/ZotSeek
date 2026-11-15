import { ensureQdrant, qdrantConfig } from './qdrant-process';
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
    vector?: number[];
    payload: any;
    score?: number;
}
export class QdrantClient {
    constructor(private endpoint?: string) { }
    async request(path: string, body?: any, method = body === undefined ? 'GET' : 'POST'): Promise<any> {
        if (!this.endpoint)
            await ensureQdrant();
        const base = this.endpoint || `http://127.0.0.1:${qdrantConfig().port}`;
        const AC = typeof AbortController !== 'undefined' ? AbortController : Zotero.getMainWindow?.()?.AbortController;
        const ctrl = AC ? new AC() : null;
        let timer: any;
        try {
            const json = await Promise.race([
                (async () => {
                    const r = await fetch(base + path, { method, redirect: 'error', headers: { 'Content-Type': 'application/json' }, ...(ctrl ? { signal: ctrl.signal } : {}), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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
    async exists(collection: string) { return (await this.request(`/collections/${collection}/exists`))?.exists === true; }
    async create(collection: string, dims: number) {
        if (await this.exists(collection))
            return;
        await this.request(`/collections/${collection}`, { vectors: { size: dims, distance: 'Cosine' } }, 'PUT');
        for (const key of ['documentKey', 'libraryKey', 'revision'])
            await this.request(`/collections/${collection}/index?wait=true`, { field_name: key, field_schema: 'keyword' }, 'PUT');
    }
    async upsert(collection: string, points: VectorPoint[]) {
        for (let i = 0; i < points.length; i += 64)
            await this.request(`/collections/${collection}/points?wait=true`, { points: points.slice(i, i + 64) }, 'PUT');
    }
    async remove(collection: string, filter: any) { if (await this.exists(collection))
        await this.request(`/collections/${collection}/points/delete?wait=true`, { filter }); }
    async scroll(collection: string, filter: any, vectors = true): Promise<VectorPoint[]> {
        if (!await this.exists(collection))
            return [];
        const out: VectorPoint[] = [];
        let offset: any;
        do {
            const r = await this.request(`/collections/${collection}/points/scroll`, { filter, limit: 128, with_payload: true, with_vector: vectors, ...(offset ? { offset } : {}) });
            out.push(...r.points);
            offset = r.next_page_offset;
        } while (offset);
        return out;
    }
    async query(collection: string, vector: number[], filter: any, limit: number, grouped: boolean, threshold?: number) {
        if (!await this.exists(collection))
            return [];
        const body = { query: vector, filter, limit, with_payload: true, with_vector: false, ...(threshold !== undefined ? { score_threshold: threshold } : {}), ...(grouped ? { group_by: 'documentKey', group_size: 1 } : {}) };
        const r = await this.request(`/collections/${collection}/points/query${grouped ? '/groups' : ''}`, body);
        return grouped ? r.groups.flatMap((g: any) => g.hits) : r.points;
    }
    async collections(): Promise<string[]> { return (await this.request('/collections')).collections.map((c: any) => c.name); }
    async drop(name: string) { await this.request(`/collections/${name}`, undefined, 'DELETE'); }
}
export const match = (key: string, value: any) => ({ key, match: Array.isArray(value) ? { any: value } : { value } });
