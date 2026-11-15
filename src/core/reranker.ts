import { InferenceConfig, InferenceHttpClient, inferenceBaseUrl, inferenceTimeout } from './inference-http';
declare const Zotero: any;

export interface RerankerConfig extends InferenceConfig { enabled: boolean; }
const PREF = 'zotseek.reranker';

export function getRerankerConfig(): RerankerConfig {
  const defaults = { enabled: false, baseUrl: '', serverModelName: 'Qwen3-Reranker-8B', timeoutSeconds: 30 };
  try {
    const raw = JSON.parse(Zotero.Prefs.get(PREF, true) || '{}');
    if (!raw || typeof raw !== 'object') return defaults;
    return { enabled: raw.enabled === true,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
      serverModelName: typeof raw.serverModelName === 'string' ? raw.serverModelName : defaults.serverModelName,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
      timeoutSeconds: inferenceTimeout(raw.timeoutSeconds, 30) };
  } catch { return defaults; }
}
export function saveRerankerConfig(config: RerankerConfig): void {
  const baseUrl = config.baseUrl ? inferenceBaseUrl(config.baseUrl) : '';
  if (config.enabled && !baseUrl) throw new Error('Enter a reranker URL');
  if (!config.serverModelName.trim()) throw new Error('Enter a reranker model name');
  Zotero.Prefs.set(PREF, JSON.stringify({ ...config, baseUrl, timeoutSeconds: inferenceTimeout(config.timeoutSeconds, 30) }), true);
  bumpInferenceConfigRevision();
}
// Preferences bridge the main plugin and standalone search-dialog bundles.
export function inferenceConfigRevision(): number {
  try { return Number(Zotero.Prefs.get('zotseek.inferenceRevision', true)) || 0; }
  catch { return 0; }
}
export function bumpInferenceConfigRevision(): void {
  Zotero.Prefs.set('zotseek.inferenceRevision', (inferenceConfigRevision() + 1) % 2147483647, true);
}

export interface RerankResult { index: number; relevance_score: number; }
export class ServerRerankerClient extends InferenceHttpClient {
  async rerank(query: string, documents: string[]): Promise<RerankResult[]> {
    if (!documents.length) return [];
    const json = await this.request('rerank', { method: 'POST', body: JSON.stringify({
      model: this.cfg.serverModelName, query, documents, top_n: documents.length,
    }) });
    const results: RerankResult[] = json?.results;
    if (!Array.isArray(results) || results.length !== documents.length
      || new Set(results.map(r => r?.index)).size !== documents.length
      || results.some(r => !Number.isInteger(r?.index) || r.index < 0 || r.index >= documents.length
        || typeof r.relevance_score !== 'number' || !Number.isFinite(r.relevance_score))) {
      throw new Error('Reranker returned incomplete or invalid scores');
    }
    return [...results].sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
  }
}

export interface RankedResult {
  title: string; chunkText?: string; rerankScore?: number; rerankRank?: number;
}
export async function rerankResults<T extends RankedResult>(query: string, results: T[], config: RerankerConfig): Promise<T[]> {
  if (!config.enabled || !results.length) return results;
  if (!config.baseUrl || !config.serverModelName.trim()) throw new Error('Configure the enabled reranker in ZotSeek settings');
  const ranking = await new ServerRerankerClient(config).rerank(query,
    results.map(r => [r.title, r.chunkText].filter(Boolean).join('\n\n')));
  return ranking.map((r, i) => ({ ...results[r.index], rerankScore: r.relevance_score, rerankRank: i + 1 }));
}

export function resultOrderScore(r: { rerankRank?: number; rankingScore?: number; rrfScore: number }): number {
  return r.rankingScore ?? (r.rerankRank !== undefined ? 1 / (60 + r.rerankRank) : r.rrfScore);
}

/** Keep eligibility/thresholds based on retrieval; only the final order uses these ranks. */
export function combineRerankRanks(ranks: number[], operator: 'and' | 'or', formula: string): number {
  const scores = ranks.map(rank => 1 / (60 + rank));
  if (operator === 'or') return Math.max(...scores);
  if (formula === 'product') return Math.pow(scores.reduce((a, b) => a * b, 1), 1 / scores.length);
  if (formula === 'average') return scores.reduce((a, b) => a + b, 0) / scores.length;
  return Math.min(...scores);
}
