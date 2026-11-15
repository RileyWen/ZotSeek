/** OpenAI-compatible embeddings, with optional Bearer authentication. */
import { InferenceConfig, InferenceHttpClient, inferenceBaseUrl } from './inference-http';
export type ServerClientConfig = InferenceConfig;

export class ServerUnavailableError extends Error {
  code = 'SERVER_UNAVAILABLE' as const;
  constructor(public baseUrl: string, detail: string) {
    super(`Inference server unavailable at ${inferenceBaseUrl(baseUrl)} (${detail}). Check the server or switch the embedding model in ZotSeek settings.`);
    this.name = 'ServerUnavailableError';
  }
}

export class ServerEmbeddingClient extends InferenceHttpClient {
  constructor(cfg: ServerClientConfig) { super(cfg, 300); }

  async probe(): Promise<number> {
    return (await this.embed(['zotseek probe'], 0))[0].length;
  }

  async embed(input: string | string[], retries = 3): Promise<number[][]> {
    const count = typeof input === 'string' ? 1 : input.length;
    if (!count) return [];
    for (let attempt = 0; ; attempt++) {
      try {
        const json = await this.request('embeddings', {
          method: 'POST', body: JSON.stringify({ model: this.cfg.serverModelName, input }),
        });
        const data = Array.isArray(json?.data) ? [...json.data] : [];
        if (data.length !== count) throw new Error('Embedding response has an incorrect vector count');
        // Some local servers omit indices, but an indexed response must be complete.
        if (data.some((d: any) => d.index !== undefined)) {
          data.sort((a: any, b: any) => a.index - b.index);
          if (data.some((d: any, i: number) => d.index !== i)) throw new Error('Embedding response has invalid indices');
        }
        const dims = data[0]?.embedding?.length;
        if (!dims || data.some((d: any) => !Array.isArray(d.embedding) || d.embedding.length !== dims
          || !d.embedding.every((n: unknown) => typeof n === 'number' && Number.isFinite(n)))) {
          throw new Error('Embedding response contains invalid or inconsistent vectors');
        }
        return data.map((d: any) => d.embedding);
      } catch (e: any) {
        // Only explicit server 5xx failures are retried; malformed vectors and
        // authentication/configuration errors require intervention.
        if (e?.status >= 500 && attempt < retries) {
          await new Promise(r => setTimeout(r, [2000, 5000, 15000][Math.min(attempt, 2)]));
          continue;
        }
        if (e?.status >= 500 || e?.message === 'Inference request failed. Check the server address, network and response format.') {
          throw new ServerUnavailableError(this.cfg.baseUrl, e.message);
        }
        throw e;
      }
    }
  }
}
