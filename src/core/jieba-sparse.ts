/**
 * Pure TypeScript 1:1 port of fxsjy/jieba (MIT) cut_for_search + CRC32 BM25 sparse vector builder.
 *
 * Produces bit-for-bit identical tokens, CRC32 indices, and BM25 weights as
 * RileyWen/zotero-mcp's src/zotero_mcp/qdrant_sparse.py so both Zotero desktop (ZotSeek)
 * and Python AI agents (zotero-mcp) share the exact same Qdrant sparse vector space.
 */

declare const Zotero: any;
declare const rootURI: string | undefined;

export interface HmmTables {
  P: Record<string, number>;
  trans: Record<string, Record<string, number>>;
  emit: Record<string, Record<string, number>>;
}

export interface SparseVectorData {
  indices: number[];
  values: number[];
}

const PREV_STATUS: Record<string, string[]> = {
  B: ['E', 'S'],
  M: ['M', 'B'],
  S: ['S', 'E'],
  E: ['B', 'M'],
};
const STATES = ['B', 'M', 'E', 'S'] as const;
const MIN_FLOAT = -3.14e100;

const RE_HAN_HMM = /([\u4e00-\u9fd5]+)/;
const RE_SKIP_HMM = /([a-zA-Z0-9]+(?:\.\d+)?%?)/;
const RE_ALNUM = /[A-Za-z0-9][A-Za-z0-9._/%-]{0,40}/g;
const RE_CJK_SPAN = /[\u4e00-\u9fff]+/g;

export const STOPWORDS = new Set<string>([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个',
  '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好',
  '自己', '这', '那', '中', '为', '以', '及', '与', '或', '之', '于', '而', '其',
  'the', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'is', 'are', 'was', 'were', 'be', 'and', 'or', 'as', 'it', 'this', 'that',
]);

// Standard IEEE 802.3 CRC32 table matching Python's zlib.crc32
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

const utf8Encoder = new TextEncoder();

export function crc32HashToken(token: string): number {
  const bytes = utf8Encoder.encode(token);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0) & 0x7fffffff;
}

export class JiebaTokenizer {
  private freq = new Map<string, number>();
  private total = 0;
  private hmm: HmmTables;

  constructor(dictText: string, hmm: HmmTables) {
    this.hmm = hmm;
    this.loadDict(dictText);
  }

