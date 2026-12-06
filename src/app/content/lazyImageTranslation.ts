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
let mangaLoadGeneration = 0;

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
    const mod = await loadImageTranslationModule();
    if (generation !== imageLoadGeneration) return;
    mod.mountImageTranslator();
}

export function unmountImageTranslator(): void {
    imageLoadGeneration += 1;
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
    if (loadedModule) return loadedModule.toggleContextMenuImage(srcUrl);
    return loadImageTranslationModule().then((mod) => mod.toggleContextMenuImage(srcUrl));
}
