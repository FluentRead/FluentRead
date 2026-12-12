/**
 * @file src/features/glossary/model/useGlossaryImport.ts
 * 文件职责：管理个人术语库导入弹窗的双草稿状态（文件/粘贴）、异步文件编码解码竞态防护、容量校验与批量确认写入流程。
 * 主要内容：导出 createGlossaryImportState；维护 importOpen/importMethod/importText/importFormat/importPreview/canImport 等响应式状态，并封装 readImportFile 与 confirmImport 的异步取消和失败回显逻辑。
 * 模块边界：依赖 GlossaryStoreCore 提供的 hydrate、persist、selectLibrary 与生命周期代次，不直接操作浏览器存储或渲染弹窗 DOM。
 */
import {computed, ref, watch, type ComputedRef, type Ref} from 'vue';
import {
    GLOSSARY_LIMITS,
    createGlossaryLibrary,
    decodeGlossaryText,
    normalizeGlossaryLibraries,
    parseGlossaryImport,
    type GlossaryImportFormat,
} from '@/src/core/glossary';
import {GlossarySaveValidationError, type GlossaryStoreCore} from './glossaryStoreTypes';

interface ImportInternalRefs {
    importOpen: Ref<boolean>;
    importMethod: Ref<'file' | 'text'>;
    importFileName: Ref<string>;
    readingImportFile: Ref<boolean>;
    importDrafts: Ref<{file: string; text: string}>;
    importFormats: Ref<Record<'file' | 'text', GlossaryImportFormat>>;
    importText: Ref<string>;
    importFormat: Ref<GlossaryImportFormat>;
    acceptWarnings: Ref<boolean>;
    fileError: Ref<string>;
    importSaveError: Ref<string>;
    importPreview: ComputedRef<ReturnType<typeof parseGlossaryImport>>;
    canImport: ComputedRef<boolean>;
    getImportRevision: () => number;
}

async function handleReadImportFile(
    core: GlossaryStoreCore,
    refs: ImportInternalRefs,
    event: Event,
): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const generation = core.lifecycle.bumpFileReadGeneration();
    refs.importText.value = '';
    refs.fileError.value = '';
    refs.importFileName.value = '';
    refs.readingImportFile.value = false;
    if (file.size > GLOSSARY_LIMITS.importBytes) {
        refs.fileError.value = core.t('glossary.fileTooLarge');
        input.value = '';
        return;
    }
    const lowerName = file.name.toLowerCase();
    refs.importFormat.value = lowerName.endsWith('.json')
        ? 'json'
        : lowerName.endsWith('.tsv')
            ? 'tsv'
            : lowerName.endsWith('.tbx') || lowerName.endsWith('.xml')
                ? 'tbx'
                : 'csv';
    refs.importFileName.value = file.name;
    refs.readingImportFile.value = true;
    let text: string | null = null;
    try {
        // 字节读取才能识别 Excel 的 UTF-16/GB18030 文件；旧运行时没有 arrayBuffer 时保留 UTF-8 兜底。
        text = typeof file.arrayBuffer === 'function'
            ? decodeGlossaryText(await file.arrayBuffer()) : await file.text();
    } catch {
        if (!core.lifecycle.isDisposed() && refs.importOpen.value && generation === core.lifecycle.getFileReadGeneration()) {
            refs.fileError.value = core.t('glossary.fileFailed');
        }
    }
    if (!core.lifecycle.isDisposed() && generation === core.lifecycle.getFileReadGeneration()) {
        if (text !== null && refs.importOpen.value) {
            refs.importText.value = text;
        }
        input.value = '';
        refs.readingImportFile.value = false;
    }
}

