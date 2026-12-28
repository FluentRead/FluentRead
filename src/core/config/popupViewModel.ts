/**
 * @file src/core/config/popupViewModel.ts
 * 文件职责：定义 Popup 零后台唤醒首屏消费的严格非敏感视图模型协议（PopupViewModelV1）、结构校验、字段级补丁差量与外部同步合并纯函数。
 * 主要内容：声明 `fr_popup_vm_v1` 存储键、`popupBootstrap` 回退消息类型与仅含展示/交互标量的视图模型结构，显式拦截任何凭据、请求头、请求体或计数幂等日志字段；提供零依赖深拷贝、补丁差量计算、受 pendingFields 保护的外部合并与快捷方案热键冲突判定。
 * 模块边界：本模块属于纯 core 原语层，不导入完整 Config 模型、normalizeConfig、凭据模块或浏览器运行期 API，供 cs-ui-primitives、Popup 与后台镜像共同复用。
 */

import type {InterfaceFont, InterfaceSkin, InterfaceSkinMode, PopupInlineToolId, PopupModuleId, PopupQuickFeatureId} from './interfaceAppearance';
import type {UiLanguage} from '../i18n/language';
import {canonicalizeHotkey} from '../hotkey';

export const POPUP_VIEW_MODEL_STORAGE_KEY = 'fr_popup_vm_v1' as const;
export const POPUP_BOOTSTRAP_MESSAGE_TYPE = 'popupBootstrap' as const;
export const POPUP_PERSIST_MESSAGE = 'persistConfig' as const;
export const POPUP_PERSIST_BATCH_MESSAGE = 'persistConfigBatch' as const;

export type PopupQuickAction = 'hover' | 'full-page' | 'section';

export interface PopupQuickTranslationProfileSummary {
    id: string;
    enabled: boolean;
    action: PopupQuickAction;
    hotkey: string;
    service: string;
    model: string;
    serviceAvailable: boolean;
}

export interface PopupInterfaceVisibility {
    popupQuickFeatures: boolean;
    popupSiteRule: boolean;
    popupFooter: boolean;
}

export interface PopupViewModelV1 {
    v: 1;
    extVersion: string;
    configRev: number;
    on: boolean;
    uiLanguage: UiLanguage;
    uiLanguageSetupCompleted: boolean;
    theme: 'auto' | 'light' | 'dark';
    interfaceSkin: InterfaceSkin;
    interfaceSkinMode: InterfaceSkinMode;
    interfaceFont: InterfaceFont;
    animations: boolean;
    popupModuleOrder: PopupModuleId[];
    popupQuickFeatureOrder: PopupQuickFeatureId[];
    popupQuickFeatureVisibility: Record<PopupQuickFeatureId, boolean>;
    popupInlineToolVisibility: Record<PopupInlineToolId, boolean>;
    interfaceVisibility: PopupInterfaceVisibility;
    from: string;
    to: string;
    service: string;
    display: number;
    style: number;
    styleLabel: string;
    count: number;
    autoTranslate: boolean;
    browserDefaultTranslationFont: boolean;
    translationSidepanelScope: 'tab' | 'window';
    alwaysTranslateDomains: string[];
    disabledExtensionDomains: string[];
    translationOnlyDomains: string[];
    hotkey: string;
    customHotkey: string;
    hoverShortcutBeforeDisable: string;
    floatingBallHotkey: string;
    customFloatingBallHotkey: string;
    sectionTranslationHotkeyEnabled: boolean;
    sectionTranslationHotkey: string;
    customSectionTranslationHotkey: string;
    selectionTranslatorMode: 'disabled' | 'bilingual' | 'translation-only';
    selectionTranslatorModeBeforeDisable: 'bilingual' | 'translation-only';
    disableSelectionTranslator: boolean;
    selectionTranslatorTrigger: string;
    selectionTriggerLabel: string;
    disableImageTranslator: boolean;
    selectionAreaEnabled: boolean;
    selectionAreaHotkey: string;
    customSelectionAreaHotkey: string;
    freeTranslationOrder: string[];
    assignedProviders: string[];
    serviceLabels: Record<string, string>;
    customProviderNames: Record<string, string>;
    providerSummaryModel: string;
    credentialWarning: string;
    apiKeyCheckRevision: string;
    quickTranslationProfiles: PopupQuickTranslationProfileSummary[];
}

