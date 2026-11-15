/** User labels and roles are separate from vector-space and API model identities. */
import { getAllModels, getActiveModelId, setActiveModelId, getServerModelEntries, addServerModel, removeServerModel } from './model-registry';
import { getRerankerConfig, saveRerankerConfig, bumpInferenceConfigRevision } from './reranker';
import { stableUUID } from './qdrant-client';
import type { InferenceConfig } from './inference-http';
declare const Zotero: any;
export interface ServiceProfile {
    id: string;
    label: string;
    baseUrl: string;
    apiKey?: string;
}
export interface RerankProfile extends InferenceConfig {
    id: string;
    label: string;
    serviceId?: string;
}
function read<T>(key: string, fallback: T): T { try {
    return JSON.parse(Zotero.Prefs.get(`zotseek.${key}`, true) || 'null') ?? fallback;
}
catch {
    return fallback;
} }
function save(key: string, data: any) { Zotero.Prefs.set(`zotseek.${key}`, JSON.stringify(data), true); bumpInferenceConfigRevision(); }
export function services(): ServiceProfile[] {
    const saved = read<ServiceProfile[] | null>('services', null);
    if (saved)
        return saved;
    const all = [...getServerModelEntries(), getRerankerConfig()].filter(e => e.baseUrl);
    const unique = new Map<string, ServiceProfile>();
    for (const e of all) {
        const key = JSON.stringify([e.baseUrl, e.apiKey]);
        unique.set(key, { id: stableUUID(key), label: e.baseUrl, baseUrl: e.baseUrl!, apiKey: e.apiKey });
    }
    const result = [...unique.values()];
    save('services', result);
    return result;
}
export function saveService(service: ServiceProfile) {
    const old = services().find(s => s.id === service.id);
    if (old && old.baseUrl !== service.baseUrl)
        throw new Error('Use a new connection for a different URL, so existing vector identities remain valid');
    save('services', [...services().filter(s => s.id !== service.id), service]);
    for (const e of getServerModelEntries())
        if (e.serviceId === service.id || (old && e.baseUrl === old.baseUrl && e.apiKey === old.apiKey))
            addServerModel({ ...e, apiKey: service.apiKey, serviceId: service.id });
    save('rerankerProfiles', rerankProfiles().map(e => e.serviceId === service.id || (old && e.baseUrl === old.baseUrl && e.apiKey === old.apiKey) ? { ...e, apiKey: service.apiKey, serviceId: service.id } : e));
    const active = activeReranker();
    if (active)
        selectReranker(active.id);
}
export function rerankProfiles(): RerankProfile[] {
    const saved = read<RerankProfile[] | null>('rerankerProfiles', null);
    if (saved)
        return saved;
    const legacy = getRerankerConfig();
    const rows = legacy.baseUrl ? [{ ...legacy, id: stableUUID(JSON.stringify([legacy.baseUrl, legacy.serverModelName])), label: legacy.serverModelName }] : [];
    save('rerankerProfiles', rows);
    if (legacy.enabled && rows.length)
        Zotero.Prefs.set('zotseek.defaultReranker', rows[0].id, true);
    return rows;
}
export function activeReranker() { const rows = rerankProfiles(); const id = Zotero.Prefs.get('zotseek.defaultReranker', true); return rows.find(e => e.id === id); }
export function selectReranker(id: string) {
    const e = rerankProfiles().find(e => e.id === id);
    Zotero.Prefs.set('zotseek.defaultReranker', id, true);
    saveRerankerConfig(e ? { ...e, enabled: true } : { ...getRerankerConfig(), enabled: false });
}
export function saveRerankProfile(row: RerankProfile) { save('rerankerProfiles', [...rerankProfiles().filter(e => e.id !== row.id), row]); if (activeReranker()?.id === row.id)
    selectReranker(row.id); }
export function modelLabel(id: string, label: string) { return read<Record<string, string>>('modelLabels', {})[id] || label; }
export function renameModel(id: string, label: string) { if (!label.trim())
    throw new Error('Enter a display name'); save('modelLabels', { ...read('modelLabels', {}), [id]: label.trim() }); }
export function visibleEmbeddings() { const hidden = read<string[]>('hiddenModels', []); return getAllModels().filter(e => !hidden.includes(e.id)); }
export function removeProfile(id: string, kind: 'embedding' | 'reranker') {
    if (kind === 'embedding') {
        if (getActiveModelId() === id)
            throw new Error('Select another default embedding or choose None before deleting it');
        if (id.startsWith('server:'))
            removeServerModel(id);
        else
            save('hiddenModels', [...read<string[]>('hiddenModels', []), id]);
    }
    else {
        if (activeReranker()?.id === id)
            throw new Error('Choose another default reranker or turn reranking off before deleting it');
        save('rerankerProfiles', rerankProfiles().filter(e => e.id !== id));
    }
}
export function restoreLocalModels() { save('hiddenModels', []); }
