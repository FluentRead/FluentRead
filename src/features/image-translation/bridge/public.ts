/**
 * @file src/features/image-translation/bridge/public.ts
 * 文件职责：为悬浮球与内容组合根提供图片翻译/漫画模式的极轻公共桥接，避免在未启用图片翻译或非漫画页冷启动时解析整套图片覆盖层、画布与 OCR 运行时。
 * 主要内容：提供纯配置/URL 判定（isMangaReaderPage / isImageTranslatorNeeded）与进程内状态订阅/动作分发槽位（subscribeMangaTranslation / subscribeMangaReading / openMangaEntry / openMangaReading），由实际加载的 image-translation 运行时按需接入真实源。
 * 模块边界：仅依赖纯配置规则与类型契约，不导入 Vue、Shadow UI、Canvas、CSS 或 image-translation/content/runtime。
 */
import {resolveMangaSite} from '@/src/core/config/manga';
import {config} from '@/src/services/config/store';
import type {MangaTranslationStatus} from '../content/mangaSession';

export type {MangaTranslationStatus};

export interface MangaEntryPorts {
    startAreaTranslation?: () => boolean | Promise<boolean>;
    onPeekOriginal?: (peeking: boolean) => void;
}

const DEFAULT_MANGA_STATUS: MangaTranslationStatus = {
    available: false,
    active: false,
    pending: false,
    errors: 0,
};

let latestStatus: MangaTranslationStatus = {...DEFAULT_MANGA_STATUS};
const statusListeners = new Set<(status: MangaTranslationStatus) => void>();
let disconnectStatusSource: (() => void) | null = null;

let readingOpen = false;
const readingListeners = new Set<(open: boolean) => void>();

interface MangaEntryOpeners {
    readonly openEntry: () => boolean;
    readonly openReading: (event: MouseEvent, toggle?: boolean) => boolean;
}

let activeOpeners: MangaEntryOpeners | null = null;

export function isMangaReaderPage(href = typeof location === 'undefined' ? '' : location.href): boolean {
    return Boolean(resolveMangaSite(href, config.imageTranslationMangaSites));
}

export function isImageTranslatorNeeded(): boolean {
    return config.on && (!config.disableImageTranslator || (config.imageTranslationMangaEnabled && isMangaReaderPage()));
}

function notifyStatusListeners(status: MangaTranslationStatus): void {
    latestStatus = {...status};
    for (const listener of Array.from(statusListeners)) {
        if (!statusListeners.has(listener)) continue;
        try {
            listener({...latestStatus});
        } catch {
            // 单个订阅者失败不能阻断悬浮球与漫画入口状态同步。
        }
    }
}

export function subscribeMangaTranslation(listener: (status: MangaTranslationStatus) => void): () => void {
    statusListeners.add(listener);
    try {
        listener({...latestStatus});
    } catch {
        // 首次同步异常不应阻断订阅登记。
    }
    return () => {
        statusListeners.delete(listener);
    };
}

/** 由按需加载的 image-translation 运行时接入真实状态流，供所有桥接订阅者复用。 */
export function connectMangaTranslationSource(
    subscribe: (listener: (status: MangaTranslationStatus) => void) => () => void,
): () => void {
    disconnectStatusSource?.();
    const stop = subscribe((status) => notifyStatusListeners(status));
    disconnectStatusSource = stop;
    return () => {
        if (disconnectStatusSource !== stop) return;
        disconnectStatusSource = null;
        stop();
    };
}

export function publishMangaReadingState(open: boolean): void {
    if (readingOpen === open) return;
    readingOpen = open;
    for (const listener of Array.from(readingListeners)) {
        if (!readingListeners.has(listener)) continue;
        try {
            listener(open);
        } catch {
            // 订阅者异常不影响阅读面板切换。
        }
    }
}

export function subscribeMangaReading(listener: (open: boolean) => void): () => void {
    readingListeners.add(listener);
    try {
        listener(readingOpen);
    } catch {
        // 不影响其他订阅者。
    }
    return () => {
        readingListeners.delete(listener);
    };
}

export function registerMangaEntryOpeners(openers: MangaEntryOpeners | null): void {
    activeOpeners = openers;
}

export function openMangaEntry(): boolean {
    return activeOpeners ? activeOpeners.openEntry() : false;
}

export function openMangaReading(event: MouseEvent, toggle = true): boolean {
    return activeOpeners ? activeOpeners.openReading(event, toggle) : false;
}
