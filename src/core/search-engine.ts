/**
 * Search Engine - Semantic search using cosine similarity
 * 
 * Supports multi-chunk documents with MaxSim aggregation:
 * - Each document may have multiple embedding chunks
 * - Search returns the max similarity across all chunks per document
 * - This ensures that matching any part of a document ranks it highly
 */

import { Logger } from '../utils/logger';
import { PaperEmbedding, IVectorStore, getVectorStore } from './storage-factory';
import { VectorStoreSQLite, TextSourceType } from './vector-store-sqlite';
import { EmbeddingPipeline, embeddingPipeline } from './embedding-pipeline';
import { identityFromItem } from './identity-resolver';
import { getActiveModelId } from './model-registry';
import { bestChunkPerItem, ChunkMatch, countMatchingTerms } from './keyword-backfill';
import { queryQdrant, qdrantItemChunks } from './qdrant-store';
import { trackSearch } from './search-activity';

declare const Zotero: any;

export interface SearchResult {
  // Stable identity (always present)
  itemPk: number;              // Internal surrogate PK; stable within DB lifetime, useful for de-dup
  libraryKey: string;          // 'user' | 'group:<groupID>' | 'orphan' (only if explicitly requested)
  itemKey: string;             // Zotero 8-char key, stable across machines

  // Resolved local convenience (may be undefined for orphans)
  itemId?: number;             // Current Zotero.Item.id resolved at read time
  libraryId?: number;          // Current local library ID resolved at read time

  title: string;
  similarity: number;          // 0-1 cosine similarity (max across chunks, or per-chunk if returnAllChunks)
  textSource: TextSourceType;  // Section type: summary, methods, findings, content
  matchedChunkIndex?: number;  // Which chunk had the highest similarity
  chunkIndex?: number;         // Chunk index (when returnAllChunks=true)
  chunkText?: string;          // Text of the matched chunk (populated for top results only, for snippet display)
  authors?: string[];          // Optional: author names for display
  year?: number;               // Optional: publication year for display
  pageNumber?: number;         // 1-based page number of matched chunk
  paragraphIndex?: number;     // 0-based paragraph index within page
  noteKey?: string;            // Key of the child note the matched chunk came from
}

export interface SearchOptions {
  topK?: number;
  minSimilarity?: number;
  libraryId?: number;
  excludeItemIds?: number[];
  returnAllChunks?: boolean;  // If true, return all matching chunks instead of MaxSim aggregation
  /**
   * Pre-computed, L2-normalized query vector. Lets a caller that already
   * embedded the query (hybrid search, which reuses it to back-fill its keyword
   * leg) skip a second inference — a whole extra HTTP round trip on a
   * server-backed model.
   */
  queryEmbedding?: Float32Array;
}

const DEFAULT_OPTIONS: Required<Omit<SearchOptions, 'libraryId' | 'excludeItemIds' | 'queryEmbedding'>> = {
  topK: 20,
  minSimilarity: 0.3,
  returnAllChunks: false,
};

/**
 * Internal structure for MaxSim aggregation
 */
interface ItemSimilarity {
  itemPk: number;
  libraryKey: string;
  itemKey: string;
  itemId?: number;
  libraryId?: number;
  title: string;
  textSource: TextSourceType;
  maxSimilarity: number;
  matchedChunkIndex: number;
  pageNumber?: number;
  paragraphIndex?: number;
  noteKey?: string;
}

export class SearchEngine {
  private store: IVectorStore | null = null;
  private pipeline: EmbeddingPipeline;
  private logger: Logger;

  constructor(pipeline: EmbeddingPipeline = embeddingPipeline) {
    this.pipeline = pipeline;
    this.logger = new Logger('SearchEngine');
  }

  /**
   * Initialize the search engine (pipeline and store)
   */
  async init(): Promise<void> {
    this.logger.info('Initializing search engine...');
    
    // Initialize embedding pipeline if needed
    if (!this.pipeline.isReady()) {
      this.logger.info('Initializing embedding pipeline...');
      await this.pipeline.init();
    }
    
    // Initialize vector store if needed
    const store = this.getStore();
    if (!store.isReady()) {
      this.logger.info('Initializing vector store...');
      await store.init();
    }
    
    this.logger.info('Search engine initialized');
  }

  /**
   * Check if the search engine is ready
   */
  isReady(): boolean {
    return this.pipeline.isReady();
  }

  /**
   * Get the vector store (lazy initialization)
   */
  private getStore(): IVectorStore {
    if (!this.store) {
      this.store = getVectorStore();
    }
    return this.store;
  }

