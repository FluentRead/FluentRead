/**
 * @file integrations/zotero/fontCache.ts
 * 文件职责：为 Zotero 无 CacheStorage 的内容窗口提供 PDF 字体的会话复用与 profile 文件缓存。
 * 主要内容：同时支持窄存储桥接（ZoteroFontStorage）与旧式文件 IO 端口，把固定摘要字体映射为 Cache 的响应端口并移除无效写入权限参数；离线缓存未命中时快速失败；下载、大小限制、摘要校验、损坏修复和取消仍由共享字体加载器处理，已验证字节只以副本交给调用方。
 * 模块边界：不访问 Zotero 全局、文献内容或凭据；宿主显式注入窄存储或文件 API，缓存不可用时仍可使用经过校验的会话字体。
 */
import {sha256} from '@noble/hashes/sha256';
import {asArrayBufferBytes} from '../../src/shared/function/arrayBufferBytes';
import {createPdfReadingFontLoader, PDF_READING_FONT_BYTES, PDF_READING_FONT_CACHE_KEY,
    PDF_READING_FONT_SHA256} from '../../src/features/document-translation/services/pdfReadingFont';

import type {ZoteroFontStorage} from './contracts';

export type ZoteroFontLoader = (signal?: AbortSignal) => Promise<Uint8Array>;

export interface ZoteroFontIO {
    read(path: string, options?: Record<string, unknown>): Promise<Uint8Array>;
    write(path: string, bytes: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
    exists(path: string): Promise<boolean>;
    makeDirectory(path: string, options?: Record<string, unknown>): Promise<unknown>;
    remove(path: string, options?: Record<string, unknown>): Promise<unknown>;
    /** 原生 IOUtils.write 没有权限选项；传入原生 API 时通过此端口收紧最终文件权限。 */
    setPermissions?(path: string, permissions: number): Promise<unknown>;
}

export type ZoteroFontCacheOptions =
    | {storage: ZoteroFontStorage; fetch?: typeof globalThis.fetch}
    | {io: ZoteroFontIO; directory: string; join?: (...parts: string[]) => string; fetch?: typeof globalThis.fetch};

/** 优先使用 WebCrypto，在受限 Zotero 内容帧回退到纯 JS SHA-256，确保字体校验稳定成功。 */
export async function zoteroSha256Digest(data: ArrayBuffer): Promise<ArrayBuffer> {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        try {
            return await crypto.subtle.digest('SHA-256', data);
        } catch { /* fall back to pure-JS sha256 */ }
    }
    const hash = sha256(new Uint8Array(data));
    return asArrayBufferBytes(hash).buffer;
}

/** 只缓存底层完整性校验成功的结果；副本防止 PDF 导出器或调用方修改下一份文档使用的字体。 */
export function memoizeZoteroFontLoader(load: ZoteroFontLoader): ZoteroFontLoader {
    let verified: Uint8Array | undefined;
    return async signal => {
        signal?.throwIfAborted();
        if (!verified) {
            const bytes = await load(signal);
            signal?.throwIfAborted();
            verified = bytes.slice();
        }
        return verified.slice();
    };
}

/** 固定文件名与缓存键均来自共享版本；profile 内的旧字节也必须重新通过共享摘要校验。 */
export function createZoteroFontLoader(options: ZoteroFontCacheOptions): ZoteroFontLoader {
    const matches = (request: RequestInfo | URL) =>
        (typeof request === 'string' ? request : 'url' in request ? request.url : String(request)) === PDF_READING_FONT_CACHE_KEY;

    const cache: Pick<Cache, 'match' | 'put' | 'delete'> = 'storage' in options
        ? {
            async match(request) {
                if (!matches(request)) return undefined;
                const bytes = await options.storage.read(PDF_READING_FONT_BYTES + 1);
                if (!bytes) return undefined;
                return new Response(asArrayBufferBytes(bytes), {headers: {'Content-Type': 'font/woff2'}});
            },
            async put(request, response) {
                if (!matches(request)) return;
                const bytes = new Uint8Array(await response.arrayBuffer());
                await options.storage.write(bytes);
            },
            async delete(request) {
                if (!matches(request)) return false;
                return await options.storage.remove();
            },
        }
        : (() => {
            const {io} = options;
            const separator = options.directory.includes('\\') && !options.directory.includes('/') ? '\\' : '/';
            const directory = options.directory.replace(/[\\/]+$/u, '');
            const fileName = `${PDF_READING_FONT_SHA256}.woff2`;
            const path = options.join ? options.join(directory, fileName) : `${directory}${separator}${fileName}`;
            return {
                async match(request) {
                    if (!matches(request) || !await io.exists(path)) return undefined;
                    // 只多读一个字节就能让共享加载器识别超长文件，避免损坏文件导致无界内存分配。
                    const bytes = await io.read(path, {maxBytes: PDF_READING_FONT_BYTES + 1});
                    return new Response(asArrayBufferBytes(bytes), {headers: {'Content-Type': 'font/woff2'}});
                },
                async put(request, response) {
                    if (!matches(request)) return;
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    await io.makeDirectory(directory, {ignoreExisting: true, permissions: 0o700});
                    await io.setPermissions?.(directory, 0o700);
                    // 多窗口或取消后的迟到写入使用不同临时文件；最终路径始终只发布完整的已校验字体。
                    const tmpPath = `${path}.${crypto.randomUUID()}.tmp`;
                    try {
                        await io.write(path, bytes, {tmpPath, flush: true});
                        await io.setPermissions?.(path, 0o600);
                    } catch (error) {
                        // 原生权限收紧失败时不留下权限不符的缓存；本次已校验字体仍由共享加载器返回。
                        await io.remove(path, {ignoreAbsent: true}).catch(() => undefined);
                        throw error;
                    } finally {await io.remove(tmpPath, {ignoreAbsent: true}).catch(() => undefined);}
                },
                async delete(request) {
                    if (!matches(request) || !await io.exists(path)) return false;
                    await io.remove(path, {ignoreAbsent: true});
                    return true;
                },
            };
        })();

    const baseFetch = options.fetch ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
    const offlineAwareFetch: typeof globalThis.fetch = async (input, init) => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            throw new Error('当前处于离线状态，无法下载 PDF 导出字体');
        }
        return await baseFetch(input, init);
    };

    return memoizeZoteroFontLoader(createPdfReadingFontLoader({
        openCache: async () => cache,
        fetch: offlineAwareFetch,
        digest: zoteroSha256Digest,
    }));
}
