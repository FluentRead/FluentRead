/**
 * @file src/core/config/hotkeyConflicts.ts
 * 文件职责：统一收集并校验 FluentRead 全功能已占用快捷键，供输入框翻译、写作助手与其他快捷键设置页共享同一冲突来源。
 * 主要内容：复用各功能权威快捷键解析器，从 Config 提取鼠标悬浮、全文、划词、两点选取、圈选、段落复制、局部翻译、智能高亮、输入框翻译、视频字幕模式、写作助手、全局命令面板及快捷翻译方案的规范化快捷键，支持大小写无关冲突查询。
 * 模块边界：仅做纯配置与快捷键规范化比较，不读写浏览器存储、不依赖 Vue 或 DOM，也不直接弹窗提示。
 */
import {canonicalizeHotkey, isPointerGestureShortcut, resolveConfiguredHotkey} from '../hotkey';
import {resolveAreaTranslationHotkey} from './areaTranslation';
import {resolveReservedClickSelectionHotkey} from './clickSelection';
import {resolveCommandPaletteHotkey} from './commandPalette';
import {resolveWholePageTranslateHotkey} from './wholePageTranslate';
import {resolveParagraphCopyHotkey} from './paragraphCopy';
import {inputBoxTranslationTriggerHotkey, quickTranslationActionKey, type QuickTranslationAction} from './quickTranslation';
import {resolveSectionTranslationHotkey} from './sectionTranslation';
import {resolveReservedVideoSubtitleModeHotkey} from './videoSubtitleShortcut';
import {resolveWritingHotkey} from './writing';
import type {Config} from './model';

export type HotkeyFeatureId =
    | 'hover'
    | 'fullPage'
    | 'selection'
    | 'clickSelection'
    | 'area'
    | 'paragraphCopy'
    | 'sectionTranslation'
    | 'informationHighlight'
    | 'inputBox'
    | 'videoSubtitleMode'
    | 'writing'
    | 'commandPalette'
    | 'wholePageTranslate'
    | 'quickProfile';

export interface ReservedHotkeyOwner {
    featureId: HotkeyFeatureId;
    hotkey: string;
    labelKey: string;
    profileAction?: QuickTranslationAction;
    profileActionKey?: 'hover' | 'fullPage' | 'section';
}

function normalizeCandidate(value: unknown): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    return isPointerGestureShortcut(trimmed) ? trimmed : canonicalizeHotkey(trimmed);
}

/** 收集配置中除排除项外所有已启用的快捷键占用者。 */
export function collectReservedHotkeyOwners(
    config: Config,
    excludeFeature?: HotkeyFeatureId,
): ReservedHotkeyOwner[] {
    const owners: ReservedHotkeyOwner[] = [];
    const push = (
        featureId: HotkeyFeatureId,
        rawHotkey: string,
        labelKey: string,
        extra?: Pick<ReservedHotkeyOwner, 'profileAction' | 'profileActionKey'>,
    ) => {
        if (featureId === excludeFeature) return;
        const hotkey = normalizeCandidate(rawHotkey);
        if (!hotkey) return;
        owners.push({featureId, hotkey, labelKey, ...extra});
    };

    push('hover', resolveConfiguredHotkey(config.hotkey, config.customHotkey), 'inputWriting.conflicts.hover');
    push('fullPage', resolveConfiguredHotkey(config.floatingBallHotkey, config.customFloatingBallHotkey), 'inputWriting.conflicts.fullPage');

    if (config.disableSelectionTranslator !== true && config.selectionTranslatorMode !== 'disabled') {
        push('selection', resolveConfiguredHotkey(config.selectionTranslatorTrigger, config.customSelectionTranslatorHotkey), 'inputWriting.conflicts.selection');
    }

    push('clickSelection', resolveReservedClickSelectionHotkey(config), 'inputWriting.conflicts.clickSelection');

    if (config.selectionAreaEnabled) {
        push('area', resolveAreaTranslationHotkey(config.selectionAreaHotkey, config.customSelectionAreaHotkey), 'inputWriting.conflicts.area');
    }

    if (config.paragraphCopyEnabled) {
        push('paragraphCopy', resolveParagraphCopyHotkey(config.paragraphCopyHotkey, config.customParagraphCopyHotkey), 'inputWriting.conflicts.paragraphCopy');
    }

    if (config.sectionTranslationHotkeyEnabled) {
        push('sectionTranslation', resolveSectionTranslationHotkey(config.sectionTranslationHotkey, config.customSectionTranslationHotkey), 'inputWriting.conflicts.sectionTranslation');
    }

    if (config.informationHighlight?.hotkeyEnabled === true) {
        push('informationHighlight', config.informationHighlight.hotkey ?? '', 'inputWriting.conflicts.informationHighlight');
    }

    push(
        'inputBox',
        inputBoxTranslationTriggerHotkey(config.inputBoxTranslationTrigger, config.customInputBoxTranslationHotkey),
        'inputWriting.conflicts.inputBox',
    );

    push('videoSubtitleMode', resolveReservedVideoSubtitleModeHotkey(config), 'inputWriting.conflicts.videoSubtitleMode');

    push('writing', resolveWritingHotkey(config.writing), 'inputWriting.conflicts.writing');

    if (config.commandPaletteEnabled) {
        push('commandPalette', resolveCommandPaletteHotkey(config.commandPaletteHotkey, config.customCommandPaletteHotkey), 'inputWriting.conflicts.commandPalette');
    }

    if (config.wholePageTranslateEnabled) {
        push('wholePageTranslate', resolveWholePageTranslateHotkey(config.wholePageTranslateHotkey, config.customWholePageTranslateHotkey), 'wholePageTranslate.conflicts.owner');
    }

    for (const profile of config.quickTranslationProfiles ?? []) {
        if (profile.enabled && profile.hotkey) {
            push('quickProfile', profile.hotkey, 'inputWriting.conflicts.quickProfile', {
                profileAction: profile.action,
                profileActionKey: quickTranslationActionKey(profile.action),
            });
        }
    }

    return owners;
}

/** 查找与候选快捷键冲突的首个已占用功能（大小写无关）；无冲突或候选无效时返回 null。 */
export function findHotkeyConflict(
    config: Config,
    candidateHotkey: unknown,
    excludeFeature?: HotkeyFeatureId,
): ReservedHotkeyOwner | null {
    const candidate = normalizeCandidate(candidateHotkey).toLocaleLowerCase();
    if (!candidate) return null;
    return collectReservedHotkeyOwners(config, excludeFeature).find(
        owner => owner.hotkey.toLocaleLowerCase() === candidate,
    ) ?? null;
}