export const POPUP_PATCHABLE_FIELDS = [
    'on',
    'uiLanguage',
    'uiLanguageSetupCompleted',
    'theme',
    'interfaceSkin',
    'interfaceSkinMode',
    'interfaceFont',
    'animations',
    'from',
    'to',
    'display',
    'autoTranslate',
    'browserDefaultTranslationFont',
    'alwaysTranslateDomains',
    'disabledExtensionDomains',
    'hotkey',
    'hoverShortcutBeforeDisable',
    'selectionTranslatorMode',
    'selectionTranslatorModeBeforeDisable',
    'disableSelectionTranslator',
    'disableImageTranslator',
    'selectionAreaEnabled',
] as const;

export type PopupPatchableField = (typeof POPUP_PATCHABLE_FIELDS)[number];

/** 严格白名单：仅允许 PopupViewModelV1 声明的非敏感键，任何凭据、密钥、请求头或未知字段一律拒收。 */
let allowedPopupVmKeysCache: ReadonlySet<string> | undefined;
function getAllowedPopupVmKeys(): ReadonlySet<string> {
    return (allowedPopupVmKeysCache ??= new Set(Object.keys(createDefaultPopupViewModel())));
}

const DEFAULT_POPUP_MODULE_ORDER: readonly PopupModuleId[] = [
    'translation',
    'siteRule',
    'quickFeatures',
    'footer',
];

const DEFAULT_POPUP_QUICK_FEATURE_ORDER: readonly PopupQuickFeatureId[] = [
    'hover',
    'selection',
    'appearance',
    'image',
    'document',
];

const DEFAULT_POPUP_QUICK_FEATURE_VISIBILITY: Readonly<Record<PopupQuickFeatureId, boolean>> = {
    hover: true,
    selection: true,
    appearance: true,
    image: true,
    document: true,
};

const DEFAULT_POPUP_INLINE_TOOL_VISIBILITY: Readonly<Record<PopupInlineToolId, boolean>> = {
    highlight: true,
    pageFont: true,
    displayMode: true,
};

export function createDefaultPopupViewModel(extVersion = ''): PopupViewModelV1 {
    return {
        v: 1,
        extVersion,
        configRev: 0,
        on: true,
        uiLanguage: 'zh-CN',
        uiLanguageSetupCompleted: false,
        theme: 'auto',
        interfaceSkin: 'default',
        interfaceSkinMode: 'fixed',
        interfaceFont: 'system',
        animations: true,
        popupModuleOrder: [...DEFAULT_POPUP_MODULE_ORDER],
        popupQuickFeatureOrder: [...DEFAULT_POPUP_QUICK_FEATURE_ORDER],
        popupQuickFeatureVisibility: {...DEFAULT_POPUP_QUICK_FEATURE_VISIBILITY},
        popupInlineToolVisibility: {...DEFAULT_POPUP_INLINE_TOOL_VISIBILITY},
        interfaceVisibility: {
            popupQuickFeatures: true,
            popupSiteRule: true,
            popupFooter: true,
        },
        from: 'auto',
        to: 'zh-Hans',
        service: 'microsoft',
        display: 1,
        style: 0,
        styleLabel: '默认样式',
        count: 0,
        autoTranslate: false,
        browserDefaultTranslationFont: false,
        translationSidepanelScope: 'tab',
        alwaysTranslateDomains: [],
        disabledExtensionDomains: [],
        translationOnlyDomains: [],
        hotkey: 'Control',
        customHotkey: '',
        hoverShortcutBeforeDisable: 'Control',
        floatingBallHotkey: 'Alt+T',
        customFloatingBallHotkey: '',
        sectionTranslationHotkeyEnabled: false,
        sectionTranslationHotkey: 'Alt+S',
        customSectionTranslationHotkey: '',
        selectionTranslatorMode: 'bilingual',
        selectionTranslatorModeBeforeDisable: 'bilingual',
        disableSelectionTranslator: false,
        selectionTranslatorTrigger: 'icon',
        selectionTriggerLabel: '显示图标',
        disableImageTranslator: false,
        selectionAreaEnabled: false,
        selectionAreaHotkey: 'Alt+A',
        customSelectionAreaHotkey: '',
        freeTranslationOrder: [],
        assignedProviders: ['microsoft'],
        serviceLabels: {microsoft: '微软翻译'},
        customProviderNames: {},
        providerSummaryModel: '',
        credentialWarning: '',
        apiKeyCheckRevision: '',
        quickTranslationProfiles: [],
    };
}

