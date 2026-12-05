/**
 * @file src/core/context-menu/presentation.ts
 * 文件职责：把右键菜单的状态描述渲染成用户读得懂的本地化标题，按动作状态与可选快捷键生成简洁文案。
 * 主要内容：区分分组、翻译、翻译中停止、显示原文、打开 PDF 阅读器及网站开关状态，仅在支持且启用快捷键提示时拼接快捷键，不追加品牌前缀或目标语言。 可核对的公开符号包括 ContextMenuTitleContext、renderContextMenuTitle。
 * 模块边界：本文件只做纯文案拼装，不读取存储、不操作标签页，也不决定菜单是否创建；结构与可见性由 domain.ts 推导，菜单生命周期由 app/background 负责。
 */

import type {
    ContextMenuActionId,
    ContextMenuItemPresentation,
    ContextMenuTitleState,
} from './domain';
import {translate, type UiLanguage} from '@/src/core/i18n';

export interface ContextMenuTitleContext {
    readonly language: UiLanguage;
    /** 旧调用兼容字段，动作标题不追加目标语言。 */
    readonly targetLanguage: string;
    /** 全文翻译快捷键的紧凑显示名；为空时不展示快捷键。 */
    readonly shortcut: string;
}

const TRANSLATE_ACTION_KEYS: Readonly<Record<ContextMenuActionId, string>> = {
    translateSelection: 'contextMenu.translateSelection',
    translatePage: 'contextMenu.translatePage',
    translateArea: 'contextMenu.translateArea',
    translateImage: 'contextMenu.translateImage',
    toggleSite: 'contextMenu.disableSite',
};

const STATE_KEYS: Readonly<Record<Exclude<ContextMenuTitleState, 'translate'>, string>> = {
    group: 'contextMenu.groupPlain',
    siteDisabled: 'contextMenu.groupDisabled',
    translating: 'contextMenu.stopTranslating',
    restore: 'contextMenu.restorePage',
    openPdf: 'contextMenu.translatePdf',
    disableSite: 'contextMenu.disableSite',
    enableSite: 'contextMenu.enableSite',
};

function baseTitle(presentation: ContextMenuItemPresentation, language: UiLanguage): string {
    const {state} = presentation.title;
    if (state !== 'translate') return translate(STATE_KEYS[state], language);
    return translate(TRANSLATE_ACTION_KEYS[presentation.action ?? 'translatePage'], language);
}

/**
 * 渲染单个菜单项标题。
 *
 * 直达项与子项不追加品牌前缀，扩展身份由图标或父级分组表达；仅按需在动作后附带快捷键。
 */
export function renderContextMenuTitle(
    presentation: ContextMenuItemPresentation,
    context: ContextMenuTitleContext,
): string {
    const title = baseTitle(presentation, context.language);
    const shortcut = context.shortcut.trim();
    if (presentation.title.withShortcut && shortcut) {
        return translate('contextMenu.withShortcut', context.language, {title, shortcut});
    }
    return title;
}