  /**
   * Search for papers similar to a query string
   * Uses MaxSim aggregation: returns max similarity across all chunks per document
   */
  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    return trackSearch(() => this.searchInternal(query, options));
  }

  private async searchInternal(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const opts = { ...DEFAULT_OPTIONS, ...options };

    this.logger.info(`Searching for: "${query.substring(0, 50)}..."`);
    const startTime = Date.now();

    const queryFloat32 = opts.queryEmbedding ?? (await this.embedQueryNormalized(query));

    const results = await queryQdrant(Array.from(queryFloat32), opts, [], query);
    this.logger.info(`Qdrant returned ${results.length} results in ${Date.now() - startTime}ms`);
    return results;
  }

  /**
   * Find papers similar to a given paper, by local Zotero item ID.
   *
   * Resolves the local item to its stable identity (libraryKey + itemKey) and
   * delegates to {@link findSimilarByIdentity}. Prefer the identity-keyed
   * method for any code path that already has stable identity in hand.
   */
  async findSimilar(itemId: number, options: SearchOptions = {}): Promise<SearchResult[]> {
    const item = Zotero.Items.get(itemId);
    if (!item) {
      throw new Error(`findSimilar: item ${itemId} not in Zotero`);
    }
    const identity = identityFromItem(item);
    if (!identity) {
      throw new Error(`findSimilar: unable to resolve identity for item ${itemId}`);
    }
    return this.findSimilarByIdentity(identity.libraryKey, identity.itemKey, options);
  }

  /**
   * Find papers similar to a source paper identified by (libraryKey, itemKey).
   * Uses MaxSim aggregation: returns max similarity across all chunks per document.
   *
   * This is the identity-keyed entry point for "similar documents". Source paper
   * lookups go through the identity-keyed store API; callers don't need a live
   * Zotero item.
   */
  async findSimilarByIdentity(
    libraryKey: string,
    itemKey: string,
    options: SearchOptions = {}
  ): Promise<SearchResult[]> {
    return trackSearch(() => this.findSimilarByIdentityInternal(libraryKey, itemKey, options));
  }

  private async findSimilarByIdentityInternal(
    libraryKey: string,
    itemKey: string,
    options: SearchOptions = {}
  ): Promise<SearchResult[]> {
    this.logger.info(`Finding papers similar to (${libraryKey}, ${itemKey})`);

    const source = await qdrantItemChunks(libraryKey, itemKey);
    if (!source.length) throw new Error('This paper has no Qdrant index for the active model');
    const byItem = new Map<string, SearchResult>();
    const opts = { ...DEFAULT_OPTIONS, ...options };
    // Only source-paper vectors are read. Each target search runs in Qdrant.
    for (let i = 0; i < source.length; i += 4) {
      const batches = await Promise.all(source.slice(i, i + 4).map(e => queryQdrant(e.embedding, opts, [JSON.stringify([libraryKey, itemKey])])));
      for (const r of batches.flat()) {
        const key = JSON.stringify([r.libraryKey, r.itemKey]);
        if (!byItem.has(key) || byItem.get(key)!.similarity < r.similarity) byItem.set(key, r);
      }
    }
    return [...byItem.values()].sort((a,b) => b.similarity - a.similarity).slice(0, opts.topK);
  }

  /**
   * Embed a search query and return it L2-normalized, so a dot product against
   * a stored chunk vector is the cosine similarity.
   */
  async embedQueryNormalized(query: string): Promise<Float32Array> {
    // Auto-initialize pipeline if needed (supports cold-start from API)
    if (!this.pipeline.isReady()) {
      this.logger.info('Auto-initializing embedding pipeline for search...');
      await this.pipeline.init();
    }

    // Use embedQuery for search queries (applies search_query: prefix)
    const { embedding } = await this.pipeline.embedQuery(query);

    const vector = new Float32Array(embedding);
    let norm = 0;
    for (let i = 0; i < vector.length; i++) {
      norm += vector[i] * vector[i];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < vector.length; i++) {
        vector[i] /= norm;
      }
    }
    return vector;
  }

  /**
   * Score a specific set of items against an already-embedded query, returning
   * each item's closest chunk (MaxSim). No threshold is applied: the caller
   * decides what to do with a low score, and an item missing from the result
   * means it has no chunks under the active model at all.
   *
   * This exists for hybrid search's keyword leg, whose hits arrive with no
   * vector attached (issue #44). It reads the same in-memory embedding cache
   * the semantic leg used, so it costs a dot product per chunk of the requested
   * items and touches neither the model nor the database.
   */
  async scoreItems(
    queryEmbedding: Float32Array,
    itemIds: number[],
    options: { libraryId?: number; terms?: string[] } = {}
  ): Promise<Map<number, ChunkMatch>> {
    if (itemIds.length === 0) return new Map();
    return trackSearch(() => this.scoreItemsInternal(queryEmbedding, itemIds, options));
  }

  private async scoreItemsInternal(
    queryEmbedding: Float32Array,
    itemIds: number[],
    options: { libraryId?: number; terms?: string[] }
  ): Promise<Map<number, ChunkMatch>> {

    const wanted = new Set(itemIds);
    const candidates: any[] = [];
    for (const id of wanted) {
      const ident = identityFromItem(Zotero.Items.get(id));
      if (!ident) continue;
      for (const e of await qdrantItemChunks(ident.libraryKey, ident.itemKey)) {
        if (options.libraryId !== undefined && e.libraryId !== options.libraryId) continue;
        const norm = Math.sqrt(e.embedding.reduce((s,n) => s+n*n,0)) || 1;
        candidates.push({ ...e, embedding: Float32Array.from(e.embedding, n => n/norm) });
      }
    }

    const termHits = await this.countTermHits(candidates, options.terms);

    return bestChunkPerItem(queryEmbedding, candidates, wanted, { termHits });
  }

  /**
   * Count, per candidate chunk, how many distinct query terms its text
   * contains.
   *
   * Only the chunks of the items being scored are read, and only those that
   * literally contain a term come back, so this is a small query however large
   * the index is. Returns undefined when there is nothing to match, which
   * leaves the ranking as plain MaxSim.
   */
  private async countTermHits(
    candidates: Array<{ itemPk: number }>,
    terms?: string[]
  ): Promise<Map<string, number> | undefined> {
    if (!terms || terms.length === 0 || candidates.length === 0) return undefined;

    const store = this.getStore();
    if (typeof (store as VectorStoreSQLite).getChunkTextsContaining !== 'function') return undefined;

    const itemPks = Array.from(new Set(candidates.map(c => c.itemPk).filter(pk => pk !== undefined)));
    if (itemPks.length === 0) return undefined;

    let texts: Map<string, string>;
    try {
      texts = await (store as VectorStoreSQLite).getChunkTextsContaining(itemPks, terms);
    } catch (e) {
      this.logger.debug(`countTermHits failed (non-fatal): ${e}`);
      return undefined;
    }

    const hits = new Map<string, number>();
    for (const [key, text] of texts) {
      const count = countMatchingTerms(text, terms);
      if (count > 0) hits.set(key, count);
    }
    return hits;
  }

  /**
   * Batch-fetch chunk texts by (itemPk, chunkIndex). Best-effort: a store that
   * cannot serve them yields an empty map rather than failing the search.
   */
  async fetchChunkTexts(
    pairs: Array<{ itemPk: number; chunkIndex: number }>
  ): Promise<Map<string, string>> {
    if (pairs.length === 0) return new Map();
    const store = this.getStore();
    if (typeof (store as VectorStoreSQLite).getChunkTexts !== 'function') return new Map();
    try {
      return await trackSearch(() => (store as VectorStoreSQLite).getChunkTexts(pairs));
    } catch (e) {
      this.logger.debug(`fetchChunkTexts failed (non-fatal): ${e}`);
      return new Map();
    }
  }

  /**
   * Fill in `chunkText` on the given results by batch-fetching the matched
   * chunk's text from the store. Best-effort: failures leave chunkText
   * undefined (the UI simply shows no snippet for that row).
   */
  private async populateChunkText(results: SearchResult[]): Promise<void> {
    if (results.length === 0) return;

    const store = this.getStore();
    if (typeof (store as VectorStoreSQLite).getChunkTexts !== 'function') return;

    const pairs = results
      .map(r => ({ itemPk: r.itemPk, chunkIndex: r.matchedChunkIndex }))
      .filter((p): p is { itemPk: number; chunkIndex: number } => p.chunkIndex !== undefined);
    if (pairs.length === 0) return;

    try {
      const texts = await (store as VectorStoreSQLite).getChunkTexts(pairs);
      for (const r of results) {
        if (r.matchedChunkIndex === undefined) continue;
        const text = texts.get(`${r.itemPk}:${r.matchedChunkIndex}`);
        if (text) r.chunkText = text;
      }
    } catch (e) {
      this.logger.debug(`populateChunkText failed (non-fatal): ${e}`);
    }
  }

  /**
   * Optimized dot product for normalized Float32Arrays
   * Since vectors are pre-normalized, dot product equals cosine similarity
   */
  private dotProductFloat32(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) {
      this.logger.error(`Vectors must have the same length (a=${a.length}, b=${b.length})`);
      return 0;
    }

    let dotProduct = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
    }

    return dotProduct;
  }

  /**
   * Get search statistics
   */
  async getStats(): Promise<{ indexedPapers: number; modelId: string }> {
    const store = this.getStore();
    const stats = await store.getStats();
    return {
      indexedPapers: stats.indexedPapers,
      modelId: stats.modelId,
    };
  }
}

// Singleton instance
export const searchEngine = new SearchEngine();