export function clonePopupViewModel(vm: PopupViewModelV1): PopupViewModelV1 {
    return {
        ...vm,
        popupModuleOrder: [...vm.popupModuleOrder],
        popupQuickFeatureOrder: [...vm.popupQuickFeatureOrder],
        popupQuickFeatureVisibility: {...vm.popupQuickFeatureVisibility},
        popupInlineToolVisibility: {...vm.popupInlineToolVisibility},
        interfaceVisibility: {...vm.interfaceVisibility},
        alwaysTranslateDomains: [...vm.alwaysTranslateDomains],
        disabledExtensionDomains: [...vm.disabledExtensionDomains],
        translationOnlyDomains: [...vm.translationOnlyDomains],
        freeTranslationOrder: [...vm.freeTranslationOrder],
        assignedProviders: [...vm.assignedProviders],
        serviceLabels: {...vm.serviceLabels},
        customProviderNames: {...vm.customProviderNames},
        quickTranslationProfiles: vm.quickTranslationProfiles.map(profile => ({...profile})),
    };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
    if (!isPlainRecord(value)) return false;
    return Object.values(value).every(item => typeof item === 'string');
}

function isValidQuickProfile(value: unknown): value is PopupQuickTranslationProfileSummary {
    if (!isPlainRecord(value)) return false;
    return typeof value.id === 'string'
        && typeof value.enabled === 'boolean'
        && (value.action === 'hover' || value.action === 'full-page' || value.action === 'section')
        && typeof value.hotkey === 'string'
        && typeof value.service === 'string'
        && typeof value.model === 'string'
        && typeof value.serviceAvailable === 'boolean';
}

export function isValidPopupViewModel(value: unknown, expectedExtVersion?: string): value is PopupViewModelV1 {
    if (!isPlainRecord(value)) return false;
    const allowedKeys = getAllowedPopupVmKeys();
    for (const key of Object.keys(value)) {
        if (!allowedKeys.has(key)) return false;
    }
    if (value.v !== 1) return false;
    if (typeof value.extVersion !== 'string') return false;
    if (expectedExtVersion !== undefined && value.extVersion !== expectedExtVersion) return false;
    if (typeof value.configRev !== 'number' || !Number.isFinite(value.configRev) || value.configRev < 0) return false;
    if (typeof value.on !== 'boolean'
        || typeof value.uiLanguage !== 'string'
        || typeof value.uiLanguageSetupCompleted !== 'boolean'
        || (value.theme !== 'auto' && value.theme !== 'light' && value.theme !== 'dark')
        || typeof value.interfaceSkin !== 'string'
        || typeof value.interfaceSkinMode !== 'string'
        || typeof value.interfaceFont !== 'string'
        || typeof value.animations !== 'boolean'
        || typeof value.from !== 'string'
        || typeof value.to !== 'string'
        || typeof value.service !== 'string'
        || typeof value.display !== 'number'
        || typeof value.style !== 'number'
        || typeof value.styleLabel !== 'string'
        || typeof value.count !== 'number'
        || typeof value.autoTranslate !== 'boolean'
        || typeof value.browserDefaultTranslationFont !== 'boolean'
        || (value.translationSidepanelScope !== 'tab' && value.translationSidepanelScope !== 'window')
        || typeof value.hotkey !== 'string'
        || typeof value.customHotkey !== 'string'
        || typeof value.hoverShortcutBeforeDisable !== 'string'
        || typeof value.floatingBallHotkey !== 'string'
        || typeof value.customFloatingBallHotkey !== 'string'
        || typeof value.sectionTranslationHotkeyEnabled !== 'boolean'
        || typeof value.sectionTranslationHotkey !== 'string'
        || typeof value.customSectionTranslationHotkey !== 'string'
        || (value.selectionTranslatorMode !== 'disabled' && value.selectionTranslatorMode !== 'bilingual' && value.selectionTranslatorMode !== 'translation-only')
        || (value.selectionTranslatorModeBeforeDisable !== 'bilingual' && value.selectionTranslatorModeBeforeDisable !== 'translation-only')
        || typeof value.disableSelectionTranslator !== 'boolean'
        || typeof value.selectionTranslatorTrigger !== 'string'
        || typeof value.selectionTriggerLabel !== 'string'
        || typeof value.disableImageTranslator !== 'boolean'
        || typeof value.selectionAreaEnabled !== 'boolean'
        || typeof value.selectionAreaHotkey !== 'string'
        || typeof value.customSelectionAreaHotkey !== 'string'
        || typeof value.providerSummaryModel !== 'string'
        || typeof value.credentialWarning !== 'string'
        || typeof value.apiKeyCheckRevision !== 'string') {
        return false;
    }
    if (!isStringArray(value.popupModuleOrder)
        || !isStringArray(value.popupQuickFeatureOrder)
        || !isPlainRecord(value.popupQuickFeatureVisibility)
        || !isPlainRecord(value.popupInlineToolVisibility)
        || typeof value.popupInlineToolVisibility.highlight !== 'boolean'
        || typeof value.popupInlineToolVisibility.pageFont !== 'boolean'
        || typeof value.popupInlineToolVisibility.displayMode !== 'boolean'
        || !isPlainRecord(value.interfaceVisibility)
        || typeof value.interfaceVisibility.popupQuickFeatures !== 'boolean'
        || typeof value.interfaceVisibility.popupSiteRule !== 'boolean'
        || typeof value.interfaceVisibility.popupFooter !== 'boolean'
        || !isStringArray(value.alwaysTranslateDomains)
        || !isStringArray(value.disabledExtensionDomains)
        || !isStringArray(value.translationOnlyDomains)
        || !isStringArray(value.freeTranslationOrder)
        || !isStringArray(value.assignedProviders)
        || !isStringRecord(value.serviceLabels)
        || !isStringRecord(value.customProviderNames)
        || !Array.isArray(value.quickTranslationProfiles)
        || !value.quickTranslationProfiles.every(isValidQuickProfile)) {
        return false;
    }
    return true;
}

function popupFieldEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((item, index) => Object.is(item, right[index]));
    }
    return false;
}

function clonePatchValue(value: unknown): unknown {
    return Array.isArray(value) ? [...value] : value;
}

export interface PopupPatchDiff {
    changes: Record<string, unknown>;
    expected: Record<string, unknown>;
}

/** 仅提取 Popup 可写字段的真实差量与期望基线，避免把派生只读字段或未改动字段发往后台。 */
export function diffPopupPatch(
    baseline: PopupViewModelV1,
    draft: Partial<PopupViewModelV1>,
): PopupPatchDiff | null {
    const changes: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    let changed = false;
    for (const field of POPUP_PATCHABLE_FIELDS) {
        if (!(field in draft)) continue;
        const nextValue = draft[field];
        if (nextValue === undefined) continue;
        const prevValue = baseline[field];
        if (popupFieldEqual(prevValue, nextValue)) continue;
        changes[field] = clonePatchValue(nextValue);
        expected[field] = clonePatchValue(prevValue);
        changed = true;
    }
    return changed ? {changes, expected} : null;
}

export function applyPopupPatchToViewModel(
    vm: PopupViewModelV1,
    patch: Record<string, unknown>,
): PopupViewModelV1 {
    const next = clonePopupViewModel(vm);
    const target = next as unknown as Record<string, unknown>;
    for (const field of POPUP_PATCHABLE_FIELDS) {
        if (field in patch && patch[field] !== undefined) {
            target[field] = clonePatchValue(patch[field]);
        }
    }
    return next;
}

/**
 * 合并来自 storage.onChanged 的外部视图模型：
 * 拒绝旧 configRev，并保留当前本地仍在途待确认的字段归属，避免旧回声覆盖同 tick 用户编辑。
 */
export function mergeExternalPopupViewModel(
    current: PopupViewModelV1,
    incoming: PopupViewModelV1,
    pendingFields: ReadonlySet<string>,
): PopupViewModelV1 | null {
    if (incoming.configRev < current.configRev) return null;
    const merged = clonePopupViewModel(incoming);
    if (pendingFields.size === 0) return merged;
    const target = merged as unknown as Record<string, unknown>;
    const source = current as unknown as Record<string, unknown>;
    for (const field of POPUP_PATCHABLE_FIELDS) {
        if (pendingFields.has(field)) {
            target[field] = clonePatchValue(source[field]);
        }
    }
    return merged;
}

export function popupQuickActionKey(action: PopupQuickAction): 'hover' | 'fullPage' | 'section' {
    return action === 'full-page' ? 'fullPage' : action;
}

export function findPopupQuickHotkeyConflict(
    profiles: readonly PopupQuickTranslationProfileSummary[],
    hotkey: string,
): PopupQuickTranslationProfileSummary | undefined {
    const canonical = canonicalizeHotkey(hotkey);
    if (!canonical || canonical === 'none') return undefined;
    return profiles.find(profile => profile.enabled && canonicalizeHotkey(profile.hotkey) === canonical);
}
