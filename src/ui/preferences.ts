/**
 * Preferences pane handler
 * Manages the preference window UI and interactions
 */

import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import { autoIndexManager } from '../core/auto-index-manager';
import { getAllModels, getActiveModelId, getModel, removeServerModel, serverModelIdentity, getServerModelEntries, inferServerPrefixes, addServerModel } from '../core/model-registry';
import { isModelOnDisk, ensureModelDownloaded, removeModelFiles } from '../core/model-download';
import { vectorStoreSQLite } from '../core/vector-store-sqlite';
import { embeddingPipeline } from '../core/embedding-pipeline';
import { ServerEmbeddingClient } from '../core/server-embedding-client';
import { inferenceBaseUrl, inferenceTimeout, InferenceHttpClient } from '../core/inference-http';
import { getRerankerConfig, saveRerankerConfig, ServerRerankerClient } from '../core/reranker';

declare const Services: any;
declare const Zotero: any;

/** Re-entrancy guard: prevents two rapid model-change events from racing. */
let modelSwitchInProgress = false;

/**
 * Returns true when the preferences document is still alive and usable.
 * Guards DOM touches after long awaits (e.g. after reindexForActiveModel
 * returns, the user may have closed the prefs window).
 */
function docAlive(doc: any): boolean {
  try { return !!doc && !!doc.getElementById; } catch { return false; }
}

function confirmDownload(model: any): boolean {
  return Services.prompt.confirm(null, 'Download model',
    `Selecting ${model.label} downloads about ${model.approxSizeMB} MB once from huggingface.co `
    + `to your computer. None of your library is sent anywhere. Continue?`);
}

async function maybePromptReindex(doc: any, modelId: string): Promise<void> {
  const { covered, total } = await vectorStoreSQLite.getCoverage(modelId);
  if (total === 0 || covered >= total) return;
  const missing = total - covered;
  const yes = Services.prompt.confirm(null, 'Index remaining items',
    `This model covers ${covered} of ${total} items. Index the remaining ${missing} `
    + `in the background now? You can keep using Zotero while it runs.`);
  if (yes) {
    const zs = (typeof Zotero !== 'undefined') ? (Zotero as any).ZotSeek : null;
    if (zs && zs.api && typeof zs.api.reindexForActiveModel === 'function') {
      await zs.api.reindexForActiveModel();
      // Guard: prefs window may have been closed while reindex ran
      if (docAlive(doc)) await renderCoverage(doc);
    } else {
      if (docAlive(doc)) {
        const statusEl = doc.getElementById('zotseek-embeddingModel-status');
        if (statusEl) statusEl.textContent = 'Could not start indexing; try reopening preferences.';
      }
    }
  }
}

async function populateModelMenu(doc: any): Promise<void> {
  const menu = doc.getElementById('zotseek-pref-embeddingModel');
  if (!menu) return;
  const popup = menu.querySelector('menupopup');
  if (!popup) return;
  popup.replaceChildren();
  for (const m of getAllModels()) {
    const onDisk = m.runtime === 'server' || await isModelOnDisk(m);
    const status = m.runtime === 'server'
      ? 'via server'
      : (onDisk ? 'Downloaded' : `Download · ${m.approxSizeMB} MB`);
    const mi = doc.createXULElement('menuitem');
    mi.setAttribute('value', m.id);
    mi.setAttribute('label', `${m.label} · ${m.dimensions}d${m.multilingual ? ' · multilingual' : ''} · ${status}`);
    popup.appendChild(mi);
  }
  const active = getActiveModelId();
  const items = popup.querySelectorAll('menuitem');
  for (let i = 0; i < items.length; i++) {
    if (items[i].getAttribute('value') === active) { menu.selectedIndex = i; break; }
  }
  const download = doc.getElementById('zotseek-download-model');
  const model = getModel(active);
  if (download) {
    download.hidden = !model || model.runtime === 'server' || await isModelOnDisk(model);
    download.disabled = modelSwitchInProgress;
  }
}

async function renderCoverage(doc: any): Promise<void> {
  const active = getActiveModelId();
  const { covered, total } = await vectorStoreSQLite.getCoverage(active);
  const el = doc.getElementById('zotseek-embeddingModel-coverage');
  if (!el) return;
  el.replaceChildren();
  const text = doc.createElement('span');
  text.textContent = total === 0
    ? 'No items indexed yet.'
    : `${covered} of ${total} items searchable with the active model.`;
  el.appendChild(text);
  // When the active model doesn't cover the whole library yet, offer a button
  // to index the missing items (without having to switch models to get the prompt).
  const model = getModel(active);
  const available = model && (model.runtime === 'server' || await isModelOnDisk(model));
  if (available && total > 0 && covered < total) {
    const zs = (typeof Zotero !== 'undefined') ? (Zotero as any).ZotSeek : null;
    const busy = !!(zs && zs.indexing);
    const btn = doc.createElement('button') as any;
    btn.style.cssText = 'margin-left:8px;';
    btn.textContent = busy ? 'Indexing in the background...' : `Index remaining ${total - covered}`;
    btn.disabled = busy;
    if (!busy) {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Indexing in the background...';
        try {
          if (zs && zs.api && typeof zs.api.reindexForActiveModel === 'function') {
            await zs.api.reindexForActiveModel();
          }
        } catch { /* progress + errors are surfaced by the indexing UI */ }
        if (docAlive(doc)) await renderCoverage(doc);
      });
    }
    el.appendChild(btn);
  }
}

