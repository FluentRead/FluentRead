/**
 * @file src/app/content/lazyImageTranslation.ts
 * 文件职责：为内容脚本组合根提供图片翻译与漫画入口的按需动态加载包装，避免默认关闭图片翻译的普通网页在冷启动期解析 170 KB+ 图片运行时与样式。
 * 主要内容：同步复用 bridge/public 的站点与开关判定，仅在开启图片翻译、进入漫画页或收到右键译图命令时动态导入 image-translation/public 并接入桥接状态流，使用代次守卫防止卸载后的迟到挂载。
 * 模块边界：仅协调模块按需加载与生命周期转发，不实现图片扫描、OCR、漫画会话或 UI 挂载；油猴构建直接短路扩展专属动态导入。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {
    connectMangaTranslationSource,
    isImageTranslatorNeeded,
    isMangaReaderPage,
    type MangaEntryPorts,
} from '@/src/features/image-translation/bridge/public';

export {isImageTranslatorNeeded, isMangaReaderPage};

type ImageTranslationPublic = typeof import('@/src/features/image-translation/public');

let loadedModule: ImageTranslationPublic | null = null;
let loadingPromise: Promise<ImageTranslationPublic> | null = null;
let imageLoadGeneration = 0;
let unmountGeneration = 0;
let mangaLoadGeneration = 0;
let pendingContextImage: WeakRef<HTMLImageElement> | null = null;
let pendingContextSource: string | null = null;
let removePendingContextListener: (() => void) | null = null;

function pendingImageSourceKey(image: HTMLImageElement): string {
    return `${image.currentSrc || image.src}:${image.naturalWidth}x${image.naturalHeight}`;
}

function findPendingContextImage(event: MouseEvent): HTMLImageElement | null {
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('[data-fluent-read-ui], [role="dialog"]')) return null;
    if (target instanceof HTMLImageElement) return target;
    if (typeof document.elementsFromPoint === 'function' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
            if (element.matches?.('[data-fluent-read-ui], [role="dialog"]')) break;
            if (element instanceof HTMLImageElement) return element;
        }
    }
    return null;
}

function handlePendingContextMenu(event: MouseEvent): void {
    if (!event.isTrusted) return;
    const image = findPendingContextImage(event);
    if (image) {
        pendingContextImage = new WeakRef(image);
        pendingContextSource = pendingImageSourceKey(image);
    } else {
        pendingContextImage = null;
        pendingContextSource = null;
    }
}

function clearPendingContextListener(): void {
    removePendingContextListener?.();
    removePendingContextListener = null;
}

function ensurePendingContextListener(): void {
    if (removePendingContextListener || typeof document === 'undefined') return;
    document.addEventListener('contextmenu', handlePendingContextMenu, true);
    removePendingContextListener = () => document.removeEventListener('contextmenu', handlePendingContextMenu, true);
}

function takePendingContextImage(): HTMLImageElement | null {
    const candidate = pendingContextImage?.deref() ?? null;
    const expectedSource = pendingContextSource;
    pendingContextImage = null;
    pendingContextSource = null;
    if (!candidate || !candidate.isConnected || pendingImageSourceKey(candidate) !== expectedSource) return null;
    return candidate;
}

async function loadImageTranslationModule(): Promise<ImageTranslationPublic> {
    if (loadedModule) return loadedModule;
    if (!loadingPromise) {
        loadingPromise = import('@/src/features/image-translation/public').then((mod) => {
            loadedModule = mod;
            connectMangaTranslationSource(mod.subscribeMangaTranslation);
            return mod;
        }).finally(() => {
            loadingPromise = null;
        });
    }
    return loadingPromise;
}

export function isImageTranslatorMounted(): boolean {
    return loadedModule?.isImageTranslatorMounted() === true;
}

export async function mountImageTranslator(): Promise<void> {
    if (import.meta.env.BROWSER === 'userscript') return;
    const generation = ++imageLoadGeneration;
    if (!loadedModule) ensurePendingContextListener();
    let mod: ImageTranslationPublic;
    try {
        mod = await loadImageTranslationModule();
    } catch (error) {
        if (generation === imageLoadGeneration) clearPendingContextListener();
        throw error;
    }
    if (generation !== imageLoadGeneration) return;
    clearPendingContextListener();
    mod.mountImageTranslator();
}

export function unmountImageTranslator(): void {
    imageLoadGeneration += 1;
    unmountGeneration += 1;
    clearPendingContextListener();
    pendingContextImage = null;
    pendingContextSource = null;
    loadedModule?.unmountImageTranslator();
}

export async function mountMangaEntry(ctx: ContentScriptContext, ports?: MangaEntryPorts): Promise<void> {
    if (import.meta.env.BROWSER === 'userscript') return;
    const generation = ++mangaLoadGeneration;
    const mod = await loadImageTranslationModule();
    if (generation !== mangaLoadGeneration || ctx.isInvalid) return;
    await mod.mountMangaEntry(ctx, ports);
}

export function unmountMangaEntry(): void {
    mangaLoadGeneration += 1;
    loadedModule?.unmountMangaEntry();
}

export function setMangaPeekOriginal(peeking: boolean): void {
    loadedModule?.setMangaPeekOriginal(peeking);
}

export function toggleContextMenuImage(srcUrl?: unknown): boolean | Promise<boolean> {
    if (import.meta.env.BROWSER === 'userscript') return false;
    const fallbackTarget = takePendingContextImage();
    if (loadedModule && loadedModule.isImageTranslatorMounted()) {
        return fallbackTarget
            ? loadedModule.toggleContextMenuImage(srcUrl, fallbackTarget)
            : loadedModule.toggleContextMenuImage(srcUrl);
    }
    const epoch = unmountGeneration;
    return loadImageTranslationModule().then((mod) => {
        if (epoch !== unmountGeneration) return false;
        if (!mod.isImageTranslatorMounted() && isImageTranslatorNeeded()) {
            clearPendingContextListener();
            mod.mountImageTranslator();
        }
        return fallbackTarget
            ? mod.toggleContextMenuImage(srcUrl, fallbackTarget)
            : mod.toggleContextMenuImage(srcUrl);
    });
}
