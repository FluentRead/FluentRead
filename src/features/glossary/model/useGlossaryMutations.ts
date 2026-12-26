/**
 * @file src/features/glossary/model/useGlossaryMutations.ts
 * 文件职责：封装个人术语库设置页的词库增删改排序、内置预设导入、词条草稿编辑保存删除及文件导出等写操作命令。
 * 主要内容：导出 createGlossaryMutations；将词库元数据编辑与校验、词条去重与容量守卫保存、确认删除弹窗和 Blob 导出分别拆解为独立的小粒度函数，保持执行期重放合并语义不变。
 * 模块边界：通过 GlossaryStoreCore 的 persist/selectLibrary 端口读写状态，不直接操作底层配置存储或导入弹窗状态。
 */
import {ElMessageBox} from 'element-plus';
import {getCurrentScope, nextTick, onScopeDispose} from 'vue';
import {config} from '@/src/services/config/store';
import {
    GLOSSARY_LIMITS,
    cleanGlossaryText,
    createGlossaryEntry,
    createGlossaryLibrary,
    exportGlossary,
    glossarySourcesOverlap,
    normalizeGlossaryLanguage,
    type GlossaryEntry,
    type GlossaryImportFormat,
    type GlossaryLibrary,
} from '@/src/core/glossary';
import {addBuiltinGlossary, BUILTIN_GLOSSARIES} from '@/src/core/glossary/builtins';
import {parseGlossaryDomainsInput, withCurrentLanguageOption} from './glossaryViewModel';
import {
    GlossarySaveValidationError,
    type GlossaryStoreCore,
    type MetadataTextField,
} from './glossaryStoreTypes';

async function confirmDeletion(core: GlossaryStoreCore, name: string): Promise<boolean> {
    try {
        await ElMessageBox.confirm(core.t('glossary.deleteConfirm', {name}), core.t('glossary.delete'), {
            confirmButtonText: core.t('glossary.delete'),
            cancelButtonText: core.t('common.cancel'),
            type: 'warning',
        });
        return true;
    } catch {
        return false;
    }
}

async function addLibraryAction(core: GlossaryStoreCore): Promise<{id: string; revision: number} | undefined> {
    if (core.busy.value || !core.ready.value) return;
    const base = core.t('glossary.newName');
    const targetLanguage = normalizeGlossaryLanguage(config.to);
    const revision = core.lifecycle.getSelectionRevision();
    let createdId = '';
    const success = await core.persist(current => {
        if (current.length >= GLOSSARY_LIMITS.libraries) throw new GlossarySaveValidationError(core.t('glossary.capacity'));
        const library = createGlossaryLibrary(current);
        let name = base;
        let suffix = 2;
        while (current.some(item => item.name === name)) name = `${base} ${suffix++}`;
        library.name = name;
        library.targetLanguage = targetLanguage;
        createdId = library.id;
        return {glossaryLibraries: [...current, library]};
    });
    if (success && !core.lifecycle.isDisposed() && revision === core.lifecycle.getSelectionRevision()
        && core.libraries.value.some(item => item.id === createdId)) {
        core.activeTab.value = 'libraries';
        core.selectLibrary(createdId);
        core.settingsOpen.value = true;
        const selectedRevision = core.lifecycle.getSelectionRevision();
        await nextTick();
        if (!core.lifecycle.isDisposed() && core.lifecycle.getSelectionRevision() === selectedRevision
            && core.selectedId.value === createdId) {
            if (core.active.value) {
                core.nameInput.value?.focus();
                core.nameInput.value?.select();
            }
            return {id: createdId, revision: selectedRevision};
        }
    }
}

async function addBuiltinAction(core: GlossaryStoreCore, id: string): Promise<void> {
    if (core.busy.value || !core.ready.value) return;
    const preset = BUILTIN_GLOSSARIES.find(item => item.id === id);
    if (!preset) return;
    const name = core.t(preset.nameKey);
    const revision = core.lifecycle.getSelectionRevision();
    let resolvedId = '';
    let existed = false;
    const success = await core.persist(current => {
        const result = addBuiltinGlossary(id, current, name);
        if (result.status === 'capacity') throw new GlossarySaveValidationError(core.t('glossary.capacity'));
        const resolved = result as Extract<typeof result, {library: GlossaryLibrary}>;
        resolvedId = resolved.library.id;
        existed = resolved.status === 'existing';
        return resolved.status === 'added' ? {glossaryLibraries: resolved.libraries} : null;
    });
    if (success && !core.lifecycle.isDisposed() && revision === core.lifecycle.getSelectionRevision()
        && core.libraries.value.some(item => item.id === resolvedId)) {
        core.selectLibrary(resolvedId);
        if (existed) core.activeTab.value = 'libraries';
    }
}

