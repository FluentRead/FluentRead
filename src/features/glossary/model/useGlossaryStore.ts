/**
 * @file src/features/glossary/model/useGlossaryStore.ts
 * 文件职责：封装个人术语库设置页的权威配置同步、串行持久化队列、词库与词条增删改、草稿隔离、搜索索引、导入与导出状态机。
 * 主要内容：处理 KeepAlive 与页签可见性下的惰性同步和完整字段去重；所有写操作经串行队列在执行期重放并合并存活配置，覆盖外部增删、容量限制和组件卸载；维护按词库隔离的词条/元数据草稿、非空才构建的当前库搜索文本、导入文件/粘贴双草稿与异步读取竞态取消，以及导出 Blob 清理与错误恢复。
 * 模块边界：协调 Vue 响应式状态与现有 config/store 和 core/glossary 纯算法；不直接渲染 DOM，不发翻译网络请求，不触碰宿主网页。
 */
import {ElMessageBox} from 'element-plus';
import {computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {config, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {
    GLOSSARY_LIMITS,
    cleanGlossaryText,
    createGlossaryEntry,
    createGlossaryLibrary,
    decodeGlossaryText,
    exportGlossary,
    getGlossaryScopeReason,
    glossarySourcesOverlap,
    normalizeGlossaryLanguage,
    normalizeGlossaryLibraries,
    parseGlossaryImport,
    resolveGlossary,
    type GlossaryEntry,
    type GlossaryImportFormat,
    type GlossaryLibrary,
} from '@/src/core/glossary';
import {addBuiltinGlossary, BUILTIN_GLOSSARIES} from '@/src/core/glossary/builtins';
import {useUiI18n} from '@/src/ui/i18n';
import {
    buildBaseLanguageOptions,
    getGlossaryCapacity,
    parseGlossaryDomainsInput,
    withCurrentLanguageOption,
} from './glossaryViewModel';

export type GlossaryWorkspaceTab = 'libraries' | 'builtins';
export type MetadataTextField = 'name' | 'domains';
export type GlossarySnapshot = Pick<typeof config, 'glossaryLibraries' | 'glossaryEnabled'>;
type GlossaryPatch = {glossaryLibraries?: GlossaryLibrary[]; glossaryEnabled?: boolean};

class GlossarySaveValidationError extends Error {}

function glossarySnapshot(next: GlossarySnapshot): GlossarySnapshot {
    return {glossaryLibraries: next.glossaryLibraries, glossaryEnabled: next.glossaryEnabled};
}

export function useGlossaryStore(activeProp: Ref<boolean>) {
    const {t, language} = useUiI18n();
    const viewActive = ref(true);
    const active = computed(() => activeProp.value && viewActive.value);
    onActivated(() => {viewActive.value = true;});
    onDeactivated(() => {viewActive.value = false;});

    const activeTab = ref<GlossaryWorkspaceTab>('libraries');
    const libraries = ref<GlossaryLibrary[]>([]);
    const enabled = ref(false);
    const previewOpen = ref(false);
    const settingsOpen = ref(false);
    const priorityOpen = ref(false);
    const sourceInput = ref<HTMLInputElement>();
    const nameInput = ref<HTMLInputElement>();
    const entryDrafts = new Map<string, GlossaryEntry>();
    const entryDraftOrigins = new Map<string, string>();
    const selectedId = ref('');
    const ready = ref(false);
    const busy = ref(false);
    const saved = ref(false);
    const error = ref('');
    const exportError = ref(false);
    let exportRevision = 0;
    const viewRevision = ref(0);
    const query = ref('');
    const entryPage = ref(0);
    const PAGE_SIZE = 30;
    const entryDraft = ref<GlossaryEntry | null>(null);
    const metadataDrafts = ref<Partial<Record<MetadataTextField, {libraryId: string; value: string}>>>({});
    const hasMetadataDraft = computed(() => Object.keys(metadataDrafts.value).length > 0);
    const exportFormat = ref('CSV');
    let disposed = false;
    let pendingSaves = 0;
    let saveQueue: Promise<unknown> = Promise.resolve();
    let fileReadGeneration = 0;
    let selectionRevision = 0;
    const latestConfig = shallowRef<GlossarySnapshot>(glossarySnapshot(config));
    let librarySignature: string | undefined;
    let librariesHydrated = false;

    const capacity = computed(() => getGlossaryCapacity(libraries.value));
    const totalEntries = computed(() => capacity.value.totalEntries);
    const atLibraryLimit = computed(() => capacity.value.atLibraryLimit);
    const selected = computed(() => libraries.value.find(item => item.id === selectedId.value));
    const atEntryLimit = computed(() => capacity.value.isAtEntryLimit(selected.value));
    const selectedEntries = computed(() => selected.value?.entries || []);
    const trimmedQuery = computed(() => query.value.trim());
    const searchActive = computed(() => Boolean(trimmedQuery.value));
    // 只缓存当前库至多 500 条正文；查询字符变化只扫描 includes，原地编辑与顺序变化由 Vue 依赖失效。
    const searchTexts = computed(() => searchActive.value
        ? selectedEntries.value.map(entry => `${entry.source}\n${entry.target}`.toLocaleLowerCase()) : []);
    const filteredEntries = computed(() => {
        const keyword = trimmedQuery.value.toLocaleLowerCase();
        // 即使空查询也读取空索引，释放上次搜索保留的正文；空白查询直接复用原列表。
        const indexed = searchTexts.value;
        return keyword ? selectedEntries.value.filter((_entry, index) => indexed[index].includes(keyword)) : selectedEntries.value;
    });
    const visibleEntries = computed(() => filteredEntries.value.slice(entryPage.value * PAGE_SIZE, (entryPage.value + 1) * PAGE_SIZE));
    const duplicateEntry = computed(() => entryDraft.value && selected.value?.entries.find(
        entry => entry.id !== entryDraft.value!.id && glossarySourcesOverlap(entry, entryDraft.value!),
    ));
    const entryDirty = computed(() => {
        if (!entryDraft.value) return false;
        const original = selected.value?.entries.find(entry => entry.id === entryDraft.value!.id);
        return original ? JSON.stringify(original) !== JSON.stringify(entryDraft.value)
            : Boolean(entryDraft.value.source || entryDraft.value.target || entryDraft.value.caseSensitive);
    });
    watch([query, selectedId, () => filteredEntries.value.length], () => {entryPage.value = 0;});

    function hydrate(next: GlossarySnapshot = config): void {
        latestConfig.value = glossarySnapshot(next);
        enabled.value = next.glossaryEnabled;
        let signature: string | undefined;
        try {signature = JSON.stringify(next.glossaryLibraries);} catch { /* 去重失败仍沿用原有规范化，不把未验证数据记作已同步。 */ }
        if (librariesHydrated && signature !== undefined && signature === librarySignature) return;
        const normalized = normalizeGlossaryLibraries(next.glossaryLibraries);
        const previousId = selectedId.value;
        libraries.value = normalized;
        librarySignature = signature;
        librariesHydrated = true;
        for (const id of entryDrafts.keys()) {
            if (!libraries.value.some(item => item.id === id)) {
                entryDrafts.delete(id);
                entryDraftOrigins.delete(id);
            }
        }
        if (!libraries.value.some(item => item.id === selectedId.value)) selectedId.value = libraries.value[0]?.id || '';
        if (selectedId.value !== previousId) {
            metadataDrafts.value = {};
            entryDraft.value = entryDrafts.get(selectedId.value) || null;
        }
        if (!selected.value) settingsOpen.value = false;
        if (libraries.value.length < 2) priorityOpen.value = false;
    }

    const unsubscribe = subscribeConfig(next => {
        if (!disposed) {
            if (active.value) hydrate(next);
            else latestConfig.value = glossarySnapshot(next);
        }
    });
    watch(active, visible => {
        if (visible && ready.value && !disposed) hydrate(latestConfig.value);
    }, {flush: 'sync'});
    void configReady.then(() => {
        if (!disposed) {
            latestConfig.value = glossarySnapshot(config);
            if (active.value) hydrate();
            ready.value = true;
        }
    }).catch(() => {
        if (!disposed) error.value = t('glossary.loadFailed');
    });
    onBeforeUnmount(() => {
        disposed = true;
        fileReadGeneration++;
        unsubscribe();
    });

    function persist(
        patch: {glossaryEnabled: boolean} | ((current: readonly GlossaryLibrary[]) => GlossaryPatch | null),
    ): Promise<boolean> {
        if (disposed) return Promise.resolve(false);
        if (!ready.value) {
            error.value = t('glossary.loadFailed');
            return Promise.resolve(false);
        }
        pendingSaves++;
        busy.value = true;
        error.value = '';
        saved.value = false;
        const operation = saveQueue.then(async () => {
            try {
                // store 在组件卸载后仍接收配置；执行时重放意图，不能让已捕获列表重新获得最新的字段 CAS 基线。
                if (!disposed) hydrate();
                const resolved = typeof patch === 'function'
                    ? patch(disposed ? normalizeGlossaryLibraries(config.glossaryLibraries) : libraries.value)
                    : patch;
                if (resolved === null) return true;
                await requestConfigPatch(resolved, browser.runtime.sendMessage.bind(browser.runtime));
                if (!disposed) {
                    hydrate();
                    saved.value = true;
                }
                return true;
            } catch (failure) {
                if (!disposed) {
                    hydrate();
                    saved.value = false;
                    viewRevision.value++;
                    error.value = failure instanceof GlossarySaveValidationError ? failure.message : t('glossary.saveFailed');
                }
                return false;
            } finally {
                pendingSaves--;
                if (!disposed) busy.value = pendingSaves > 0;
            }
        });
        saveQueue = operation;
        return operation;
    }

    function setEnabled(value: boolean): void {
        void persist({glossaryEnabled: value});
    }

    function showBuiltins(): void {
        previewOpen.value = false;
        activeTab.value = 'builtins';
    }

    function selectLibrary(id: string): void {
        if (disposed) return;
        previewOpen.value = false;
        if (id === selectedId.value) return;
        selectionRevision++;
        if (entryDraft.value) entryDrafts.set(selectedId.value, entryDraft.value);
        selectedId.value = id;
        entryDraft.value = entryDrafts.get(id) || null;
        metadataDrafts.value = {};
        query.value = '';
        settingsOpen.value = false;
    }

    /** 首次添加自动准备词库，用户无需先理解或命名词库；保留原有启停选择。 */
    async function startEntry(source = ''): Promise<void> {
        if (disposed || !ready.value || busy.value) return;
        activeTab.value = 'libraries';
        if (!selected.value) {
            const created = await addLibrary();
            if (!created || selectedId.value !== created.id || selectionRevision !== created.revision) return;
        }
        if (disposed || !selected.value || error.value) return;
        const libraryId = selectedId.value;
        const revision = selectionRevision;
        settingsOpen.value = false;
        previewOpen.value = false;
        const previous = entryDraft.value;
        const draft = await editEntry();
        if (disposed || selectedId.value !== libraryId || selectionRevision !== revision
            || !draft || entryDraft.value !== draft || draft === previous) return;
        if (cleanGlossaryText(source).length <= GLOSSARY_LIMITS.termLength) draft.source = cleanGlossaryText(source);
        await nextTick();
        if (!disposed && active.value && selectedId.value === libraryId
            && selectionRevision === revision && entryDraft.value === draft) {
            sourceInput.value?.scrollIntoView?.({block: 'nearest'});
            sourceInput.value?.focus();
        }
    }

    async function addLibrary(): Promise<{id: string; revision: number} | undefined> {
        if (busy.value || !ready.value) return;
        const base = t('glossary.newName');
        const targetLanguage = normalizeGlossaryLanguage(config.to);
        const revision = selectionRevision;
        let createdId = '';
        const success = await persist(current => {
            if (current.length >= GLOSSARY_LIMITS.libraries) throw new GlossarySaveValidationError(t('glossary.capacity'));
            const library = createGlossaryLibrary(current);
            let name = base;
            let suffix = 2;
            while (current.some(item => item.name === name)) name = `${base} ${suffix++}`;
            library.name = name;
            library.targetLanguage = targetLanguage;
            createdId = library.id;
            return {glossaryLibraries: [...current, library]};
        });
        if (success && !disposed && revision === selectionRevision && libraries.value.some(item => item.id === createdId)) {
            activeTab.value = 'libraries';
            selectLibrary(createdId);
            settingsOpen.value = true;
            const selectedRevision = selectionRevision;
            await nextTick();
            if (!disposed && selectionRevision === selectedRevision && selectedId.value === createdId) {
                if (active.value) {
                    nameInput.value?.focus();
                    nameInput.value?.select();
                }
                return {id: createdId, revision: selectedRevision};
            }
        }
    }

    async function addBuiltin(id: string): Promise<void> {
        if (busy.value || !ready.value) return;
        const preset = BUILTIN_GLOSSARIES.find(item => item.id === id);
        if (!preset) return;
        const name = t(preset.nameKey);
        const revision = selectionRevision;
        let resolvedId = '';
        let existed = false;
        const success = await persist(current => {
            const result = addBuiltinGlossary(id, current, name);
            if (result.status === 'capacity') throw new GlossarySaveValidationError(t('glossary.capacity'));
            const resolved = result as Extract<typeof result, {library: GlossaryLibrary}>;
            resolvedId = resolved.library.id;
            existed = resolved.status === 'existing';
            return resolved.status === 'added' ? {glossaryLibraries: resolved.libraries} : null;
        });
        if (success && !disposed && revision === selectionRevision && libraries.value.some(item => item.id === resolvedId)) {
            selectLibrary(resolvedId);
            if (existed) activeTab.value = 'libraries';
        }
    }

    async function patchLibrary(patch: Partial<GlossaryLibrary>): Promise<boolean> {
        if (!selected.value) return false;
        const libraryId = selectedId.value;
        return persist(current => current.some(item => item.id === libraryId)
            ? {glossaryLibraries: current.map(item => item.id === libraryId ? {...item, ...patch} : item)} : null);
    }

    function updateName(event: Event): void {
        editMetadata('name', event);
        const name = (event.target as HTMLInputElement).value.trim();
        if (!name) {
            error.value = t('glossary.nameRequired');
            viewRevision.value++;
            return;
        }
        void saveMetadata('name', {name});
    }

    function updateLanguage(field: 'sourceLanguage' | 'targetLanguage', value: string): void {
        void patchLibrary({[field]: value});
    }

    function updateDomains(event: Event): void {
        editMetadata('domains', event);
        const parsed = parseGlossaryDomainsInput((event.target as HTMLTextAreaElement).value);
        if (!parsed.ok) {
            error.value = t('glossary.invalidDomains');
            return;
        }
        void saveMetadata('domains', {domains: parsed.domains});
    }

    function metadataValue(field: MetadataTextField): string {
        const draft = metadataDrafts.value[field];
        if (draft?.libraryId === selectedId.value) return draft.value;
        return field === 'name' ? selected.value?.name || '' : selected.value?.domains.join('\n') || '';
    }

    function editMetadata(field: MetadataTextField, event: Event): void {
        if (!selected.value) return;
        metadataDrafts.value[field] = {
            libraryId: selectedId.value,
            value: (event.target as HTMLInputElement | HTMLTextAreaElement).value,
        };
    }

    async function saveMetadata(field: MetadataTextField, patch: Partial<GlossaryLibrary>): Promise<void> {
        const draft = metadataDrafts.value[field];
        if (!draft || draft.libraryId !== selectedId.value) return;
        // 输入即归本地草稿所有，但仍只在 change 时保存；旧回执不能覆盖继续输入的值。
        await patchLibrary(patch);
        if (!disposed && metadataDrafts.value[field] === draft) delete metadataDrafts.value[field];
    }

    const baseLanguageOptions = computed(() => buildBaseLanguageOptions(language.value));
    function languageOptions(current: string): {value: string; label: string}[] {
        return withCurrentLanguageOption(baseLanguageOptions.value, current);
    }

    function moveLibrary(id: string, direction: number): void {
        if (busy.value || !ready.value || (direction !== -1 && direction !== 1)
            || !libraries.value.some(item => item.id === id)) return;
        void persist(current => {
            const index = current.findIndex(item => item.id === id);
            const destination = index + direction;
            if (index < 0 || destination < 0 || destination >= current.length) return null;
            const next = [...current];
            [next[index], next[destination]] = [next[destination], next[index]];
            return {glossaryLibraries: next};
        });
    }

    async function confirmDeletion(name: string): Promise<boolean> {
        try {
            await ElMessageBox.confirm(t('glossary.deleteConfirm', {name}), t('glossary.delete'), {
                confirmButtonText: t('glossary.delete'),
                cancelButtonText: t('common.cancel'),
                type: 'warning',
            });
            return true;
        } catch {
            return false;
        }
    }

    async function deleteLibrary(): Promise<void> {
        const library = selected.value;
        if (library && await confirmDeletion(library.name)) {
            const success = await persist(current => current.some(item => item.id === library.id)
                ? {glossaryLibraries: current.filter(item => item.id !== library.id)} : null);
            if (success && !disposed) settingsOpen.value = false;
        }
    }

    async function editEntry(entry?: GlossaryEntry): Promise<GlossaryEntry | undefined> {
        if (disposed) return;
        const libraryId = selectedId.value;
        const revision = selectionRevision;
        const previousDraft = entryDraft.value;
        if (entry && entryDraft.value?.id === entry.id) {
            if (active.value) sourceInput.value?.focus();
            return entryDraft.value;
        }
        if (entryDirty.value && entryDraft.value?.id !== entry?.id) {
            try {
                await ElMessageBox.confirm(t('glossary.discardDraft'), t('glossary.edit'), {
                    confirmButtonText: t('common.confirm'),
                    cancelButtonText: t('common.cancel'),
                });
            } catch {
                return;
            }
        }
        if (disposed || selectedId.value !== libraryId || selectionRevision !== revision
            || entryDraft.value !== previousDraft) return;
        entryDraft.value = entry ? {...entry} : createGlossaryEntry(selected.value?.entries || []);
        const draft = entryDraft.value;
        if (entry) entryDraftOrigins.set(libraryId, entry.id);
        else entryDraftOrigins.delete(libraryId);
        await nextTick();
        if (!disposed && selectedId.value === libraryId && selectionRevision === revision && entryDraft.value === draft) {
            if (active.value) sourceInput.value?.focus();
            return draft;
        }
    }

    function cancelEntry(): void {
        entryDrafts.delete(selectedId.value);
        entryDraftOrigins.delete(selectedId.value);
        entryDraft.value = null;
    }

    async function saveEntry(): Promise<void> {
        const library = selected.value;
        const draft = entryDraft.value;
        if (!library || !draft || busy.value) return;
        const submittedDraft = {...draft};
        const source = cleanGlossaryText(submittedDraft.source);
        if (!source) {
            error.value = t('glossary.sourceRequired');
            return;
        }
        if (duplicateEntry.value) {
            error.value = t('glossary.duplicateHelp');
            return;
        }
        const entry = {...submittedDraft, source, target: cleanGlossaryText(submittedDraft.target)};
        const editing = entryDraftOrigins.get(library.id) === entry.id;
        // 队列执行时合并最新词条列表，避免旧快照覆盖同时到达的修改或让已删除的词条复活。
        const success = await persist(currentLibraries => {
            const current = currentLibraries.find(item => item.id === library.id);
            if (!current || (editing && !current.entries.some(item => item.id === entry.id))) {
                throw new GlossarySaveValidationError(t('glossary.entryChanged'));
            }
            if (current.entries.some(item => (!editing || item.id !== entry.id) && glossarySourcesOverlap(item, entry))) {
                throw new GlossarySaveValidationError(t('glossary.duplicateHelp'));
            }
            if (!editing && current.entries.some(item => item.id === entry.id)) {
                entry.id = createGlossaryEntry(current.entries).id;
            }
            const entries = editing
                ? current.entries.map(item => item.id === entry.id ? entry : item)
                : [...current.entries, entry];
            const nextTotal = currentLibraries.reduce(
                (total, item) => total + (item.id === library.id ? entries.length : item.entries.length),
                0,
            );
            if (entries.length > GLOSSARY_LIMITS.entriesPerLibrary || nextTotal > GLOSSARY_LIMITS.totalEntries) {
                throw new GlossarySaveValidationError(t('glossary.capacity'));
            }
            return {glossaryLibraries: currentLibraries.map(item => item.id === library.id ? {...item, entries} : item)};
        });
        if (disposed) return;
        if (success) {
            draft.id = entry.id;
            // 保存成功但仍继续输入时，下一次保存必须更新同一词条。
            if (entryDraft.value === draft || entryDrafts.get(library.id) === draft) {
                entryDraftOrigins.set(library.id, entry.id);
            }
            if (draft.source === submittedDraft.source
                && draft.target === submittedDraft.target
                && draft.caseSensitive === submittedDraft.caseSensitive) {
                if (entryDraft.value === draft || entryDrafts.get(library.id) === draft) {
                    entryDraftOrigins.delete(library.id);
                }
                if (entryDraft.value === draft) entryDraft.value = null;
                if (entryDrafts.get(library.id) === draft) entryDrafts.delete(library.id);
            }
        }
    }

    async function deleteEntry(entry: GlossaryEntry): Promise<void> {
        const libraryId = selected.value?.id;
        if (libraryId && await confirmDeletion(entry.source)) {
            await persist(current => current.some(
                library => library.id === libraryId && library.entries.some(item => item.id === entry.id),
            )
                ? {
                    glossaryLibraries: current.map(library => library.id === libraryId
                        ? {...library, entries: library.entries.filter(item => item.id !== entry.id)}
                        : library),
                }
                : null);
        }
    }

    function downloadLibrary(): void {
        if (!selected.value) return;
        const format = exportFormat.value.toLowerCase() as GlossaryImportFormat;
        const mime = format === 'json' ? 'application/json' : format === 'tsv' ? 'text/tab-separated-values' : 'text/csv';
        const revision = ++exportRevision;
        exportError.value = false;
        let url: string | undefined;
        try {
            url = URL.createObjectURL(new Blob([exportGlossary(selected.value, format)], {type: `${mime};charset=utf-8`}));
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = `${selected.value.name.replace(/[\\/:*?"<>|]/gu, '_')}.${format}`;
            anchor.click();
        } catch {
            if (!disposed && active.value && revision === exportRevision) exportError.value = true;
        } finally {
            if (url) {
                try {URL.revokeObjectURL(url);} catch { /* 浏览器清理失败不覆盖导出结果。 */ }
            }
        }
    }

    // 匹配预览状态
    const previewText = ref('');
    const previewSource = ref('');
    const previewTarget = ref(config.to.toLowerCase());
    const previewUrl = ref('');
    const previewContext = computed(() => ({
        text: previewText.value,
        sourceLanguage: previewSource.value,
        targetLanguage: previewTarget.value,
        pageUrl: previewUrl.value,
    }));
    const preview = computed(() => resolveGlossary(libraries.value, previewContext.value));
    const previewLibraries = computed(() => libraries.value.map(library => ({
        library,
        reason: getGlossaryScopeReason(library, previewContext.value),
    })));

    // 导入弹窗状态
    const importOpen = ref(false);
    const importMethod = ref<'file' | 'text'>('file');
    const importFileName = ref('');
    const readingImportFile = ref(false);
    const importDrafts = ref({file: '', text: ''});
    const importFormats = ref<Record<'file' | 'text', GlossaryImportFormat>>({file: 'csv', text: 'csv'});
    const importText = computed({
        get: () => importDrafts.value[importMethod.value],
        set: value => {importDrafts.value[importMethod.value] = value;},
    });
    const importFormat = computed({
        get: () => importFormats.value[importMethod.value],
        set: value => {importFormats.value[importMethod.value] = value;},
    });
    const acceptWarnings = ref(false);
    const fileError = ref('');
    const importSaveError = ref('');
    let importRevision = 0;
    // 输入变更即失效旧回执；即使文本或弹窗之后恢复原值，也仍属于新的导入会话。
    watch([importText, importFormat, acceptWarnings, importOpen, importMethod], () => {
        importRevision++;
        importSaveError.value = '';
    }, {flush: 'sync'});
    const importPreview = computed(() => parseGlossaryImport(importText.value, importFormat.value));
    const importSample = computed(() => importPreview.value.libraries.flatMap(library => library.entries.slice(0, 3)).slice(0, 3));
    const importErrors = computed(() => {
        const result = [...importPreview.value.errors];
        if (libraries.value.length + importPreview.value.libraries.length > GLOSSARY_LIMITS.libraries
            || totalEntries.value + importPreview.value.acceptedEntries > GLOSSARY_LIMITS.totalEntries) {
            result.push(t('glossary.capacity'));
        }
        return result;
    });
    const canImport = computed(() => Boolean(importText.value.trim())
        && !fileError.value
        && !importErrors.value.length
        && importPreview.value.acceptedEntries > 0
        && (!importPreview.value.warnings.length || acceptWarnings.value));
    watch([importText, importFormat], () => {acceptWarnings.value = false;}, {flush: 'sync'});
    watch(importOpen, () => {fileReadGeneration++;});

    function invalidateFileRead(): void {
        fileReadGeneration++;
        fileError.value = '';
        readingImportFile.value = false;
    }

    function changeImportMethod(method: 'file' | 'text'): void {
        if (method === importMethod.value || busy.value) return;
        if (readingImportFile.value) importFileName.value = '';
        invalidateFileRead();
        importMethod.value = method;
        acceptWarnings.value = false;
    }

    function openImport(): void {
        invalidateFileRead();
        importDrafts.value = {file: '', text: ''};
        importFileName.value = '';
        importMethod.value = 'file';
        acceptWarnings.value = false;
        importOpen.value = true;
    }

    async function readImportFile(event: Event): Promise<void> {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;
        const generation = ++fileReadGeneration;
        importText.value = '';
        fileError.value = '';
        importFileName.value = '';
        readingImportFile.value = false;
        if (file.size > GLOSSARY_LIMITS.importBytes) {
            fileError.value = t('glossary.fileTooLarge');
            input.value = '';
            return;
        }
        importFormat.value = file.name.toLowerCase().endsWith('.json')
            ? 'json' : file.name.toLowerCase().endsWith('.tsv') ? 'tsv' : 'csv';
        importFileName.value = file.name;
        readingImportFile.value = true;
        try {
            // 字节读取才能识别 Excel 的 UTF-16/GB18030 文件；旧运行时没有 arrayBuffer 时保留 UTF-8 兜底。
            const text = typeof file.arrayBuffer === 'function'
                ? decodeGlossaryText(await file.arrayBuffer()) : await file.text();
            if (!disposed && importOpen.value && generation === fileReadGeneration) importText.value = text;
        } catch {
            if (!disposed && importOpen.value && generation === fileReadGeneration) {
                fileError.value = t('glossary.fileFailed');
            }
        }
        if (!disposed && generation === fileReadGeneration) {
            input.value = '';
            readingImportFile.value = false;
        }
    }

    async function confirmImport(): Promise<void> {
        if (!disposed) hydrate();
        if (!canImport.value || busy.value) return;
        const importedLibraries = normalizeGlossaryLibraries(importPreview.value.libraries);
        importSaveError.value = '';
        const revision = importRevision;
        const selectedRevision = selectionRevision;
        let firstId = '';
        const success = await persist(current => {
            if (current.length + importedLibraries.length > GLOSSARY_LIMITS.libraries
                || [...current, ...importedLibraries].reduce((total, library) => total + library.entries.length, 0) > GLOSSARY_LIMITS.totalEntries) {
                throw new GlossarySaveValidationError(t('glossary.capacity'));
            }
            const next = [...current];
            for (const imported of importedLibraries) {
                const library = {...imported, id: createGlossaryLibrary(next).id};
                firstId ||= library.id;
                next.push(library);
            }
            return {glossaryLibraries: next};
        });
        if (!success && !disposed && revision === importRevision) {
            importSaveError.value = error.value;
        }
        if (success && !disposed && revision === importRevision) {
            activeTab.value = 'libraries';
            if (selectedRevision === selectionRevision && libraries.value.some(item => item.id === firstId)) {
                selectLibrary(firstId);
            }
            importOpen.value = false;
        }
    }

    return {
        t,
        language,
        active,
        activeTab,
        libraries,
        enabled,
        previewOpen,
        settingsOpen,
        priorityOpen,
        sourceInput,
        nameInput,
        entryDrafts,
        selectedId,
        ready,
        busy,
        saved,
        error,
        exportError,
        viewRevision,
        query,
        entryPage,
        PAGE_SIZE,
        entryDraft,
        metadataDrafts,
        hasMetadataDraft,
        exportFormat,
        latestConfig,
        totalEntries,
        atLibraryLimit,
        selected,
        atEntryLimit,
        searchActive,
        searchTexts,
        filteredEntries,
        visibleEntries,
        duplicateEntry,
        entryDirty,
        baseLanguageOptions,
        hydrate,
        persist,
        setEnabled,
        showBuiltins,
        selectLibrary,
        startEntry,
        addLibrary,
        addBuiltin,
        patchLibrary,
        updateName,
        updateLanguage,
        updateDomains,
        metadataValue,
        editMetadata,
        saveMetadata,
        languageOptions,
        moveLibrary,
        deleteLibrary,
        editEntry,
        cancelEntry,
        saveEntry,
        deleteEntry,
        downloadLibrary,
        previewText,
        previewSource,
        previewTarget,
        previewUrl,
        preview,
        previewLibraries,
        importOpen,
        importMethod,
        importFileName,
        readingImportFile,
        importText,
        importFormat,
        acceptWarnings,
        fileError,
        importSaveError,
        importPreview,
        importSample,
        importErrors,
        canImport,
        invalidateFileRead,
        changeImportMethod,
        openImport,
        readImportFile,
        confirmImport,
    };
}