async function renderManageModels(doc: any): Promise<void> {
  const host = doc.getElementById('zotseek-manageModels');
  if (!host) return;
  host.replaceChildren();
  host.style.cssText = 'display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px 12px;align-items:center;';
  const active = getActiveModelId();
  const statsByModel = new Map(
    (await vectorStoreSQLite.getPerModelStats()).map(s => [s.modelId, s]));
  for (const m of getAllModels()) {
    if (m.runtime !== 'server') {
      const onDisk = await isModelOnDisk(m);
      if (!onDisk) continue;
    }
    const label = doc.createElement('span');
    const labelText = m.runtime === 'server'
      ? `${m.label} · ${m.dimensions}d · via server (${m.baseUrl})`
      : `${m.label} · ${m.dimensions}d`;
    label.textContent = labelText;
    label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    label.title = labelText;
    // Per-model index statistics (items / chunks / embedding storage).
    const st = statsByModel.get(m.id);
    const statsEl = doc.createElement('span');
    statsEl.style.cssText = 'font-size:11px;opacity:.6;white-space:nowrap;';
    if (st && st.chunks > 0) {
      const mb = st.storageBytes / 1024 / 1024;
      statsEl.textContent = `${st.items} items · ${st.chunks} chunks · ${mb >= 1 ? mb.toFixed(0) + ' MB' : '<1 MB'}`;
    } else {
      statsEl.textContent = 'not indexed';
    }
    const btn = doc.createElement('button') as any;
    const removable = m.id !== active;
    btn.textContent = 'Remove';
    btn.disabled = !removable;
    if (!removable) {
      btn.title = 'Active model, switch to another model first to remove this one';
    }
    btn.addEventListener('click', async () => {
      const yes = Services.prompt.confirm(null, 'Remove model',
        m.runtime === 'server'
          ? `Remove ${m.label} from ZotSeek and delete its embeddings from your library? The server itself is not touched.`
          : `Remove ${m.label} files and its embeddings from your library?`);
      if (!yes) return;
      if (m.runtime === 'server') {
        removeServerModel(m.id);
      } else {
        await removeModelFiles(m);
      }
      await vectorStoreSQLite.deleteModelEmbeddings(m.id);
      if (docAlive(doc)) await renderManageModels(doc);
      if (docAlive(doc)) await populateModelMenu(doc);
    });
    const reason = doc.createElement('span');
    reason.textContent = removable ? '' : 'Active';
    reason.style.cssText = 'font-size:11px;opacity:.6;white-space:nowrap;';
    host.append(label, statsEl, reason, btn);
  }
  const note = doc.createElement('div');
  note.textContent = 'Remove deletes a downloaded model and its embeddings. Switch to another model before removing the active model.';
  note.style.cssText = 'font-size:11px;opacity:.6;margin-top:8px;grid-column: 1 / -1;';
  host.appendChild(note);
}

/** Explicit selection/download only: startup never downloads model weights. */
async function activateEmbeddingModel(doc: any, id: string | undefined): Promise<void> {
  // Re-entrancy guard: two rapid selections must not race setModel + reindex
  if (modelSwitchInProgress) return;
  modelSwitchInProgress = true;
  if (!id) { modelSwitchInProgress = false; return; }
  const model = getModel(id);
  if (!model) { modelSwitchInProgress = false; return; }
  const download = doc.getElementById('zotseek-download-model');
  if (download) download.disabled = true;
  const statusEl = doc.getElementById('zotseek-embeddingModel-status');
  try {
    if (model.runtime !== 'server' && !(await isModelOnDisk(model))) {
      if (!confirmDownload(model)) {
        if (docAlive(doc)) await populateModelMenu(doc);
        return;
      }
      if (docAlive(doc) && statusEl) statusEl.textContent = `Downloading ${model.label}...`;
      await ensureModelDownloaded(model, (done, total) => {
        if (docAlive(doc) && statusEl) statusEl.textContent = `Downloading ${model.label}: file ${done} of ${total}`;
      });
    }
    await embeddingPipeline.setModel(id);   // persists the pref + reloads the worker
    if (docAlive(doc)) {
      if (statusEl) statusEl.textContent = '';
      await populateModelMenu(doc);          // refresh status chips
      await renderCoverage(doc);
      await renderManageModels(doc);         // show a just-downloaded model in the manage list
    }
    // maybePromptReindex may trigger a long reindex; guard doc touches inside it
    await maybePromptReindex(doc, id);
  } catch (e: any) {
    // Guard: statusEl may throw if the prefs window was closed during a long await
    try {
      if (docAlive(doc) && statusEl) statusEl.textContent = `Failed: ${e?.message || e}`;
    } catch { /* prefs window gone, nothing to update */ }
  } finally {
    modelSwitchInProgress = false;
    if (docAlive(doc)) {
      const download = doc.getElementById('zotseek-download-model');
      if (download) download.disabled = false;
    }
  }
}

