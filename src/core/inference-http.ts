/** Shared transport for explicitly configured inference services. */
declare const Zotero: any;

export interface InferenceConfig {
  baseUrl: string;
  serverModelName: string;
  apiKey?: string;
  timeoutSeconds?: number;
  batchSize?: number;
  concurrency?: number;
}

export function inferenceBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); }
  catch { throw new Error('Invalid inference server URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP/HTTPS API base URL without embedded credentials, query or fragment');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/v\d+$/.test(path) ? path : `${path}/v1`;
  return url.href.replace(/\/+$/, '');
}

export function inferenceTimeout(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(300, Math.max(5, Math.round(value))) : fallback;
}

export class InferenceHttpClient {
  constructor(protected cfg: InferenceConfig, private defaultTimeout = 30) {}

  protected async request(path: string, init: { method: string; body?: string }, timeoutSeconds?: number, signal?: AbortSignal): Promise<any> {
    const url = `${inferenceBaseUrl(this.cfg.baseUrl)}/${path}`;
    let AC: typeof AbortController | undefined;
    if (typeof AbortController !== 'undefined') AC = AbortController;
    else { try { AC = Zotero.getMainWindow?.()?.AbortController; } catch { /* timer still works */ } }
    const controller = AC ? new AC() : null;
    const seconds = inferenceTimeout(timeoutSeconds ?? this.cfg.timeoutSeconds, this.defaultTimeout);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    if (signal?.aborted) throw new Error('Cancelled by user');
    const abort = () => controller?.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetch(url, { ...init, headers, redirect: 'error', ...(controller ? { signal: controller.signal } : {}) });
          if (!response.ok) {
            // Do not echo server bodies: they may contain credentials or library text.
            const error = new Error(`Inference request failed (HTTP ${response.status}). Check the API key, model and server settings.`) as Error & { status: number };
            error.status = response.status;
            (error as any).retryAfter = response.headers.get('Retry-After');
            throw error;
          }
          return response.json();
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Inference request timed out after ${seconds} seconds`));
            controller?.abort();
          }, seconds * 1000);
        }),
      ]);
    } catch (e: any) {
      if (signal?.aborted) throw new Error('Cancelled by user');
      if (typeof e?.status === 'number' || /^Inference request timed out/.test(e?.message || '')) throw e;
      throw new Error('Inference request failed. Check the server address, network and response format.');
    } finally { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  async listModels(): Promise<string[]> {
    const json = await this.request('models', { method: 'GET' }, 10);
    return (Array.isArray(json?.data) ? json.data : [])
      .filter((m: any) => typeof m?.id === 'string').map((m: any) => m.id);
  }
}