  private loadDict(dictText: string): void {
    const lines = dictText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const word = parts[0];
      const f = Number(parts[1]);
      if (!Number.isFinite(f)) continue;
      this.freq.set(word, f);
      this.total += f;
      for (let ch = 0; ch < word.length; ch++) {
        const wfrag = word.slice(0, ch + 1);
        if (!this.freq.has(wfrag)) {
          this.freq.set(wfrag, 0);
        }
      }
    }
  }

  private getDAG(sentence: string): number[][] {
    const n = sentence.length;
    const dag: number[][] = new Array(n);
    for (let k = 0; k < n; k++) {
      const tmplist: number[] = [];
      let i = k;
      let frag = sentence[k];
      while (i < n && this.freq.has(frag)) {
        if (this.freq.get(frag)! > 0) {
          tmplist.push(i);
        }
        i++;
        if (i < n) frag = sentence.slice(k, i + 1);
      }
      if (tmplist.length === 0) {
        tmplist.push(k);
      }
      dag[k] = tmplist;
    }
    return dag;
  }

  private calc(sentence: string, dag: number[][]): Array<[number, number]> {
    const n = sentence.length;
    const route: Array<[number, number]> = new Array(n + 1);
    route[n] = [0, 0];
    const logtotal = Math.log(this.total);
    for (let idx = n - 1; idx >= 0; idx--) {
      let bestScore = -Infinity;
      let bestX = -1;
      const edges = dag[idx];
      for (let j = 0; j < edges.length; j++) {
        const x = edges[j];
        const f = this.freq.get(sentence.slice(idx, x + 1)) || 1;
        const score = Math.log(f) - logtotal + route[x + 1][0];
        if (score > bestScore || (score === bestScore && x > bestX)) {
          bestScore = score;
          bestX = x;
        }
      }
      route[idx] = [bestScore, bestX];
    }
    return route;
  }

  private viterbi(obs: string): string[] {
    const n = obs.length;
    const V: Array<Record<string, number>> = [{}];
    let path: Record<string, string[]> = {};
    const { P: startP, trans: transP, emit: emitP } = this.hmm;

    for (const y of STATES) {
      const em = emitP[y]?.[obs[0]];
      V[0][y] = startP[y] + (em !== undefined ? em : MIN_FLOAT);
      path[y] = [y];
    }

    for (let t = 1; t < n; t++) {
      const vt: Record<string, number> = {};
      V.push(vt);
      const newpath: Record<string, string[]> = {};
      const ch = obs[t];
      for (const y of STATES) {
        const emRaw = emitP[y]?.[ch];
        const emP = emRaw !== undefined ? emRaw : MIN_FLOAT;
        let bestProb = -Infinity;
        let bestState = '';
        for (const y0 of PREV_STATUS[y]) {
          const trRaw = transP[y0]?.[y];
          const trP = trRaw !== undefined ? trRaw : MIN_FLOAT;
          const prob = V[t - 1][y0] + trP + emP;
          if (prob > bestProb || (prob === bestProb && y0 > bestState)) {
            bestProb = prob;
            bestState = y0;
          }
        }
        vt[y] = bestProb;
        newpath[y] = [...path[bestState], y];
      }
      path = newpath;
    }

    const last = V[n - 1];
    const bestFinal = last.S >= last.E ? 'S' : 'E';
    return path[bestFinal];
  }

  private hmmCutHan(sentence: string): string[] {
    const posList = this.viterbi(sentence);
    const out: string[] = [];
    let begin = 0;
    let nexti = 0;
    for (let i = 0; i < sentence.length; i++) {
      const pos = posList[i];
      if (pos === 'B') {
        begin = i;
      } else if (pos === 'E') {
        out.push(sentence.slice(begin, i + 1));
        nexti = i + 1;
      } else if (pos === 'S') {
        out.push(sentence[i]);
        nexti = i + 1;
      }
    }
    if (nexti < sentence.length) {
      out.push(sentence.slice(nexti));
    }
    return out;
  }

  private hmmCut(sentence: string): string[] {
    const out: string[] = [];
    const blocks = sentence.split(RE_HAN_HMM);
    for (const blk of blocks) {
      if (!blk) continue;
      if (RE_HAN_HMM.test(blk)) {
        for (const w of this.hmmCutHan(blk)) out.push(w);
      } else {
        for (const x of blk.split(RE_SKIP_HMM)) {
          if (x) out.push(x);
        }
      }
    }
    return out;
  }

  cutDAG(sentence: string): string[] {
    const dag = this.getDAG(sentence);
    const route = this.calc(sentence, dag);
    const out: string[] = [];
    let x = 0;
    let buf = '';
    const n = sentence.length;

    const flushBuf = () => {
      if (!buf) return;
      if (buf.length === 1) {
        out.push(buf);
      } else if (!this.freq.get(buf)) {
        for (const t of this.hmmCut(buf)) out.push(t);
      } else {
        for (const elem of buf) out.push(elem);
      }
      buf = '';
    };

    while (x < n) {
      const y = route[x][1] + 1;
      const lWord = sentence.slice(x, y);
      if (y - x === 1) {
        buf += lWord;
      } else {
        flushBuf();
        out.push(lWord);
      }
      x = y;
    }
    flushBuf();
    return out;
  }

  cutForSearch(span: string): string[] {
    const words = this.cutDAG(span);
    const out: string[] = [];
    for (const w of words) {
      if (w.length > 2) {
        for (let i = 0; i < w.length - 1; i++) {
          const gram2 = w.slice(i, i + 2);
          if (this.freq.get(gram2)) out.push(gram2);
        }
      }
      if (w.length > 3) {
        for (let i = 0; i < w.length - 2; i++) {
          const gram3 = w.slice(i, i + 3);
          if (this.freq.get(gram3)) out.push(gram3);
        }
      }
      out.push(w);
    }
    return out;
  }

  tokenize(text: string): string[] {
    if (!text) return [];
    const tokens: string[] = [];

    RE_ALNUM.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RE_ALNUM.exec(text)) !== null) {
      const raw = m[0].replace(/^[._/%-]+|[._/%-]+$/g, '').toLowerCase();
      if (!raw || STOPWORDS.has(raw)) continue;
      tokens.push(raw);
      if (raw.includes('/') || raw.includes('_') || raw.includes('-')) {
        for (const part of raw.split(/[/_-]+/)) {
          if (part && part !== raw && !STOPWORDS.has(part)) {
            tokens.push(part);
          }
        }
      }
    }

    RE_CJK_SPAN.lastIndex = 0;
    while ((m = RE_CJK_SPAN.exec(text)) !== null) {
      for (const tok of this.cutForSearch(m[0])) {
        const t = tok.trim();
        if (t && !STOPWORDS.has(t)) tokens.push(t);
      }
    }

    return tokens;
  }

  buildSparseVector(
    text: string,
    isQuery = false,
    k1 = 1.2,
    b = 0.75,
    avgdl = 220.0,
  ): SparseVectorData {
    const toks = this.tokenize(text);
    if (!toks.length) return { indices: [], values: [] };

    const counts = new Map<string, number>();
    for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
    const dl = toks.length;
    const idxWeights = new Map<number, number>();

    for (const [tok, tf] of counts.entries()) {
      const idx = crc32HashToken(tok);
      const w = isQuery
        ? 1.0 + Math.log(1.0 + tf)
        : (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * (dl / avgdl)));
      idxWeights.set(idx, (idxWeights.get(idx) || 0.0) + w);
    }

    const sorted = [...idxWeights.entries()].sort((a, c) => a[0] - c[0]);
    return {
      indices: sorted.map(([i]) => i),
      values: sorted.map(([, v]) => v),
    };
  }
}