/** Configuration fields are available before any authenticated request. */
function initServerSection(doc: any): void {
  const field = (id: string): any => doc.getElementById(`zotseek-${id}`);
  const value = (id: string): string => field(id)?.value?.trim() || '';
  const status = (kind: string, text: string) => { if (docAlive(doc)) field(`${kind}-status`).textContent = text; };
  const config = (kind: string) => ({ baseUrl: inferenceBaseUrl(value(`${kind}-url`)),
    serverModelName: value(`${kind}-model`), apiKey: value(`${kind}-apiKey`) || undefined,
    timeoutSeconds: inferenceTimeout(Number(value(`${kind}-timeout`)), kind === 'server' ? 300 : 30) });
  let generation = 0;
  let rerankGeneration = 0;
  let verifiedEmbedding: ReturnType<typeof config> & { dims: number } | null = null;
  let verifiedReranker: ReturnType<typeof config> | null = null;
  const invalidateEmbedding = () => { generation++; verifiedEmbedding = null; field('server-add').disabled = true; };
  const invalidateReranker = () => { rerankGeneration++; verifiedReranker = null; field('reranker-save').disabled = field('reranker-enabled').checked; };

  const populateSaved = () => {
    const menu = field('server-saved');
    menu.replaceChildren();
    const empty = doc.createElementNS('http://www.w3.org/1999/xhtml', 'option'); empty.value = ''; empty.textContent = 'New server model'; menu.appendChild(empty);
    for (const e of getServerModelEntries()) {
      const option = doc.createElementNS('http://www.w3.org/1999/xhtml', 'option'); option.value = e.id; option.textContent = `${e.serverModelName} (${e.baseUrl})`; menu.appendChild(option);
    }
  };
  populateSaved();
  field('server-saved').addEventListener('change', () => {
    invalidateEmbedding();
    const entry = getServerModelEntries().find(e => e.id === value('server-saved'));
    for (const [suffix, v] of Object.entries({ url: entry?.baseUrl || '', model: entry?.serverModelName || '',
      apiKey: entry?.apiKey || '', timeout: entry?.timeoutSeconds || 300,
      queryPrefix: entry?.queryPrefix || '', docPrefix: entry?.docPrefix || '' })) field(`server-${suffix}`).value = v;
  });
  for (const kind of ['server', 'reranker']) {
    for (const suffix of ['url', 'apiKey', 'model', 'timeout']) {
      field(`${kind}-${suffix}`).addEventListener('input', kind === 'server' ? invalidateEmbedding : invalidateReranker);
    }
    field(kind === 'server' ? 'server-test' : 'reranker-list').addEventListener('command', async () => {
      const gen = kind === 'server' ? generation : rerankGeneration;
      status(kind, 'Listing models... You can also enter the model name manually.');
      try {
        const models = await new InferenceHttpClient(config(kind)).listModels();
        if (!docAlive(doc) || gen !== (kind === 'server' ? generation : rerankGeneration)) return;
        const list = field(`${kind}-models`); list.replaceChildren();
        for (const name of models) { const option = doc.createElementNS('http://www.w3.org/1999/xhtml', 'option'); option.value = name; list.appendChild(option); }
        status(kind, `${models.length} model(s) listed. Enter or choose a model, then test it.`);
      } catch (e: any) { if (gen === (kind === 'server' ? generation : rerankGeneration)) status(kind, `${e.message} You can enter the model name manually.`); }
    });
  }
  field('server-model').addEventListener('change', () => {
    const inferred = inferServerPrefixes(value('server-model'));
    field('server-queryPrefix').value = inferred.queryPrefix; field('server-docPrefix').value = inferred.docPrefix;
  });
  field('server-probe').addEventListener('command', async () => {
    invalidateEmbedding(); const gen = generation;
    try {
      const cfg = config('server');
      if (!cfg.serverModelName) throw new Error('Enter an embedding model name');
      status('server', 'Testing embedding...');
      const dims = await new ServerEmbeddingClient(cfg).probe();
      if (!docAlive(doc) || gen !== generation) return;
      verifiedEmbedding = { ...cfg, dims }; field('server-add').disabled = false;
      status('server', `${dims} dimensions. Review prefixes, then save. Select the model above to use it.`);
    } catch (e: any) { if (gen === generation) status('server', e.message); }
  });
  field('server-add').addEventListener('command', async () => {
    if (!verifiedEmbedding) return;
    try {
      const cfg = verifiedEmbedding;
      const id = serverModelIdentity(cfg.serverModelName, cfg.baseUrl);
      const existing = getServerModelEntries().find(e => e.id === id);
      if (existing && (existing.dimensions !== cfg.dims || existing.queryPrefix !== field('server-queryPrefix').value
        || existing.docPrefix !== field('server-docPrefix').value)) {
        throw new Error('Dimensions or prefixes changed. Switch models, remove the old server model, then re-add and re-index it.');
      }
      addServerModel({ ...cfg, id, label: `${cfg.serverModelName} (server)`, dimensions: cfg.dims,
        queryPrefix: field('server-queryPrefix').value, docPrefix: field('server-docPrefix').value });
      // A changed token or timeout must also reach an already initialized pipeline.
      if (getActiveModelId() === id) embeddingPipeline.reset();
      populateSaved(); field('server-saved').value = id;
      await populateModelMenu(doc); await renderManageModels(doc);
      status('server', 'Saved. Select this model in the Embedding Model menu above to use it.');
    } catch (e: any) { status('server', e.message); }
  });
  const saved = getRerankerConfig();
  for (const [suffix, v] of Object.entries({ url: saved.baseUrl, apiKey: saved.apiKey || '', model: saved.serverModelName, timeout: saved.timeoutSeconds })) field(`reranker-${suffix}`).value = v;
  field('reranker-enabled').checked = saved.enabled;
  field('reranker-enabled').addEventListener('change', () => {
    field('reranker-save').disabled = field('reranker-enabled').checked && !verifiedReranker;
  });
  // Disabling must remain possible when the service is unavailable.
  if (!saved.enabled) field('reranker-save').disabled = false;
  field('reranker-test').addEventListener('command', async () => {
    invalidateReranker(); const gen = rerankGeneration;
    try {
      const cfg = config('reranker');
      if (!cfg.serverModelName) throw new Error('Enter a reranker model name');
      status('reranker', 'Testing reranker...');
      await new ServerRerankerClient(cfg).rerank('machine learning', ['Machine learning is a subset of AI.', 'Bread is baked in an oven.']);
      if (!docAlive(doc) || gen !== rerankGeneration) return;
      verifiedReranker = cfg; field('reranker-save').disabled = false;
      status('reranker', 'Test succeeded. Save settings to apply.');
    } catch (e: any) { if (gen === rerankGeneration) status('reranker', e.message); }
  });
  field('reranker-save').addEventListener('command', () => {
    try {
      const enabled = field('reranker-enabled').checked;
      if (enabled && !verifiedReranker) throw new Error('Test the reranker before enabling it');
      // When disabling, keep the last saved connection, even if edited fields are invalid.
      saveRerankerConfig({ ...(verifiedReranker || getRerankerConfig()), enabled });
      status('reranker', enabled ? 'Saved. Reranking enabled.' : 'Saved. Reranking disabled.');
    } catch (e: any) { status('reranker', e.message); }
  });
}

/** Groups open by default; all others start collapsed. */
const DEFAULT_OPEN_GROUPS = new Set(['zotseek-group-status', 'zotseek-group-models']);

let prefsSearchCleanup: (() => void) | null = null;

function applyDefaultGroupStates(doc: any): void {
  const groups = doc.querySelectorAll('details.zotseek-prefs-group');
  for (const g of groups) {
    if (DEFAULT_OPEN_GROUPS.has(g.id)) g.setAttribute('open', '');
    else g.removeAttribute('open');
  }
}

