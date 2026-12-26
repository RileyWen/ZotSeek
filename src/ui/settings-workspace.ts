import { services, saveService, rerankProfiles, activeReranker, selectReranker, saveRerankProfile, modelLabel, renameModel, visibleEmbeddings, removeProfile, restoreLocalModels } from '../core/model-profiles';
import { getActiveModelId, getModel, setActiveModelId, addServerModel, serverModelIdentity, inferServerPrefixes } from '../core/model-registry';
import { ServerEmbeddingClient } from '../core/server-embedding-client';
import { ServerRerankerClient } from '../core/reranker';
import { InferenceHttpClient, inferenceBaseUrl } from '../core/inference-http';
import { embeddingPipeline } from '../core/embedding-pipeline';
import { isModelOnDisk, ensureModelDownloaded, removeModelFiles } from '../core/model-download';
import { qdrantConfig } from '../core/qdrant-process';
import { stableUUID } from '../core/qdrant-client';
import { inspectLegacy, importLegacy } from '../core/qdrant-import';
import { deleteQdrantModel } from '../core/qdrant-store';
declare const Zotero: any;
declare const Services: any;
declare const Components: any;
declare const PathUtils: any;
const HTML = 'http://www.w3.org/1999/xhtml';
export function selectSettingsTab(doc: any, name: string) { doc.getElementById(`qs-tab-${name}`)?.click(); }
export function initSettingsWorkspace(doc: any): void {
    const zh = String(Zotero.locale || '').startsWith('zh');
    const t = (en: string, cn: string) => zh ? cn : en;
    const el = (tag: string, text = '', parent?: any) => { const e = doc.createElementNS(HTML, tag); e.textContent = text; if (parent)
        parent.appendChild(e); return e; };
    const root = doc.getElementById('zotseek-preferences');
    const nav = el('nav');
    nav.className = 'qs-tabs';
    root.prepend(nav);
    const modelPage = el('section', '', root), dbPage = el('section', '', root);
    modelPage.className = dbPage.className = 'qs-page';
    const allGroups = Array.from(root.querySelectorAll('details.zotseek-prefs-group')) as any[];
    const oldModels = doc.getElementById('zotseek-group-models');
    const panels: Record<string, any[]> = { overview: allGroups.filter(g => g.id === 'zotseek-group-status'), models: [modelPage], database: [dbPage], indexing: allGroups.filter(g => g.id === 'zotseek-group-indexing'), advanced: allGroups.filter(g => !['zotseek-group-status', 'zotseek-group-models', 'zotseek-group-indexing'].includes(g.id)) };
    for (const [name, label] of Object.entries({ overview: t('Overview', '概览'), models: t('Models', '模型'), database: t('Vector database', '向量库'), indexing: t('Indexing', '索引'), advanced: t('Advanced', '高级') })) {
        const b = el('button', label, nav);
        b.id = `qs-tab-${name}`;
        b.type = 'button';
        b.addEventListener('click', () => { for (const [key, groups] of Object.entries(panels))
            for (const p of groups) {
                p.hidden = key !== name;
                if (p.tagName?.toLowerCase() === 'details')
                    p.open = true;
            } oldModels.hidden = true; for (const n of nav.children)
            n.setAttribute('aria-selected', String(n === b)); });
    }
    const summary = el('div', '', panels.overview[0] || root);
    summary.className = 'qs-summary';
    const notice = el('p', '', modelPage);
    notice.className = 'qs-status';
    const action = (parent: any, label: string, fn: () => any) => { const b = el('button', label, parent); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; try {
        await fn();
    }
    catch (e: any) {
        notice.textContent = e.message;
        status.textContent = e.message;
    }
    finally {
        b.disabled = false;
    } }); return b; };
    const card = (parent: any, title: string) => { const c = el('section', '', parent); c.className = 'qs-card'; el('h3', title, c); return c; };
    const field = (parent: any, label: string, type = 'text', value = '') => { const row = el('label', '', parent); row.className = 'qs-field'; el('span', label, row); const input = el('input', '', row); input.type = type; input.value = value; return input; };
    const select = (parent: any, label: string) => { const row = el('label', '', parent); row.className = 'qs-field'; el('span', label, row); return el('select', '', row); };
    const option = (sel: any, value: string, label: string) => { const o = el('option', label, sel); o.value = value; };
    const defaults = card(modelPage, t('Default models', '默认模型'));
    const embedding = select(defaults, t('Embedding', '向量模型'));
    const reranking = select(defaults, t('Reranker', '重排模型'));
    const table = card(modelPage, t('Model library', '模型库'));
    const serviceCard = card(modelPage, t('Service connections', '服务连接'));
    const svc = select(serviceCard, t('Connection', '连接'));
    const serviceEditor = el('details', '', serviceCard);
    el('summary', t('Edit / add connection', '编辑 / 添加连接'), serviceEditor);
    const svcName = field(serviceEditor, t('Display name', '显示名称'));
    const svcUrl = field(serviceEditor, t('API base URL', 'API 地址'));
    const svcKey = field(serviceEditor, t('Bearer API key', 'Bearer 密钥'), 'password');
    svcKey.autocomplete = 'off';
    function loadService() { const s = services().find(e => e.id === svc.value); svcName.value = s?.label || ''; svcUrl.value = s?.baseUrl || ''; svcKey.value = s?.apiKey || ''; }
    svc.addEventListener('change', () => { loadService(); serviceEditor.open = true; });
    action(serviceEditor, t('Save connection', '保存连接'), async () => { if (Zotero.ZotSeek?.indexing)
        throw new Error('Wait for indexing to finish'); saveService({ id: svc.value || stableUUID(`${Date.now()}-${Math.random()}`), label: svcName.value.trim() || svcUrl.value.trim(), baseUrl: inferenceBaseUrl(svcUrl.value), apiKey: svcKey.value.trim() || undefined }); await refresh(); notice.textContent = t('Connection saved. Add a model below.', '连接已保存，请在下方添加模型。'); });
    const add = card(modelPage, t('Add or edit a model', '添加或编辑模型'));
    add.hidden = true;
    const connection = select(add, t('Connection', '连接'));
    const role = select(add, t('Purpose', '用途'));
    option(role, 'embedding', t('Embedding', '向量模型'));
    option(role, 'reranker', t('Reranker', '重排模型'));
    const discovered = select(add, t('Available models', '获取的模型'));
    option(discovered, '', t('Fetch models or enter an ID below', '获取模型列表，或在下面手动填写 ID'));
    const modelID = field(add, t('API model ID', '真实 model ID'));
    const displayName = field(add, t('Display name', '显示名称'));
    const timeout = field(add, t('Timeout (seconds)', '超时（秒）'), 'number', '300');
    timeout.min = '5';
    timeout.max = '300';
    const size = field(add, t('Texts per request', '每请求片段数'), 'number', '32');
    size.min = '1';
    size.max = '128';
    const concurrent = field(add, t('Concurrent requests', '并发请求数'), 'number', '2');
    concurrent.min = '1';
    concurrent.max = '8';
    const prefixes = el('details', '', add);
    el('summary', t('Advanced embedding options', '向量模型高级选项'), prefixes);
    const queryModelID = field(prefixes, t('Query model ID (optional, asymmetric)', '查询专用模型 ID（可选，如 voyage-4-lite）'));
    const sendInputType = field(prefixes, t('Send input_type (Voyage / LiteLLM)', '发送 input_type（Voyage / LiteLLM）'), 'checkbox');
    const qp = field(prefixes, t('Query prefix', '查询前缀'));
    const dp = field(prefixes, t('Document prefix', '文档前缀'));
    const makeDefault = field(add, t('Set as default', '设为默认'), 'checkbox');
    let editing: string | undefined, verified: any = null, generation = 0;
    const invalidate = () => { generation++; verified = null; saveModel.disabled = true; };
    const config = () => { const s = services().find(e => e.id === connection.value); if (!s)
        throw new Error(t('Choose a connection', '请先选择服务连接')); return { baseUrl: s.baseUrl, apiKey: s.apiKey, serverModelName: modelID.value.trim(), timeoutSeconds: Number(timeout.value) }; };
    action(add, t('Fetch models', '获取模型列表'), async () => { const gen = ++generation; const list = await new InferenceHttpClient(config()).listModels(); if (gen !== generation)
        return; discovered.replaceChildren(); option(discovered, '', t('Choose a model', '请选择模型')); for (const id of list)
        option(discovered, id, id); notice.textContent = t(`${list.length} models available. Choose one from Available models.`, `已获取 ${list.length} 个模型，请在“获取的模型”中选择。`); });
    discovered.addEventListener('change', () => { modelID.value = discovered.value; displayName.value = discovered.value; const p = inferServerPrefixes(modelID.value); qp.value = p.queryPrefix; dp.value = p.docPrefix; invalidate(); });
    for (const input of [connection, role, modelID, queryModelID, sendInputType, timeout, size, concurrent, qp, dp])
        input.addEventListener('input', invalidate);
    role.addEventListener('change', () => { timeout.value = role.value === 'embedding' ? '300' : '30'; prefixes.hidden = size.parentNode.hidden = concurrent.parentNode.hidden = role.value !== 'embedding'; invalidate(); });
    action(add, t('Test model', '测试模型'), async () => { const gen = ++generation; const cfg = config(); if (!cfg.serverModelName)
        throw new Error('Enter a model ID'); const dims = role.value === 'embedding' ? await new ServerEmbeddingClient(cfg).probe() : (await new ServerRerankerClient(cfg).rerank('machine learning', ['Machine learning is a subset of AI.', 'Bread is baked in an oven.']), 0); if (gen !== generation)
        return; verified = { ...cfg, dims }; saveModel.disabled = false; notice.textContent = dims ? `${dims} dimensions / 维` : t('Reranker test passed', '重排模型测试成功'); });
    action(add, t('New model', '新建模型'), () => { editing = undefined; modelID.value = ''; displayName.value = ''; invalidate(); });
    const saveModel = action(add, t('Save model', '保存模型'), async () => {
        if (!verified)
            throw new Error('Test the model first');
        if (Zotero.ZotSeek?.indexing)
            throw new Error('Wait for indexing to finish before editing models');
        let id: string;
        if (role.value === 'embedding') {
            id = editing || serverModelIdentity(verified.serverModelName, verified.baseUrl);
            const old = getModel(id);
            if (old && (old.dimensions !== verified.dims || old.serverModelName !== verified.serverModelName || old.baseUrl !== verified.baseUrl || old.queryPrefix !== qp.value || old.docPrefix !== dp.value))
                throw new Error('Create a new model identity when changing its URL, ID, dimensions or prefixes');
            addServerModel({ ...verified, id, label: displayName.value.trim() || modelID.value, dimensions: verified.dims, serviceId: connection.value, queryServerModelName: queryModelID.value.trim() || undefined, sendInputType: sendInputType.checked || undefined, queryPrefix: qp.value, docPrefix: dp.value, batchSize: Math.max(1, Math.min(128, Number(size.value) || 32)), concurrency: Math.max(1, Math.min(8, Number(concurrent.value) || 2)) });
            if (makeDefault.checked)
                setActiveModelId(id);
            embeddingPipeline.reset();
        }
        else {
            id = editing || stableUUID(JSON.stringify([connection.value, modelID.value]));
            saveRerankProfile({ ...verified, id, label: displayName.value.trim() || modelID.value, serviceId: connection.value });
            if (makeDefault.checked)
                selectReranker(id);
        }
        renameModel(id, displayName.value.trim() || modelID.value);
        editing = undefined;
        add.hidden = true;
        invalidate();
        await refresh();
        notice.textContent = t('Model saved. Defaults above show which model will actually be used.', '模型已保存，上方“默认模型”显示实际使用的模型。');
    });
    saveModel.disabled = true;
    action(add, t('Cancel', '取消'), () => { add.hidden = true; editing = undefined; invalidate(); });
    const db = card(dbPage, t('Qdrant vector database', 'Qdrant 向量库'));
    const cfg = qdrantConfig();
    const dbMode = select(db, t('Connection mode', '连接模式'));
    option(dbMode, 'managed', t('Managed local binary (127.0.0.1)', '本机托管二进制 (127.0.0.1)'));
    option(dbMode, 'remote', t('Remote / shared Qdrant server', '远程 / 共享 Qdrant 服务'));
    dbMode.value = cfg.mode || 'managed';
    const remoteUrl = field(db, t('Remote Qdrant URL', '远程 Qdrant 地址'), 'text', cfg.remoteUrl || '');
    const remoteApiKey = field(db, t('Qdrant API key (optional)', 'Qdrant API 密钥（可选）'), 'password', cfg.apiKey || '');
    remoteApiKey.autocomplete = 'off';
    const sharedColl = field(db, t('Shared collection name (optional)', '共享集合名（可选，如 zotero_library_v4l）'), 'text', cfg.sharedCollection || '');
    const binary = field(db, t('Executable', '可执行文件'), 'text', cfg.binary), dataDir = field(db, t('Data directory', '数据目录'), 'text', cfg.dataDir), port = field(db, t('Port (localhost only)', '端口（仅本机）'), 'number', String(cfg.port));
    const syncDbModeVisibility = () => {
        const isRemote = dbMode.value === 'remote';
        remoteUrl.parentNode.hidden = !isRemote;
        remoteApiKey.parentNode.hidden = !isRemote;
        binary.parentNode.hidden = isRemote;
        dataDir.parentNode.hidden = isRemote;
        port.parentNode.hidden = isRemote;
    };
    dbMode.addEventListener('change', syncDbModeVisibility);
    syncDbModeVisibility();
    async function pick(folder: boolean): Promise<string | undefined> { const fp = Components.classes['@mozilla.org/filepicker;1'].createInstance(Components.interfaces.nsIFilePicker); try {
        fp.init(doc.defaultView.browsingContext, t('Select path', '选择路径'), folder ? fp.modeGetFolder : fp.modeOpen);
    }
    catch {
        fp.init(doc.defaultView, t('Select path', '选择路径'), folder ? fp.modeGetFolder : fp.modeOpen);
    } return new Promise(resolve => fp.open((r: number) => resolve(r === fp.returnOK ? fp.file.path : undefined))); }
    action(binary.parentNode, t('Browse…', '浏览…'), async () => { binary.value = await pick(false) || binary.value; });
    action(dataDir.parentNode, t('Browse…', '浏览…'), async () => { dataDir.value = await pick(true) || dataDir.value; });
    const status = el('p', '', db);
    status.className = 'qs-status';
    const api = () => Zotero.ZotSeek.api;
    const updateStatus = () => { const s = api().qdrantStatus(); const c = qdrantConfig(); status.textContent = c.mode === 'remote' ? `Qdrant: ${s.status} · ${c.remoteUrl || '(unconfigured)'}${c.sharedCollection ? ` [${c.sharedCollection}]` : ''}` : `Qdrant: ${s.status} · 127.0.0.1:${c.port}`; };
    action(db, t('Save Qdrant settings', '保存向量库设置'), () => { api().saveQdrantConfig({ mode: dbMode.value as any, remoteUrl: remoteUrl.value.trim(), apiKey: remoteApiKey.value.trim(), sharedCollection: sharedColl.value.trim(), binary: binary.value.trim(), dataDir: dataDir.value.trim(), port: Number(port.value) }); updateStatus(); });
    action(db, t('Start / test', '启动 / 测试'), async () => { await api().ensureQdrant(); updateStatus(); });
    action(db, t('Stop', '停止'), async () => { await api().stopQdrant(); updateStatus(); });
    action(db, t('Restart', '重启'), async () => { await api().stopQdrant(); await api().ensureQdrant(); updateStatus(); });
    action(db, t('Open data folder', '打开数据目录'), () => Zotero.File.reveal(qdrantConfig().dataDir));
    const logs = el('pre', '', db);
    logs.className = 'qs-log';
    logs.hidden = true;
    action(db, t('Show log', '查看日志'), () => { logs.hidden = false; logs.textContent = api().qdrantStatus().log || t('No log yet', '暂无日志'); });
    el('p', t('Starts on first search/index. Zotero only stops the process it started. The executable and weights are not bundled.', '首次搜索或索引时按需启动；退出时仅停止插件启动的进程。插件不包含 Qdrant 可执行文件或模型权重。'), db);
    const importer = card(dbPage, t('Import an old SQLite index', '导入旧 SQLite 索引'));
    const source = field(importer, t('SQLite file', 'SQLite 文件'), 'text', PathUtils.join(Zotero.DataDirectory.dir, 'zotseek.sqlite'));
    action(importer, t('Choose file…', '选择文件…'), async () => { source.value = await pick(false) || source.value; importInfo = null; overwrite.disabled = true; });
    let importInfo: any = null;
    const importStatus = el('p', '', importer);
    action(importer, t('Detect old index', '探测旧索引'), async () => { importInfo = await inspectLegacy(source.value); importStatus.textContent = `${importInfo.path}\n` + importInfo.models.map((m: any) => `${m.modelId}: ${m.chunks} ${t('chunks', '片段')} · ${m.dimensions}d`).join('\n'); overwrite.disabled = !importInfo.total; });
    const overwrite = action(importer, t('Import and overwrite Qdrant', '导入并覆盖 Qdrant'), async () => { if (!importInfo || importInfo.path !== source.value)
        throw new Error('Detect the selected file first'); if (!Services.prompt.confirm(doc.defaultView, t('Overwrite ZotSeek index', '覆盖 ZotSeek 索引'), t('Replace this ZotSeek instance’s vector index with the selected SQLite contents? Other applications are untouched. A consistent SQLite backup will be kept.', '用所选 SQLite 覆盖当前 ZotSeek 实例的向量索引？不影响其他应用，且保留 SQLite 一致性备份。')))
        return; importStatus.textContent = await importLegacy(source.value, s => { importStatus.textContent = s; }); await refresh(); });
    overwrite.disabled = true;
    source.addEventListener('input', () => { importInfo = null; overwrite.disabled = true; });
    async function refresh() {
        const oldSvc = svc.value, oldConnection = connection.value;
        svc.replaceChildren();
        connection.replaceChildren();
        option(svc, '', t('New connection', '新建连接'));
        option(connection, '', t('Choose a connection', '选择服务连接'));
        for (const s of services()) {
            option(svc, s.id, s.label);
            option(connection, s.id, s.label);
        }
        svc.value = oldSvc;
        connection.value = oldConnection;
        loadService();
        embedding.replaceChildren();
        reranking.replaceChildren();
        option(embedding, 'none', t('None — configure a model', '未选择——请配置模型'));
        option(reranking, '', t('Off', '不使用重排'));
        const active = getActiveModelId(), rerank = activeReranker();
        table.replaceChildren();
        el('h3', t('Model library', '模型库'), table);
        action(table, t('Add model', '添加模型'), () => { editing = undefined; add.hidden = false; modelID.value = ''; displayName.value = ''; invalidate(); add.scrollIntoView({ block: 'nearest' }); });
        for (const kind of ['embedding', 'reranker'] as const) {
            el('h4', kind === 'embedding' ? t('Embedding', '向量模型') : t('Reranker', '重排模型'), table);
            for (const m of kind === 'embedding' ? visibleEmbeddings() : rerankProfiles()) {
                const row = el('div', '', table);
                row.className = 'qs-model-row';
                const label = modelLabel(m.id, m.label);
                option(kind === 'embedding' ? embedding : reranking, m.id, label);
                const localModel = 'runtime' in m && m.runtime === 'onnx';
                const available = !localModel || await isModelOnDisk(m as any);
                const isDefault = kind === 'embedding' ? active === m.id : rerank?.id === m.id;
                const info = el('div', '', row);
                el('strong', `${label}${isDefault ? ' ★' : ''}`, info);
                el('small', `${'serverModelName' in m ? m.serverModelName || m.id : m.id} · ${localModel ? (available ? t('Downloaded', '已下载') : t('Not downloaded', '未下载')) : m.baseUrl}${'dimensions' in m ? ` · ${m.dimensions}d` : ''}`, info);
                const buttons = el('div', '', row);
                action(buttons, t('Default', '设为默认'), async () => { if (Zotero.ZotSeek?.indexing)
                    throw new Error('Indexing is in progress'); if (kind === 'embedding') {
                    if (!available)
                        throw new Error(t('Download this model first', '请先下载此模型'));
                    setActiveModelId(m.id);
                    embeddingPipeline.reset();
                }
                else
                    selectReranker(m.id); await refresh(); });
                action(buttons, t('Rename', '改名'), async () => { const out = { value: label }; if (Services.prompt.prompt(doc.defaultView, t('Display name', '显示名称'), t('API ID and vector identity remain unchanged', '改名不改变 API ID 或向量身份'), out, null, {})) {
                    renameModel(m.id, out.value);
                    await refresh();
                } });
                if (!localModel)
                    action(buttons, t('Edit', '编辑'), () => { add.hidden = false; editing = m.id; connection.value = (m as any).serviceId || services().find(s => s.baseUrl === m.baseUrl)?.id || ''; role.value = kind; modelID.value = m.serverModelName || ''; queryModelID.value = (m as any).queryServerModelName || ''; sendInputType.checked = !!(m as any).sendInputType; displayName.value = label; timeout.value = String(m.timeoutSeconds || (kind === 'embedding' ? 300 : 30)); size.value = String((m as any).batchSize || 32); concurrent.value = String((m as any).concurrency || 2); qp.value = (m as any).queryPrefix || ''; dp.value = (m as any).docPrefix || ''; makeDefault.checked = isDefault; invalidate(); add.scrollIntoView({ block: 'nearest' }); });
                if (localModel)
                    action(buttons, available ? t('Remove download', '移除下载') : t('Download', '下载'), async () => { if (isDefault && available)
                        throw new Error('Select another default first'); if (!Services.prompt.confirm(doc.defaultView, t('Model files', '模型文件'), available ? t('Remove downloaded weights? Index data is retained.', '移除下载权重？保留索引数据。') : t(`Download approximately ${(m as any).approxSizeMB} MB?`, `下载约 ${(m as any).approxSizeMB} MB？`)))
                        return; if (available)
                        await removeModelFiles(m as any);
                    else
                        await ensureModelDownloaded(m as any); await refresh(); });
                action(buttons, t('Delete config', '删除配置'), async () => { removeProfile(m.id, kind); await refresh(); });
                if (kind === 'embedding')
                    action(buttons, t('Clear index…', '清理索引…'), async () => { if (Zotero.ZotSeek?.indexing || Zotero.ZotSeek?.qdrantImporting)
                        throw new Error('Wait for indexing/import to finish'); if (Services.prompt.confirm(doc.defaultView, t('Clear model index', '清理模型索引'), t('Delete this model’s vector and text index? Model configuration is retained.', '删除该模型的向量与文本索引？保留模型配置。')))
                        await deleteQdrantModel(m.id); });
            }
        }
        action(table, t('Restore local model catalog', '恢复本地模型目录'), async () => { restoreLocalModels(); await refresh(); });
        embedding.value = active;
        reranking.value = rerank?.id || '';
        let usable = false;
        const model = getModel(active);
        if (model)
            usable = model.runtime === 'server' || await isModelOnDisk(model);
        makeDefault.checked = !usable;
        summary.textContent = `Embedding: ${model ? modelLabel(model.id, model.label) : t('None', '未选择')}${usable ? '' : t(' — setup required', '——需要配置')} · Reranker: ${rerank ? modelLabel(rerank.id, rerank.label) : t('Off', '关闭')}`;
    }
    embedding.addEventListener('change', async () => { if (Zotero.ZotSeek?.indexing) {
        notice.textContent = 'Indexing is in progress';
        return;
    } setActiveModelId(embedding.value); embeddingPipeline.reset(); await refresh(); });
    reranking.addEventListener('change', async () => { selectReranker(reranking.value); await refresh(); });
    void refresh().then(updateStatus).catch((e: any) => { notice.textContent = e.message; });
    selectSettingsTab(doc, 'overview');
}
