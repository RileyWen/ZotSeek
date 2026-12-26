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

export interface EmbedRequestOptions {
  modelOverride?: string;
  inputType?: 'document' | 'query';
  outputDimension?: number;
}

export class ServerEmbeddingClient extends InferenceHttpClient {
  constructor(cfg: ServerClientConfig) { super(cfg, 300); }

  async probe(opts?: EmbedRequestOptions): Promise<number> {
    return (await this.embed(['zotseek probe'], 0, undefined, opts))[0].length;
  }

  async embed(input: string | string[], retries = 3, signal?: AbortSignal, opts?: EmbedRequestOptions): Promise<number[][]> {
    const count = typeof input === 'string' ? 1 : input.length;
    if (!count) return [];
    const reqBody: Record<string, any> = {
      model: opts?.modelOverride || this.cfg.serverModelName,
      input,
    };
    if (opts?.inputType) reqBody.input_type = opts.inputType;
    if (opts?.outputDimension && opts.outputDimension > 0) reqBody.output_dimension = opts.outputDimension;
    for (let attempt = 0; ; attempt++) {
      try {
        const json = await this.request('embeddings', {
          method: 'POST', body: JSON.stringify(reqBody),
        }, undefined, signal);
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
        if (e?.status === 413 && Array.isArray(input) && input.length > 1) {
          const mid = Math.ceil(input.length/2);
          return [...await this.embed(input.slice(0,mid), retries, signal, opts), ...await this.embed(input.slice(mid), retries, signal, opts)];
        }
        if ((e?.status >= 500 || e?.status === 429) && attempt < retries) {
          if (signal?.aborted) throw new Error('Cancelled by user');
          const header = e.retryAfter;
          const requested = header ? (/^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-Date.now()) : 0;
          if (requested > 300000) throw new Error('Inference rate limit: retry after the server cooldown');
          await new Promise<void>((resolve, reject) => {
            const abort = () => { clearTimeout(timer); reject(new Error('Cancelled by user')); };
            const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, Math.max(requested || 0, [2000, 5000, 15000][Math.min(attempt, 2)]));
            signal?.addEventListener('abort', abort, { once: true });
          });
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