/**
 * Zotero's settings search reveals matching rows by data-search-strings,
 * but content inside a closed details element would stay hidden. While a
 * search term is active, open every group; restore defaults when cleared.
 * If the search field cannot be found (Zotero DOM change), do nothing:
 * groups remain manually collapsible.
 */
function initPrefsGroupSearchSync(doc: any): void {
  try {
    const winDoc = doc.ownerGlobal?.document || doc;
    const searchBox: any = winDoc.getElementById('prefs-search')
      || winDoc.querySelector('search-textbox, input[type="search"]');
    if (!searchBox) return;
    const onInput = () => {
      try {
        if (!docAlive(doc)) return;
        const term = String(searchBox.value || '').trim();
        if (term) {
          const groups = doc.querySelectorAll('details.zotseek-prefs-group');
          for (const g of groups) g.setAttribute('open', '');
        } else {
          applyDefaultGroupStates(doc);
        }
      } catch { /* pane going away; nothing to sync */ }
    };
    searchBox.addEventListener('input', onInput);
    searchBox.addEventListener('command', onInput);
    prefsSearchCleanup = () => {
      try {
        searchBox.removeEventListener('input', onInput);
        searchBox.removeEventListener('command', onInput);
      } catch { /* ignore */ }
      prefsSearchCleanup = null;
    };
    // The pane can be opened while a term is already active; sync now.
    onInput();
  } catch { /* non-fatal: groups still usable manually */ }
}

function teardownPrefsGroupSearchSync(): void {
  if (prefsSearchCleanup) prefsSearchCleanup();
}

class PreferencesManager {
  private window: Window | null = null;
  private logger: any;

  constructor() {
    const Z = getZotero();
    this.logger = {
      info: (msg: string) => Z?.debug(`[ZotSeek] [Preferences] ${msg}`),
      error: (msg: string) => Z?.debug(`[ZotSeek] [ERROR] [Preferences] ${msg}`),
      debug: (msg: string) => Z?.debug(`[ZotSeek] [DEBUG] [Preferences] ${msg}`)
    };
  }

  /**
   * Initialize the preference pane
   */
  async init(window: Window): Promise<void> {
    this.window = window;
    this.logger.info('Initializing preference pane');

    try {
      // Register FTL for localization (linkset in sub-pane XHTML isn't processed)
      (window as any).MozXULElement?.insertFTLIfNeeded('zotseek.ftl');

      // Initialize preferences
      this.initPreferences();

      // Populate model selector, coverage line, and manage-models list
      await populateModelMenu(this.window.document);
      await renderCoverage(this.window.document);
      await renderManageModels(this.window.document);

      // Local inference server section (issue #42)
      initServerSection(this.window.document);

      // Keep collapsible groups in sync with the Settings search field
      initPrefsGroupSearchSync(this.window.document);

      // Set up event listeners
      this.initEventListeners();

      // Auto-load stats
      await this.loadStatsAndCheckMismatch();

      // Auto-load database health stats (orphan count)
      await this.loadHealthStats();

      // Auto-load reclaimable space info for the Compact Database button
      await this.loadCompactionInfo();

      this.logger.info('Preference pane initialized successfully');
    } catch (error) {
      this.logger.error(`Failed to initialize preferences: ${error}`);
    }
  }

  /**
   * Initialize preference values in UI elements
   */
  private initPreferences(): void {
    if (!this.window) return;
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z) return;

    // Read current preference values
    const prefs = {
      indexingMode: Z.Prefs.get('zotseek.indexingMode', true) || 'abstract',
      maxTokens: Z.Prefs.get('zotseek.maxTokens', true) ?? 7500,
      maxChunksPerPaper: Z.Prefs.get('zotseek.maxChunksPerPaper', true) ?? 5,
      topK: Z.Prefs.get('zotseek.topK', true) ?? 20,
      minSimilarity: Z.Prefs.get('zotseek.minSimilarityPercent', true) ?? 30,
      excludeBooks: Z.Prefs.get('zotseek.excludeBooks', true) ?? true,
      excludeTag: Z.Prefs.get('zotseek.excludeTag', true) || 'zotseek-exclude',
      autoIndex: Z.Prefs.get('zotseek.autoIndex', true) ?? false,
      autoIndexDelay: Z.Prefs.get('zotseek.autoIndexDelay', true) ?? 10,
      mcpServer: Z.Prefs.get('zotseek.mcpServer.enabled', true) ?? false,
      indexScope: Z.Prefs.get('zotseek.indexScope', true) || 'user',
      autoCompact: Z.Prefs.get('zotseek.autoCompact', true) ?? true,
      indexNotes: Z.Prefs.get('zotseek.indexNotes', true) === true,
      noteIndexDelay: Z.Prefs.get('zotseek.noteIndexDelay', true) ?? 60,
    };

    this.logger.debug(`Loaded preferences: ${JSON.stringify(prefs)}`);

    // Set menulist values
    this.setMenulistValue('zotseek-pref-indexingMode', prefs.indexingMode);

    // Set input values
    this.setInputValue('zotseek-pref-maxTokens', prefs.maxTokens);
    this.setInputValue('zotseek-pref-maxChunksPerPaper', prefs.maxChunksPerPaper);
    this.setInputValue('zotseek-pref-topK', prefs.topK);
    this.setInputValue('zotseek-pref-minSimilarity', prefs.minSimilarity);

    // Set checkbox values
    this.setCheckboxValue('zotseek-pref-excludeBooks', prefs.excludeBooks);
    this.setCheckboxValue('zotseek-pref-autoIndex', prefs.autoIndex);
    this.setCheckboxValue('zotseek-pref-mcpServer', prefs.mcpServer);
    this.setCheckboxValue('zotseek-pref-autoCompact', prefs.autoCompact);
    this.setCheckboxValue('zotseek-pref-indexNotes', prefs.indexNotes);

