/**
 * @file src/features/glossary/model/useGlossaryStore.ts
 * 文件职责：封装个人术语库设置页的核心响应式状态、KeepAlive 惰性配置同步、串行持久化队列及匹配预览，并组合词库/词条变更与导入子模块对外提供统一 store。
 * 主要内容：导出 useGlossaryStore 及共享类型；按职责把配置水合与持久化队列、搜索分页/预览计算、词库与词条写操作（useGlossaryMutations.ts）以及导入弹窗状态机（useGlossaryImport.ts） cleanly 组装为单一入口。
 * 模块边界：协调 Vue 响应式状态与 config/store 及 core/glossary 纯算法；不直接渲染 DOM，不发翻译网络请求，不触碰宿主网页。
 */
import {computed, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch, type ComputedRef, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {config, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {
    getGlossaryScopeReason,
    glossarySourcesOverlap,
    normalizeGlossaryLibraries,
    resolveGlossary,
    type GlossaryEntry,
    type GlossaryLibrary,
} from '@/src/core/glossary';
import {useUiI18n} from '@/src/ui/i18n';
import type {UiLanguage} from '@/src/core/i18n';
import {buildBaseLanguageOptions, getGlossaryCapacity} from './glossaryViewModel';
import {
    GLOSSARY_ENTRY_PAGE_SIZE,
    GlossarySaveValidationError,
    glossarySnapshot,
    type GlossaryPatch,
    type GlossarySnapshot,
    type GlossaryStoreCore,
    type GlossaryStoreLifecycle,
    type GlossaryWorkspaceTab,
    type MetadataTextField,
} from './glossaryStoreTypes';
import {createGlossaryImportState} from './useGlossaryImport';
import {createGlossaryMutations} from './useGlossaryMutations';

export {type GlossarySnapshot, type GlossaryWorkspaceTab, type MetadataTextField};

function createGlossaryLifecycle(): {lifecycle: GlossaryStoreLifecycle; dispose: () => void} {
    let disposed = false;
    let selectionRevision = 0;
    let fileReadGeneration = 0;
    let exportRevision = 0;
    return {
        lifecycle: {
            isDisposed: () => disposed,
            getSelectionRevision: () => selectionRevision,
            bumpSelectionRevision: () => ++selectionRevision,
            getFileReadGeneration: () => fileReadGeneration,
            bumpFileReadGeneration: () => ++fileReadGeneration,
            nextExportRevision: () => ++exportRevision,
            getExportRevision: () => exportRevision,
        },
        dispose: () => {
            disposed = true;
            fileReadGeneration++;
        },
    };
}

function createGlossaryPreviewState(libraries: Ref<GlossaryLibrary[]>) {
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
    return {previewText, previewSource, previewTarget, previewUrl, preview, previewLibraries};
}

type GlossarySyncDeps = Pick<
    GlossaryStoreCore,
    't' | 'active' | 'libraries' | 'enabled' | 'settingsOpen' | 'priorityOpen' | 'entryDrafts'
    | 'entryDraftOrigins' | 'selectedId' | 'ready' | 'busy' | 'saved' | 'error' | 'viewRevision'
    | 'entryDraft' | 'metadataDrafts' | 'latestConfig' | 'selected' | 'lifecycle'
>;

function createGlossaryHydrator(core: GlossarySyncDeps): (next?: GlossarySnapshot) => void {
    let librarySignature: string | undefined;
    let librariesHydrated = false;
    return (next: GlossarySnapshot = config): void => {
        core.latestConfig.value = glossarySnapshot(next);
        core.enabled.value = next.glossaryEnabled;
        let signature: string | undefined;
        try { signature = JSON.stringify(next.glossaryLibraries); } catch { /* 去重失败仍沿用原有规范化，不把未验证数据记作已同步。 */ }
        if (librariesHydrated && signature !== undefined && signature === librarySignature) return;
        const normalized = normalizeGlossaryLibraries(next.glossaryLibraries);
        const previousId = core.selectedId.value;
        core.libraries.value = normalized;
        librarySignature = signature;
        librariesHydrated = true;
        for (const id of core.entryDrafts.keys()) {
            if (!core.libraries.value.some(item => item.id === id)) {
                core.entryDrafts.delete(id);
                core.entryDraftOrigins.delete(id);
            }
        }
        if (!core.libraries.value.some(item => item.id === core.selectedId.value)) core.selectedId.value = core.libraries.value[0]?.id || '';
        if (core.selectedId.value !== previousId) {
            core.metadataDrafts.value = {};
            core.entryDraft.value = core.entryDrafts.get(core.selectedId.value) || null;
        }
        if (!core.selected.value) core.settingsOpen.value = false;
        if (core.libraries.value.length < 2) core.priorityOpen.value = false;
    };
}

function createGlossarySync(core: GlossarySyncDeps, disposeLifecycle: () => void) {
    let pendingSaves = 0;
    let saveQueue: Promise<unknown> = Promise.resolve();
    const hydrate = createGlossaryHydrator(core);

    function persist(
        patch: {glossaryEnabled: boolean} | ((current: readonly GlossaryLibrary[]) => GlossaryPatch | null),
    ): Promise<boolean> {
        if (core.lifecycle.isDisposed()) return Promise.resolve(false);
        if (!core.ready.value) { core.error.value = core.t('glossary.loadFailed'); return Promise.resolve(false); }
        pendingSaves++;
        core.busy.value = true;
        core.error.value = '';
        core.saved.value = false;
        const operation = saveQueue.then(async () => {
            try {
                // store 在组件卸载后仍接收配置；执行时重放意图，不能让已捕获列表重新获得最新的字段 CAS 基线。
                if (!core.lifecycle.isDisposed()) hydrate();
                const resolved = typeof patch === 'function'
                    ? patch(core.lifecycle.isDisposed() ? normalizeGlossaryLibraries(config.glossaryLibraries) : core.libraries.value)
                    : patch;
                if (resolved === null) return true;
                await requestConfigPatch(resolved, browser.runtime.sendMessage.bind(browser.runtime));
                if (!core.lifecycle.isDisposed()) { hydrate(); core.saved.value = true; }
                return true;
            } catch (failure) {
                if (!core.lifecycle.isDisposed()) {
                    hydrate();
                    core.saved.value = false;
                    core.viewRevision.value++;
                    core.error.value = failure instanceof GlossarySaveValidationError ? failure.message : core.t('glossary.saveFailed');
                }
                return false;
            } finally {
                pendingSaves--;
                if (!core.lifecycle.isDisposed()) core.busy.value = pendingSaves > 0;
            }
        });
        saveQueue = operation;
        return operation;
    }

    const unsubscribe = subscribeConfig(next => {
        if (!core.lifecycle.isDisposed()) {
            if (core.active.value) hydrate(next);
            else core.latestConfig.value = glossarySnapshot(next);
        }
    });
    watch(core.active, visible => {
        if (visible && core.ready.value && !core.lifecycle.isDisposed()) hydrate(core.latestConfig.value);
    }, {flush: 'sync'});
    void configReady.then(() => {
        if (!core.lifecycle.isDisposed()) {
            core.latestConfig.value = glossarySnapshot(config);
            if (core.active.value) hydrate();
            core.ready.value = true;
        }
    }).catch(() => {
        if (!core.lifecycle.isDisposed()) core.error.value = core.t('glossary.loadFailed');
    });
    onBeforeUnmount(() => { disposeLifecycle(); unsubscribe(); });
    return {hydrate, persist};
}

function createGlossaryDerivedState(
    libraries: Ref<GlossaryLibrary[]>,
    selectedId: Ref<string>,
    query: Ref<string>,
    entryPage: Ref<number>,
    entryDraft: Ref<GlossaryEntry | null>,
    language: Readonly<Ref<UiLanguage>>,
) {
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
    const visibleEntries = computed(() => filteredEntries.value.slice(
        entryPage.value * GLOSSARY_ENTRY_PAGE_SIZE, (entryPage.value + 1) * GLOSSARY_ENTRY_PAGE_SIZE,
    ));
    const duplicateEntry = computed(() => entryDraft.value && selected.value?.entries.find(
        entry => entry.id !== entryDraft.value!.id && glossarySourcesOverlap(entry, entryDraft.value!),
    ));
    const entryDirty = computed(() => {
        if (!entryDraft.value) return false;
        const original = selected.value?.entries.find(entry => entry.id === entryDraft.value!.id);
        return original ? JSON.stringify(original) !== JSON.stringify(entryDraft.value)
            : Boolean(entryDraft.value.source || entryDraft.value.target || entryDraft.value.caseSensitive);
    });
    const baseLanguageOptions = computed(() => buildBaseLanguageOptions(language.value));
    watch([query, selectedId, () => filteredEntries.value.length], () => { entryPage.value = 0; });
    return {
        totalEntries, atLibraryLimit, selected, atEntryLimit, searchActive, searchTexts,
        filteredEntries, visibleEntries, duplicateEntry, entryDirty, baseLanguageOptions,
    };
}

function createGlossaryCore(activeProp: Ref<boolean>): GlossaryStoreCore {
    const {t, language} = useUiI18n();
    const viewActive = ref(true);
    const active: ComputedRef<boolean> = computed(() => activeProp.value && viewActive.value);
    onActivated(() => { viewActive.value = true; });
    onDeactivated(() => { viewActive.value = false; });

    const {lifecycle, dispose} = createGlossaryLifecycle();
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
    const viewRevision = ref(0);
    const query = ref('');
    const entryPage = ref(0);
    const entryDraft = ref<GlossaryEntry | null>(null);
    const metadataDrafts = ref<Partial<Record<MetadataTextField, {libraryId: string; value: string}>>>({});
    const hasMetadataDraft = computed(() => Object.keys(metadataDrafts.value).length > 0);
    const exportFormat = ref('CSV');
    const latestConfig = shallowRef<GlossarySnapshot>(glossarySnapshot(config));
    const derived = createGlossaryDerivedState(libraries, selectedId, query, entryPage, entryDraft, language);
    const {hydrate, persist} = createGlossarySync({
        t, active, libraries, enabled, settingsOpen, priorityOpen, entryDrafts, entryDraftOrigins,
        selectedId, ready, busy, saved, error, viewRevision, entryDraft, metadataDrafts, latestConfig,
        selected: derived.selected, lifecycle,
    }, dispose);
    const selectLibrary = (id: string): void => {
        if (lifecycle.isDisposed()) return;
        previewOpen.value = false;
        if (id === selectedId.value) return;
        lifecycle.bumpSelectionRevision();
        if (entryDraft.value) entryDrafts.set(selectedId.value, entryDraft.value);
        selectedId.value = id;
        entryDraft.value = entryDrafts.get(id) || null;
        metadataDrafts.value = {};
        query.value = '';
        settingsOpen.value = false;
    };
    return {
        t, language, active, activeTab, libraries, enabled, previewOpen, settingsOpen, priorityOpen,
        sourceInput, nameInput, entryDrafts, entryDraftOrigins, selectedId, ready, busy, saved, error,
        exportError, viewRevision, query, entryPage, entryDraft, metadataDrafts, hasMetadataDraft,
        exportFormat, latestConfig, ...derived, lifecycle, hydrate, persist, selectLibrary,
    };
}

export function useGlossaryStore(activeProp: Ref<boolean>) {
    const core = createGlossaryCore(activeProp);
    const mutations = createGlossaryMutations(core);
    const previewState = createGlossaryPreviewState(core.libraries);
    const importState = createGlossaryImportState(core);
    return {
        t: core.t, language: core.language, active: core.active, activeTab: core.activeTab,
        libraries: core.libraries, enabled: core.enabled, previewOpen: core.previewOpen,
        settingsOpen: core.settingsOpen, priorityOpen: core.priorityOpen,
        sourceInput: core.sourceInput, nameInput: core.nameInput, entryDrafts: core.entryDrafts,
        selectedId: core.selectedId, ready: core.ready, busy: core.busy, saved: core.saved,
        error: core.error, exportError: core.exportError, viewRevision: core.viewRevision,
        query: core.query, entryPage: core.entryPage, PAGE_SIZE: GLOSSARY_ENTRY_PAGE_SIZE,
        entryDraft: core.entryDraft, metadataDrafts: core.metadataDrafts,
        hasMetadataDraft: core.hasMetadataDraft, exportFormat: core.exportFormat,
        latestConfig: core.latestConfig, totalEntries: core.totalEntries,
        atLibraryLimit: core.atLibraryLimit, selected: core.selected, atEntryLimit: core.atEntryLimit,
        searchActive: core.searchActive, searchTexts: core.searchTexts,
        filteredEntries: core.filteredEntries, visibleEntries: core.visibleEntries,
        duplicateEntry: core.duplicateEntry, entryDirty: core.entryDirty,
        baseLanguageOptions: core.baseLanguageOptions,
        hydrate: core.hydrate, persist: core.persist, selectLibrary: core.selectLibrary,
        ...mutations,
        ...previewState,
        ...importState,
    };
}