async function handleConfirmImport(core: GlossaryStoreCore, refs: ImportInternalRefs): Promise<void> {
    if (!core.lifecycle.isDisposed()) core.hydrate();
    if (!refs.canImport.value || core.busy.value) return;
    const importedLibraries = normalizeGlossaryLibraries(refs.importPreview.value.libraries);
    refs.importSaveError.value = '';
    const revision = refs.getImportRevision();
    const selectedRevision = core.lifecycle.getSelectionRevision();
    let firstId = '';
    const success = await core.persist(current => {
        if (current.length + importedLibraries.length > GLOSSARY_LIMITS.libraries
            || [...current, ...importedLibraries].reduce((total, library) => total + library.entries.length, 0) > GLOSSARY_LIMITS.totalEntries) {
            throw new GlossarySaveValidationError(core.t('glossary.capacity'));
        }
        const next = [...current];
        for (const imported of importedLibraries) {
            const library = {...imported, id: createGlossaryLibrary(next).id};
            firstId ||= library.id;
            next.push(library);
        }
        return {glossaryLibraries: next};
    });
    if (!success && !core.lifecycle.isDisposed() && revision === refs.getImportRevision()) {
        refs.importSaveError.value = core.error.value;
    }
    if (success && !core.lifecycle.isDisposed() && revision === refs.getImportRevision()) {
        core.activeTab.value = 'libraries';
        if (selectedRevision === core.lifecycle.getSelectionRevision() && core.libraries.value.some(item => item.id === firstId)) {
            core.selectLibrary(firstId);
        }
        refs.importOpen.value = false;
    }
}

export function createGlossaryImportState(core: GlossaryStoreCore) {
    const importOpen = ref(false);
    const importMethod = ref<'file' | 'text'>('file');
    const importFileName = ref('');
    const readingImportFile = ref(false);
    const importDrafts = ref({file: '', text: ''});
    const importFormats = ref<Record<'file' | 'text', GlossaryImportFormat>>({file: 'csv', text: 'csv'});
    const importText = computed({
        get: () => importDrafts.value[importMethod.value],
        set: value => { importDrafts.value[importMethod.value] = value; },
    });
    const importFormat = computed({
        get: () => importFormats.value[importMethod.value],
        set: value => { importFormats.value[importMethod.value] = value; },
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
        if (core.libraries.value.length + importPreview.value.libraries.length > GLOSSARY_LIMITS.libraries
            || core.totalEntries.value + importPreview.value.acceptedEntries > GLOSSARY_LIMITS.totalEntries) {
            result.push(core.t('glossary.capacity'));
        }
        return result;
    });
    const canImport = computed(() => Boolean(importText.value.trim())
        && !fileError.value && !importErrors.value.length && importPreview.value.acceptedEntries > 0
        && (!importPreview.value.warnings.length || acceptWarnings.value));
    watch([importText, importFormat], () => { acceptWarnings.value = false; }, {flush: 'sync'});
    watch(importOpen, () => { core.lifecycle.bumpFileReadGeneration(); });

    const refs: ImportInternalRefs = {
        importOpen, importMethod, importFileName, readingImportFile, importDrafts, importFormats,
        importText, importFormat, acceptWarnings, fileError, importSaveError, importPreview, canImport,
        getImportRevision: () => importRevision,
    };
    const invalidateFileRead = (): void => {
        core.lifecycle.bumpFileReadGeneration();
        fileError.value = '';
        readingImportFile.value = false;
    };
    const changeImportMethod = (method: 'file' | 'text'): void => {
        if (method === importMethod.value || core.busy.value) return;
        if (readingImportFile.value) importFileName.value = '';
        invalidateFileRead();
        importMethod.value = method;
        acceptWarnings.value = false;
    };
    const openImport = (): void => {
        invalidateFileRead();
        importDrafts.value = {file: '', text: ''};
        importFileName.value = '';
        importMethod.value = 'file';
        acceptWarnings.value = false;
        importOpen.value = true;
    };
    return {
        importOpen, importMethod, importFileName, readingImportFile, importText, importFormat,
        acceptWarnings, fileError, importSaveError, importPreview, importSample, importErrors, canImport,
        invalidateFileRead, changeImportMethod, openImport,
        readImportFile: (event: Event) => handleReadImportFile(core, refs, event),
        confirmImport: () => handleConfirmImport(core, refs),
    };
}