async function editEntryAction(core: GlossaryStoreCore, entry?: GlossaryEntry): Promise<GlossaryEntry | undefined> {
    if (core.lifecycle.isDisposed()) return;
    const libraryId = core.selectedId.value;
    const revision = core.lifecycle.getSelectionRevision();
    const previousDraft = core.entryDraft.value;
    if (entry && core.entryDraft.value?.id === entry.id) {
        if (core.active.value) core.sourceInput.value?.focus();
        return core.entryDraft.value;
    }
    if (core.entryDirty.value && core.entryDraft.value?.id !== entry?.id) {
        try {
            await ElMessageBox.confirm(core.t('glossary.discardDraft'), core.t('glossary.edit'), {
                confirmButtonText: core.t('common.confirm'),
                cancelButtonText: core.t('common.cancel'),
            });
        } catch {
            return;
        }
    }
    if (core.lifecycle.isDisposed() || core.selectedId.value !== libraryId
        || core.lifecycle.getSelectionRevision() !== revision || core.entryDraft.value !== previousDraft) return;
    core.entryDraft.value = entry ? {...entry} : createGlossaryEntry(core.selected.value?.entries || []);
    const draft = core.entryDraft.value;
    if (entry) core.entryDraftOrigins.set(libraryId, entry.id);
    else core.entryDraftOrigins.delete(libraryId);
    await nextTick();
    if (!core.lifecycle.isDisposed() && core.selectedId.value === libraryId
        && core.lifecycle.getSelectionRevision() === revision && core.entryDraft.value === draft) {
        if (core.active.value) core.sourceInput.value?.focus();
        return draft;
    }
}

/** 首次添加自动准备词库，用户无需先理解或命名词库；保留原有启停选择。 */
async function startEntryAction(core: GlossaryStoreCore, source = ''): Promise<void> {
    if (core.lifecycle.isDisposed() || !core.ready.value || core.busy.value) return;
    core.activeTab.value = 'libraries';
    if (!core.selected.value) {
        const created = await addLibraryAction(core);
        if (!created || core.selectedId.value !== created.id || core.lifecycle.getSelectionRevision() !== created.revision) return;
    }
    if (core.lifecycle.isDisposed() || !core.selected.value || core.error.value) return;
    const libraryId = core.selectedId.value;
    const revision = core.lifecycle.getSelectionRevision();
    core.settingsOpen.value = false;
    core.previewOpen.value = false;
    const previous = core.entryDraft.value;
    const draft = await editEntryAction(core);
    if (core.lifecycle.isDisposed() || core.selectedId.value !== libraryId || core.lifecycle.getSelectionRevision() !== revision
        || !draft || core.entryDraft.value !== draft || draft === previous) return;
    if (cleanGlossaryText(source).length <= GLOSSARY_LIMITS.termLength) draft.source = cleanGlossaryText(source);
    await nextTick();
    if (!core.lifecycle.isDisposed() && core.active.value && core.selectedId.value === libraryId
        && core.lifecycle.getSelectionRevision() === revision && core.entryDraft.value === draft) {
        core.sourceInput.value?.scrollIntoView?.({block: 'nearest'});
        core.sourceInput.value?.focus();
    }
}

