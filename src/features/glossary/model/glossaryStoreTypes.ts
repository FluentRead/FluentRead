/**
 * @file src/features/glossary/model/glossaryStoreTypes.ts
 * 文件职责：定义个人术语库设置页状态机、持久化队列与增删改/导入子模块之间共享的类型契约、校验异常类及快照提取函数。
 * 主要内容：导出 GlossaryWorkspaceTab、MetadataTextField、GlossarySnapshot、GlossaryPatch、GlossarySaveValidationError、GLOSSARY_ENTRY_PAGE_SIZE、glossarySnapshot 与 GlossaryStoreCore 上下文接口。
 * 模块边界：仅声明共享契约与纯函数，不创建 Vue 响应式引用也不触碰配置存储或浏览器 API；由 useGlossaryStore.ts、useGlossaryMutations.ts 与 useGlossaryImport.ts 共用。
 */
import type {ComputedRef, Ref, ShallowRef} from 'vue';
import type {UiLanguage} from '@/src/core/i18n';
import type {config} from '@/src/services/config/store';
import type {GlossaryEntry, GlossaryLibrary} from '@/src/core/glossary';

export type GlossaryWorkspaceTab = 'libraries' | 'builtins';
export type MetadataTextField = 'name' | 'domains';
export type GlossarySnapshot = Pick<typeof config, 'glossaryLibraries' | 'glossaryEnabled'>;
export type GlossaryPatch = {glossaryLibraries?: GlossaryLibrary[]; glossaryEnabled?: boolean};

export const GLOSSARY_ENTRY_PAGE_SIZE = 30;

export class GlossarySaveValidationError extends Error {}

export function glossarySnapshot(next: GlossarySnapshot): GlossarySnapshot {
    return {glossaryLibraries: next.glossaryLibraries, glossaryEnabled: next.glossaryEnabled};
}

export interface GlossaryStoreLifecycle {
    isDisposed: () => boolean;
    getSelectionRevision: () => number;
    bumpSelectionRevision: () => number;
    getFileReadGeneration: () => number;
    bumpFileReadGeneration: () => number;
    nextExportRevision: () => number;
    getExportRevision: () => number;
}

export interface GlossaryStoreCore {
    t: (key: string, params?: Record<string, string | number>) => string;
    language: Readonly<Ref<UiLanguage>>;
    active: ComputedRef<boolean>;
    activeTab: Ref<GlossaryWorkspaceTab>;
    libraries: Ref<GlossaryLibrary[]>;
    enabled: Ref<boolean>;
    previewOpen: Ref<boolean>;
    settingsOpen: Ref<boolean>;
    priorityOpen: Ref<boolean>;
    sourceInput: Ref<HTMLInputElement | undefined>;
    nameInput: Ref<HTMLInputElement | undefined>;
    entryDrafts: Map<string, GlossaryEntry>;
    entryDraftOrigins: Map<string, string>;
    selectedId: Ref<string>;
    ready: Ref<boolean>;
    busy: Ref<boolean>;
    saved: Ref<boolean>;
    error: Ref<string>;
    exportError: Ref<boolean>;
    viewRevision: Ref<number>;
    query: Ref<string>;
    entryPage: Ref<number>;
    entryDraft: Ref<GlossaryEntry | null>;
    metadataDrafts: Ref<Partial<Record<MetadataTextField, {libraryId: string; value: string}>>>;
    hasMetadataDraft: ComputedRef<boolean>;
    exportFormat: Ref<string>;
    latestConfig: ShallowRef<GlossarySnapshot>;
    totalEntries: ComputedRef<number>;
    atLibraryLimit: ComputedRef<boolean>;
    selected: ComputedRef<GlossaryLibrary | undefined>;
    atEntryLimit: ComputedRef<boolean>;
    searchActive: ComputedRef<boolean>;
    searchTexts: ComputedRef<string[]>;
    filteredEntries: ComputedRef<GlossaryEntry[]>;
    visibleEntries: ComputedRef<GlossaryEntry[]>;
    duplicateEntry: ComputedRef<GlossaryEntry | null | undefined>;
    entryDirty: ComputedRef<boolean>;
    baseLanguageOptions: ComputedRef<{value: string; label: string}[]>;
    lifecycle: GlossaryStoreLifecycle;
    hydrate: (next?: GlossarySnapshot) => void;
    persist: (
        patch: {glossaryEnabled: boolean} | ((current: readonly GlossaryLibrary[]) => GlossaryPatch | null),
    ) => Promise<boolean>;
    selectLibrary: (id: string) => void;
}