    // Automatic compaction rides on Zotero.DB.onIdle, which only exists on
    // Zotero 10+. Disable the control rather than hide it, so the requirement
    // in the description text has something to explain.
    const autoCompactCheckbox = this.window?.document.getElementById('zotseek-pref-autoCompact') as any;
    if (autoCompactCheckbox && typeof Z?.DB?.onIdle !== 'function') {
      autoCompactCheckbox.disabled = true;
    }

    this.setInputValue('zotseek-pref-autoIndexDelay', prefs.autoIndexDelay);
    this.setInputValue('zotseek-pref-noteIndexDelay', prefs.noteIndexDelay);

    // Show/hide delay row based on auto-index state
    this.updateAutoIndexDelayVisibility(prefs.autoIndex);

    // Show/hide MCP server info/warning based on pref and Zotero.Server state
    this.updateMcpServerVisibility(prefs.mcpServer);

    // Set text input values
    this.setInputValue('zotseek-pref-excludeTag', prefs.excludeTag);

    // Set index scope menulist
    this.setMenulistValue('zotseek-pref-indexScope', prefs.indexScope);

    // Update mode cards to match current selection
    this.updateModeCards();
  }

  /**
   * Update the visual state of mode selection cards
   * Uses CSS classes for dark mode support
   */
  updateModeCards(): void {
    if (!this.window) return;
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z) return;

    const currentMode = Z.Prefs.get('zotseek.indexingMode', true) || 'abstract';

    // Abstract card elements
    const abstractCard = doc.getElementById('zotseek-mode-abstract-card') as HTMLElement;
    const abstractRadio = doc.getElementById('zotseek-mode-abstract-radio') as HTMLElement;

    // Full card elements
    const fullCard = doc.getElementById('zotseek-mode-full-card') as HTMLElement;
    const fullRadio = doc.getElementById('zotseek-mode-full-radio') as HTMLElement;

    // Helper to update radio dot (uses CSS variable for theme support)
    const updateRadio = (radio: HTMLElement | null, selected: boolean) => {
      if (!radio) return;
      // Use CSS variable for border color
      radio.style.borderColor = selected ? 'var(--zotseek-blue)' : 'var(--zotseek-text-tertiary)';
      // Clear existing children
      while (radio.firstChild) {
        radio.removeChild(radio.firstChild);
      }
      // Add dot if selected (uses CSS variable for theme support)
      if (selected) {
        const dot = doc.createElement('span');
        dot.style.cssText = 'width: 8px; height: 8px; background: var(--zotseek-blue); border-radius: 50%;';
        radio.appendChild(dot);
      }
    };

    // Helper to swap CSS classes for card selection state
    const setCardSelected = (card: HTMLElement | null, selected: boolean) => {
      if (!card) return;
      card.classList.remove('zotseek-mode-card-selected', 'zotseek-mode-card-unselected');
      card.classList.add(selected ? 'zotseek-mode-card-selected' : 'zotseek-mode-card-unselected');
    };

    if (currentMode === 'abstract') {
      // Abstract selected
      setCardSelected(abstractCard, true);
      updateRadio(abstractRadio, true);

      // Full unselected
      setCardSelected(fullCard, false);
      updateRadio(fullRadio, false);
    } else {
      // Full selected
      setCardSelected(fullCard, true);
      updateRadio(fullRadio, true);

      // Abstract unselected
      setCardSelected(abstractCard, false);
      updateRadio(abstractRadio, false);
    }
  }

  /**
   * Set up event listeners for UI elements
   */
  private initEventListeners(): void {
    if (!this.window) return;
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z) return;

    // Indexing mode change
    const indexingModeMenu = doc.getElementById('zotseek-pref-indexingMode') as any;
    if (indexingModeMenu) {
      indexingModeMenu.addEventListener('command', () => {
        const value = indexingModeMenu.selectedItem?.value;
        if (value) {
          Z.Prefs.set('zotseek.indexingMode', value, true);
          this.logger.info(`Indexing mode changed to: ${value}`);
          // Check for mismatch after changing
          this.loadStatsAndCheckMismatch();
        }
      });

      // The two cards are a second way to pick the mode
      for (const [cardId, mode] of [['zotseek-mode-abstract-card', 'abstract'], ['zotseek-mode-full-card', 'full']]) {
        doc.getElementById(cardId)?.addEventListener('click', () => {
          indexingModeMenu.value = mode;
          indexingModeMenu.dispatchEvent(new (doc.defaultView as any).Event('command'));
          this.updateModeCards();
        });
      }
    }

    // Embedding model change: download-on-select, confirm, model-scoped re-index
    const modelMenu = doc.getElementById('zotseek-pref-embeddingModel') as any;
    if (modelMenu) {
      modelMenu.addEventListener('command', async () => {
        const id = modelMenu.selectedItem?.getAttribute('value');
        await activateEmbeddingModel(doc, id);
      });
    }

    doc.getElementById('zotseek-download-model')?.addEventListener('command', () => {
      void activateEmbeddingModel(doc, getActiveModelId());
    });

    // Number inputs
    const numberInputs = [
      { id: 'zotseek-pref-maxTokens', pref: 'zotseek.maxTokens' },
      { id: 'zotseek-pref-maxChunksPerPaper', pref: 'zotseek.maxChunksPerPaper' },
      { id: 'zotseek-pref-topK', pref: 'zotseek.topK' },
      { id: 'zotseek-pref-minSimilarity', pref: 'zotseek.minSimilarityPercent' }
    ];

    for (const { id, pref } of numberInputs) {
      const input = doc.getElementById(id) as HTMLInputElement;
      if (input) {
        input.addEventListener('change', () => {
          const value = parseInt(input.value, 10);
          if (!isNaN(value)) {
            Z.Prefs.set(pref, value, true);
            this.logger.debug(`${pref} changed to: ${value}`);
          }
        });
      }
    }

    // Checkbox inputs
    const excludeBooksCheckbox = doc.getElementById('zotseek-pref-excludeBooks') as any;
    if (excludeBooksCheckbox) {
      excludeBooksCheckbox.addEventListener('command', () => {
        const checked = excludeBooksCheckbox.checked;
        Z.Prefs.set('zotseek.excludeBooks', checked, true);
        this.logger.info(`Exclude books changed to: ${checked}`);
      });
    }

    const indexNotesCheckbox = doc.getElementById('zotseek-pref-indexNotes') as any;
    if (indexNotesCheckbox) {
      indexNotesCheckbox.addEventListener('command', () => {
        const checked = indexNotesCheckbox.checked;
        Z.Prefs.set('zotseek.indexNotes', checked === true, true);
        this.logger.info(`Index child notes changed to: ${checked}`);
      });
    }

    const autoCompactCheckbox = doc.getElementById('zotseek-pref-autoCompact') as any;
    if (autoCompactCheckbox) {
      autoCompactCheckbox.addEventListener('command', () => {
        const checked = autoCompactCheckbox.checked;
        Z.Prefs.set('zotseek.autoCompact', checked, true);
        this.logger.info(`Automatic compaction changed to: ${checked}`);
      });
    }

    const autoIndexCheckbox = doc.getElementById('zotseek-pref-autoIndex') as any;
    if (autoIndexCheckbox) {
      autoIndexCheckbox.addEventListener('command', () => {
        const checked = autoIndexCheckbox.checked;
        Z.Prefs.set('zotseek.autoIndex', checked, true);
        this.logger.info(`Auto-index changed to: ${checked}`);
        // Reload auto-index manager to apply new setting
        autoIndexManager.reload();
        this.updateAutoIndexDelayVisibility(checked);
      });
    }

    const mcpServerCheckbox = doc.getElementById('zotseek-pref-mcpServer') as any;
    if (mcpServerCheckbox) {
      mcpServerCheckbox.addEventListener('command', () => {
        const checked = mcpServerCheckbox.checked;
        Z.Prefs.set('zotseek.mcpServer.enabled', checked, true);
        this.logger.info(`MCP server enabled changed to: ${checked}`);
        this.updateMcpServerVisibility(checked);
      });
    }

    // Index scope change
    const indexScopeMenu = doc.getElementById('zotseek-pref-indexScope') as any;
    if (indexScopeMenu) {
      indexScopeMenu.addEventListener('command', () => {
        const value = indexScopeMenu.selectedItem?.value;
        if (value) {
          Z.Prefs.set('zotseek.indexScope', value, true);
          this.logger.info(`Index scope changed to: ${value}`);
        }
      });
    }

    // Auto-index delay input
    const autoIndexDelayInput = doc.getElementById('zotseek-pref-autoIndexDelay') as HTMLInputElement;
    if (autoIndexDelayInput) {
      autoIndexDelayInput.addEventListener('change', () => {
        let value = parseInt(autoIndexDelayInput.value, 10);
        if (isNaN(value) || value < 1) value = 1;
        if (value > 300) value = 300;
        autoIndexDelayInput.value = String(value);
        Z.Prefs.set('zotseek.autoIndexDelay', value, true);
        this.logger.info(`Auto-index delay changed to: ${value}s`);
      });
    }

    // Note-edit re-index delay input
    const noteIndexDelayInput = doc.getElementById('zotseek-pref-noteIndexDelay') as HTMLInputElement;
    if (noteIndexDelayInput) {
      noteIndexDelayInput.addEventListener('change', () => {
        let value = parseInt(noteIndexDelayInput.value, 10);
        if (isNaN(value) || value < 1) value = 1;
        if (value > 300) value = 300;
        noteIndexDelayInput.value = String(value);
        Z.Prefs.set('zotseek.noteIndexDelay', value, true);
        this.logger.info(`Note index delay changed to: ${value}s`);
      });
    }

    // Exclude tag input
    const excludeTagInput = doc.getElementById('zotseek-pref-excludeTag') as HTMLInputElement;
    if (excludeTagInput) {
      excludeTagInput.addEventListener('change', () => {
        const value = excludeTagInput.value.trim();
        Z.Prefs.set('zotseek.excludeTag', value, true);
        this.logger.info(`Exclude tag changed to: "${value}"`);
      });
    }

    // Button event listeners
    const refreshBtn = doc.getElementById('zotseek-refresh-stats');
    if (refreshBtn) {
      refreshBtn.addEventListener('command', () => this.loadStatsAndCheckMismatch());
    }

    const clearBtn = doc.getElementById('zotseek-clear-index');
    if (clearBtn) {
      clearBtn.addEventListener('command', () => this.clearIndex());
    }

    const rebuildBtn = doc.getElementById('zotseek-rebuild-index');
    if (rebuildBtn) {
      rebuildBtn.addEventListener('command', () => this.rebuildIndex());
    }

    const updateBtn = doc.getElementById('zotseek-update-index');
    if (updateBtn) {
      updateBtn.addEventListener('command', () => this.updateIndex());
    }

    const compactBtn = doc.getElementById('zotseek-compact-db');
    if (compactBtn) {
      compactBtn.addEventListener('command', () => this.compactDatabase());
    }

    const purgeOrphansBtn = doc.getElementById('zotseek-purge-orphans-btn');
    if (purgeOrphansBtn) {
      purgeOrphansBtn.addEventListener('command', () => this.purgeOrphans());
    }
  }

  /**
   * Load database health stats (orphan count) and update the label.
   */
  async loadHealthStats(): Promise<void> {
    if (!this.window) return;
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z) return;

    try {
      const raw = await Z.DB.valueQueryAsync(
        'SELECT COUNT(*) FROM zotseek.orphan_items'
      );
      const count = Number(raw) || 0;
      const label = doc.getElementById('zotseek-orphan-count');
      if (label) {
        label.setAttribute('data-l10n-args', JSON.stringify({ count }));
        // Fallback text for environments where Fluent doesn't translate immediately.
        label.textContent = `Unresolved embeddings: ${count}`;
      }
      this.logger.debug(`Health stats loaded: ${count} orphans`);
    } catch (e: any) {
      this.logger.error(`loadHealthStats failed: ${e?.message || e}`);
    }
  }

  /**
   * Purge all orphan embeddings after user confirmation.
   */
  private async purgeOrphans(): Promise<void> {
    if (!this.window) return;
    const Z = getZotero();
    if (!Z) return;

    try {
      const before = Number(await Z.DB.valueQueryAsync(
        'SELECT COUNT(*) FROM zotseek.orphan_items'
      )) || 0;

      const confirmed = Services.prompt.confirm(
        this.window,
        'ZotSeek',
        'This will permanently delete embeddings for items not found in your current Zotero library. Continue?'
      );
      if (!confirmed) return;

      await Z.DB.executeTransaction(async () => {
        await Z.DB.queryAsync(
          `DELETE FROM zotseek.chunks WHERE item_pk IN (
             SELECT item_pk FROM zotseek.items WHERE library_key = 'orphan'
           )`
        );
        await Z.DB.queryAsync(
          `DELETE FROM zotseek.items WHERE library_key = 'orphan'`
        );
        await Z.DB.queryAsync(`DELETE FROM zotseek.orphan_items`);
      });

      this.logger.info(`Purged ${before} orphan entries`);

      // Refresh stats: orphan count and overall index stats (chunks/storage).
      await this.loadHealthStats();
      await this.loadStatsAndCheckMismatch();

      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline('Orphans Purged');
      pw.addDescription(`Removed ${before} unresolved entries.`);
      pw.show();
      pw.startCloseTimer(4000);
    } catch (e: any) {
      this.logger.error(`purgeOrphans failed: ${e?.message || e}`);
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline('Purge Failed');
      pw.addDescription(e?.message || String(e));
      pw.show();
      pw.startCloseTimer(4000);
    }
  }

  /**
   * Load statistics and check for indexing mode mismatch
   */
  async loadStatsAndCheckMismatch(): Promise<void> {
    if (!this.window) return;
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z?.ZotSeek) return;

    const setText = (id: string, value: string) => {
      const el = doc.getElementById(id);
      if (el) el.textContent = value;
    };

    setText('zotseek-stat-papers', '...');

    try {
      const stats = await Z.ZotSeek.getStats();
      
      // Update all statistics
      setText('zotseek-stat-papers', stats.indexedPapers.toLocaleString());
      setText('zotseek-stat-chunks', stats.totalChunks.toLocaleString());
      setText('zotseek-stat-storage', stats.storageSize);
      setText('zotseek-stat-dbpath', stats.databasePath || '-');
      setText('zotseek-stat-model-line', getString('pref-modelLine', { model: stats.modelId }));
      setText('zotseek-stat-avg-line', getString('pref-avgLine', { avg: stats.avgChunksPerPaper }));
      setText('zotseek-stat-lastindexed-line', getString('pref-lastIndexedLine', { date: stats.lastIndexed }));

      // Handle index duration display
      const durationLabel = doc.getElementById('zotseek-stat-duration-label');
      const durationValue = doc.getElementById('zotseek-stat-duration');
      if (stats.lastIndexDuration) {
        setText('zotseek-stat-duration', stats.lastIndexDuration);
        if (durationLabel) durationLabel.style.display = 'block';
        if (durationValue) durationValue.style.display = 'block';
      } else {
        if (durationLabel) durationLabel.style.display = 'none';
        if (durationValue) durationValue.style.display = 'none';
      }

      // Handle indexed mode display and mismatch warning
      const indexedModeLabel = doc.getElementById('zotseek-stat-indexedmode-label');
      const indexedModeValue = doc.getElementById('zotseek-stat-indexedmode');
      const warningBox = doc.getElementById('zotseek-indexmode-warning');

      if (stats.indexedWithMode) {
        setText('zotseek-stat-indexedmode', stats.indexedWithMode);
        if (indexedModeLabel) indexedModeLabel.style.display = 'block';
        if (indexedModeValue) indexedModeValue.style.display = 'block';

        // Check for mismatch
        const currentMode = Z.Prefs.get('zotseek.indexingMode', true) || 'abstract';
        const currentModeLabel = {
          'abstract': getString('pref-abstractOnly'),
          'full': getString('pref-fullPaper')
        }[currentMode] || currentMode;

        if (warningBox) {
          if (stats.indexedWithMode !== currentModeLabel && stats.indexedPapers > 0) {
            // Show warning - there's a mismatch
            warningBox.style.display = 'block';
            const indexedModeEl = doc.getElementById('zotseek-warning-indexed-mode');
            const currentModeEl = doc.getElementById('zotseek-warning-current-mode');
            if (indexedModeEl) indexedModeEl.textContent = stats.indexedWithMode;
            if (currentModeEl) currentModeEl.textContent = currentModeLabel;
          } else {
            // Hide warning - modes match or no papers indexed
            warningBox.style.display = 'none';
          }
        }
      } else {
        // No indexed mode stored (old index)
        if (indexedModeLabel) indexedModeLabel.style.display = 'none';
        if (indexedModeValue) indexedModeValue.style.display = 'none';
        if (warningBox) warningBox.style.display = 'none';
      }

      this.logger.debug('Stats loaded successfully');
    } catch (error) {
      setText('zotseek-stat-papers', 'Error');
      this.logger.error(`Failed to load stats: ${error}`);
    }
  }

  /**
   * Clear the index
   */
  private async clearIndex(): Promise<void> {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      await Z.ZotSeek.clearIndex();
      // Refresh stats after clearing
      await this.loadStatsAndCheckMismatch();
    }
  }

  /**
   * Rebuild the index
   */
  private async rebuildIndex(): Promise<void> {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      await Z.ZotSeek.rebuildIndex();
      // Stats will be refreshed after rebuild completes
    }
  }

  /**
   * Update the index
   */
  private updateIndex(): void {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      Z.ZotSeek.indexLibrary();
      // Stats will be refreshed after indexing completes
    }
  }

  /**
   * Compact the database to reclaim space
   */
  async compactDatabase(): Promise<void> {
    if (!this.window) return;
    const Z = (this.window as any).Zotero;
    if (!Z?.ZotSeek?.compactDatabase) return;

    try {
      const result = await Z.ZotSeek.compactDatabase();
      // Show success as a brief progress window
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-compacted'));
      pw.addDescription(result);
      pw.show();
      pw.startCloseTimer(4000);
      // Refresh stats to show new size and clear the "reclaim X MB" hint
      await this.loadStatsAndCheckMismatch();
      await this.loadCompactionInfo();
    } catch (e: any) {
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-compactionFailed'));
      pw.addDescription(e?.message || String(e));
      pw.show();
      pw.startCloseTimer(4000);
    }
  }

  /**
   * Update the Compact Database button label with the current reclaimable
   * space, so users can see when compaction is worthwhile without clicking.
   * SQLite leaves freed pages inside the file after DROP/DELETE — those
   * pages accumulate after migrations and orphan purges, then go away on
   * VACUUM.
   */
  async loadCompactionInfo(): Promise<void> {
    if (!this.window) return;
    const Z = (this.window as any).Zotero;
    const btn = this.window.document.getElementById('zotseek-compact-db') as any;
    if (!btn) return;
    const baseLabel = 'Compact Database';

    if (!Z?.ZotSeek?.getReclaimableBytes) {
      btn.setAttribute('label', baseLabel);
      return;
    }

    try {
      const bytes = Number(await Z.ZotSeek.getReclaimableBytes()) || 0;
      // Below ~10 MB: keep the plain label; the cost of running VACUUM isn't
      // worth a single-digit-MB win, and the noisy "reclaim 2 MB" hint just
      // trains people to ignore it.
      if (bytes < 10 * 1024 * 1024) {
        btn.setAttribute('label', baseLabel);
        btn.removeAttribute('data-l10n-id');
        return;
      }
      const mb = bytes / (1024 * 1024);
      const display = mb >= 1024
        ? `${(mb / 1024).toFixed(1)} GB`
        : `${mb.toFixed(0)} MB`;
      btn.setAttribute('label', `${baseLabel} (reclaim ${display})`);
      // Override Fluent so our dynamic label isn't replaced at next pass.
      btn.removeAttribute('data-l10n-id');
      this.logger.debug(`Reclaimable space: ${display}`);
    } catch (e: any) {
      this.logger.warn(`loadCompactionInfo failed: ${e?.message || e}`);
      btn.setAttribute('label', baseLabel);
    }
  }

  /**
   * Helper to set menulist value
   */
  private setMenulistValue(menulistId: string, value: any): void {
    if (!this.window) return;
    const menulist = this.window.document.getElementById(menulistId) as any;
    if (!menulist) return;

    const strValue = String(value);
    const menupopup = menulist.querySelector('menupopup');
    if (menupopup) {
      const items = menupopup.querySelectorAll('menuitem');
      for (let i = 0; i < items.length; i++) {
        if (items[i].getAttribute('value') === strValue) {
          menulist.selectedIndex = i;
          break;
        }
      }
    }
  }

  /**
   * Helper to set input value
   */
  private setInputValue(inputId: string, value: any): void {
    if (!this.window) return;
    const input = this.window.document.getElementById(inputId) as HTMLInputElement;
    if (input && value !== undefined) {
      input.value = String(value);
    }
  }

  /**
   * Helper to set checkbox value
   */
  private setCheckboxValue(checkboxId: string, checked: boolean): void {
    if (!this.window) return;
    const checkbox = this.window.document.getElementById(checkboxId) as any;
    if (checkbox) {
      checkbox.checked = checked;
    }
  }

  /**
   * Dim the delay rows when auto-indexing is off.
   *
   * Both rows depend on the same checkbox: the note-edit path is reached from
   * the auto-index notifier, so with auto-indexing off the note delay does
   * nothing either, and a control that looks live while doing nothing misleads.
   */
  private updateAutoIndexDelayVisibility(enabled: boolean): void {
    if (!this.window) return;
    const doc = this.window.document;
    const rows: Array<[string, string]> = [
      ['zotseek-autoindex-delay-row', 'zotseek-pref-autoIndexDelay'],
      ['zotseek-noteindex-delay-row', 'zotseek-pref-noteIndexDelay'],
    ];
    for (const [rowId, inputId] of rows) {
      const delayRow = doc.getElementById(rowId);
      if (!delayRow) continue;
      (delayRow as HTMLElement).style.opacity = enabled ? '1' : '0.4';
      const input = doc.getElementById(inputId) as HTMLInputElement;
      if (input) input.disabled = !enabled;
    }
  }

  /**
   * Show/hide the MCP server info box and warning based on enabled state
   * and whether Zotero's local HTTP server is active.
   */
  private updateMcpServerVisibility(enabled: boolean): void {
    if (!this.window) return;
    const doc = this.window.document;
    const infoDiv = doc.getElementById('zotseek-mcpserver-info') as HTMLElement | null;
    const warningEl = doc.getElementById('zotseek-mcpserver-warning') as HTMLElement | null;
    const cmdEl = doc.getElementById('zotseek-mcpserver-command') as HTMLElement | null;

    if (!enabled) {
      if (infoDiv) infoDiv.style.display = 'none';
      if (warningEl) warningEl.style.display = 'none';
      return;
    }

    // Check if Zotero's local HTTP server is running
    const Z = getZotero();
    const port = (Z as any)?.Server?.port;

    if (port) {
      if (infoDiv) infoDiv.style.display = 'block';
      if (warningEl) warningEl.style.display = 'none';
      // Update command with actual port if it differs from the default
      if (cmdEl && port !== 23119) {
        cmdEl.textContent = `claude mcp add --transport http --scope user zotseek http://localhost:${port}/zotseek/mcp`;
      } else if (cmdEl) {
        cmdEl.textContent = 'claude mcp add --transport http --scope user zotseek http://localhost:23119/zotseek/mcp';
      }
    } else {
      if (infoDiv) infoDiv.style.display = 'none';
      if (warningEl) warningEl.style.display = 'block';
    }
  }

  /**
   * Clean up when preference pane is closed
   */
  destroy(): void {
    teardownPrefsGroupSearchSync();
    this.window = null;
    this.logger.info('Preference pane destroyed');
  }
}

// Create singleton instance
export const preferencesManager = new PreferencesManager();