async function saveEntryAction(core: GlossaryStoreCore): Promise<void> {
    const library = core.selected.value;
    const draft = core.entryDraft.value;
    if (!library || !draft || core.busy.value) return;
    const submittedDraft = {...draft};
    const source = cleanGlossaryText(submittedDraft.source);
    if (!source) { core.error.value = core.t('glossary.sourceRequired'); return; }
    if (core.duplicateEntry.value) { core.error.value = core.t('glossary.duplicateHelp'); return; }
    const entry = {...submittedDraft, source, target: cleanGlossaryText(submittedDraft.target)};
    const editing = core.entryDraftOrigins.get(library.id) === entry.id;
    // 队列执行时合并最新词条列表，避免旧快照覆盖同时到达的修改或让已删除的词条复活。
    const success = await core.persist(currentLibraries => {
        const current = currentLibraries.find(item => item.id === library.id);
        if (!current || (editing && !current.entries.some(item => item.id === entry.id))) {
            throw new GlossarySaveValidationError(core.t('glossary.entryChanged'));
        }
        if (current.entries.some(item => (!editing || item.id !== entry.id) && glossarySourcesOverlap(item, entry))) {
            throw new GlossarySaveValidationError(core.t('glossary.duplicateHelp'));
        }
        if (!editing && current.entries.some(item => item.id === entry.id)) entry.id = createGlossaryEntry(current.entries).id;
        const entries = editing
            ? current.entries.map(item => item.id === entry.id ? entry : item)
            : [...current.entries, entry];
        const nextTotal = currentLibraries.reduce(
            (total, item) => total + (item.id === library.id ? entries.length : item.entries.length), 0,
        );
        if (entries.length > GLOSSARY_LIMITS.entriesPerLibrary || nextTotal > GLOSSARY_LIMITS.totalEntries) {
            throw new GlossarySaveValidationError(core.t('glossary.capacity'));
        }
        return {glossaryLibraries: currentLibraries.map(item => item.id === library.id ? {...item, entries} : item)};
    });
    if (core.lifecycle.isDisposed() || !success) return;
    draft.id = entry.id;
    // 保存成功但仍继续输入时，下一次保存必须更新同一词条。
    if (core.entryDraft.value === draft || core.entryDrafts.get(library.id) === draft) {
        core.entryDraftOrigins.set(library.id, entry.id);
    }
    if (draft.source === submittedDraft.source
        && draft.target === submittedDraft.target
        && draft.caseSensitive === submittedDraft.caseSensitive) {
        if (core.entryDraft.value === draft || core.entryDrafts.get(library.id) === draft) core.entryDraftOrigins.delete(library.id);
        if (core.entryDraft.value === draft) core.entryDraft.value = null;
        if (core.entryDrafts.get(library.id) === draft) core.entryDrafts.delete(library.id);
    }
}

const EXPORT_URL_REVOKE_DELAY_MS = 60_000;

function revokeObjectUrlNow(url: string): void {
    try { URL.revokeObjectURL(url); } catch { /* 浏览器清理失败不覆盖导出结果。 */ }
}