let cachedTokenizer: JiebaTokenizer | null = null;
let loadingPromise: Promise<JiebaTokenizer> | null = null;

async function gunzipToString(buf: ArrayBuffer): Promise<string> {
  const DS = (globalThis as any).DecompressionStream || Zotero?.getMainWindow?.()?.DecompressionStream;
  if (!DS) {
    throw new Error('DecompressionStream is unavailable in this runtime');
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DS('gzip'));
  return await new Response(stream).text();
}

/** Lazy-load JiebaTokenizer inside Zotero chrome/plugin scope from content/jieba/*.gz. */
export async function getJiebaTokenizer(
  customLoader?: () => Promise<{ dictText: string; hmm: HmmTables }>,
): Promise<JiebaTokenizer> {
  if (cachedTokenizer) return cachedTokenizer;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    if (customLoader) {
      const { dictText, hmm } = await customLoader();
      cachedTokenizer = new JiebaTokenizer(dictText, hmm);
      return cachedTokenizer;
    }
    const base = typeof rootURI === 'string' && rootURI
      ? rootURI
      : (Zotero?.ZotSeek?.rootURI || '');
    if (!base) {
      throw new Error('ZotSeek rootURI unavailable for loading content/jieba assets');
    }
    const [dictResp, hmmResp] = await Promise.all([
      fetch(`${base}content/jieba/dict.txt.gz`),
      fetch(`${base}content/jieba/hmm.json.gz`),
    ]);
    if (!dictResp.ok || !hmmResp.ok) {
      throw new Error(`Failed loading jieba assets (HTTP ${dictResp.status}/${hmmResp.status})`);
    }
    const [dictText, hmmText] = await Promise.all([
      gunzipToString(await dictResp.arrayBuffer()),
      gunzipToString(await hmmResp.arrayBuffer()),
    ]);
    cachedTokenizer = new JiebaTokenizer(dictText, JSON.parse(hmmText));
    return cachedTokenizer;
  })();
  try {
    return await loadingPromise;
  } finally {
    loadingPromise = null;
  }
}

export function resetJiebaCacheForTest(): void {
  cachedTokenizer = null;
  loadingPromise = null;
}