function downloadLibraryAction(core: GlossaryStoreCore, pendingRevokes: Map<string, ReturnType<typeof setTimeout>>): void {
    if (!core.selected.value) return;
    const format = core.exportFormat.value.toLowerCase() as GlossaryImportFormat;
    const mime = format === 'json'
        ? 'application/json'
        : format === 'tsv'
            ? 'text/tab-separated-values'
            : format === 'tbx'
                ? 'application/x-tbx+xml'
                : 'text/csv';
    const revision = core.lifecycle.nextExportRevision();
    core.exportError.value = false;
    let url: string | undefined;
    let succeeded = false;
    try {
        url = URL.createObjectURL(new Blob([exportGlossary(core.selected.value, format)], {type: `${mime};charset=utf-8`}));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${core.selected.value.name.replace(/[\\/:*?"<>|]/gu, '_')}.${format}`;
        anchor.click();
        succeeded = true;
    } catch {
        if (!core.lifecycle.isDisposed() && core.active.value && revision === core.lifecycle.getExportRevision()) {
            core.exportError.value = true;
        }
    } finally {
        if (url) {
            if (succeeded) {
                const targetUrl = url;
                const timer = setTimeout(() => {
                    pendingRevokes.delete(targetUrl);
                    revokeObjectUrlNow(targetUrl);
                }, EXPORT_URL_REVOKE_DELAY_MS);
                pendingRevokes.set(targetUrl, timer);
            } else {
                revokeObjectUrlNow(url);
            }
        }
    }
}

function createMetadataActions(core: GlossaryStoreCore) {
    const patchLibrary = async (patch: Partial<GlossaryLibrary>): Promise<boolean> => {
        if (!core.selected.value) return false;
        const libraryId = core.selectedId.value;
        return core.persist(current => current.some(item => item.id === libraryId)
            ? {glossaryLibraries: current.map(item => item.id === libraryId ? {...item, ...patch} : item)} : null);
    };
    const editMetadata = (field: MetadataTextField, event: Event): void => {
        if (!core.selected.value) return;
        core.metadataDrafts.value[field] = {
            libraryId: core.selectedId.value,
            value: (event.target as HTMLInputElement | HTMLTextAreaElement).value,
        };
    };
    const saveMetadata = async (field: MetadataTextField, patch: Partial<GlossaryLibrary>): Promise<void> => {
        const draft = core.metadataDrafts.value[field];
        if (!draft || draft.libraryId !== core.selectedId.value) return;
        // 输入即归本地草稿所有，但仍只在 change 时保存；旧回执不能覆盖继续输入的值。
        await patchLibrary(patch);
        if (!core.lifecycle.isDisposed() && core.metadataDrafts.value[field] === draft) delete core.metadataDrafts.value[field];
    };
    const updateName = (event: Event): void => {
        editMetadata('name', event);
        const name = (event.target as HTMLInputElement).value.trim();
        if (!name) { core.error.value = core.t('glossary.nameRequired'); core.viewRevision.value++; return; }
        void saveMetadata('name', {name});
    };
    const updateDomains = (event: Event): void => {
        editMetadata('domains', event);
        const parsed = parseGlossaryDomainsInput((event.target as HTMLTextAreaElement).value);
        if (!parsed.ok) { core.error.value = core.t('glossary.invalidDomains'); return; }
        void saveMetadata('domains', {domains: parsed.domains});
    };
    const metadataValue = (field: MetadataTextField): string => {
        const draft = core.metadataDrafts.value[field];
        if (draft?.libraryId === core.selectedId.value) return draft.value;
        return field === 'name' ? core.selected.value?.name || '' : core.selected.value?.domains.join('\n') || '';
    };
    return {
        patchLibrary, editMetadata, saveMetadata, updateName, updateDomains, metadataValue,
        updateLanguage: (field: 'sourceLanguage' | 'targetLanguage', value: string): void => { void patchLibrary({[field]: value}); },
        languageOptions: (current: string) => withCurrentLanguageOption(core.baseLanguageOptions.value, current),
    };
}

export function createGlossaryMutations(core: GlossaryStoreCore) {
    const metadata = createMetadataActions(core);
    const pendingRevokes = new Map<string, ReturnType<typeof setTimeout>>();
    const clearPendingRevokes = (): void => {
        for (const [url, timer] of pendingRevokes) {
            clearTimeout(timer);
            revokeObjectUrlNow(url);
        }
        pendingRevokes.clear();
    };
    if (getCurrentScope()) onScopeDispose(clearPendingRevokes);
    const moveLibrary = (id: string, direction: number): void => {
        if (core.busy.value || !core.ready.value || (direction !== -1 && direction !== 1)
            || !core.libraries.value.some(item => item.id === id)) return;
        void core.persist(current => {
            const index = current.findIndex(item => item.id === id);
            const destination = index + direction;
            if (index < 0 || destination < 0 || destination >= current.length) return null;
            const next = [...current];
            [next[index], next[destination]] = [next[destination], next[index]];
            return {glossaryLibraries: next};
        });
    };
    const deleteLibrary = async (): Promise<void> => {
        const library = core.selected.value;
        if (library && await confirmDeletion(core, library.name)) {
            const success = await core.persist(current => current.some(item => item.id === library.id)
                ? {glossaryLibraries: current.filter(item => item.id !== library.id)} : null);
            if (success && !core.lifecycle.isDisposed()) core.settingsOpen.value = false;
        }
    };
    const deleteEntry = async (entry: GlossaryEntry): Promise<void> => {
        const libraryId = core.selected.value?.id;
        if (libraryId && await confirmDeletion(core, entry.source)) {
            await core.persist(current => current.some(
                library => library.id === libraryId && library.entries.some(item => item.id === entry.id),
            ) ? {
                glossaryLibraries: current.map(library => library.id === libraryId
                    ? {...library, entries: library.entries.filter(item => item.id !== entry.id)}
                    : library),
            } : null);
        }
    };
    return {
        ...metadata,
        setEnabled: (value: boolean): void => { void core.persist({glossaryEnabled: value}); },
        showBuiltins: (): void => { core.previewOpen.value = false; core.activeTab.value = 'builtins'; },
        startEntry: (source = '') => startEntryAction(core, source),
        addLibrary: () => addLibraryAction(core),
        addBuiltin: (id: string) => addBuiltinAction(core, id),
        moveLibrary,
        deleteLibrary,
        editEntry: (entry?: GlossaryEntry) => editEntryAction(core, entry),
        cancelEntry: (): void => {
            core.entryDrafts.delete(core.selectedId.value);
            core.entryDraftOrigins.delete(core.selectedId.value);
            core.entryDraft.value = null;
        },
        saveEntry: () => saveEntryAction(core),
        deleteEntry,
        downloadLibrary: () => downloadLibraryAction(core, pendingRevokes),
    };
}
