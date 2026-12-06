/**
 * @file src/features/settings/ui/interfaceFontPreviews.ts
 * 文件职责：在用户打开设置页字体选择面板时，通过多镜像校验缓存按需下载并注册 18 份界面字体预览 WOFF2 子集。
 * 主要内容：锁定已推送提交的 18 份 400/700 字重预览字体字节长度与 SHA-256，使用 `verifiedAssetCache` 下载并持久化至独立缓存后通过 `FontFace` API 注册；离线或单份失败时静默回退系统字体且不阻塞界面，支持并发去重与后续重开补齐。
 * 模块边界：仅服务于设置页字体预览展示，与完整界面字体缓存隔离，不写入配置、不加载或执行任何远程代码。
 */
import {buildGithubAssetMirrorUrls, detectPreferredMirrorLocale} from '@/src/core/assets/mirrors';
import {fetchVerifiedAsset, type VerifiedAssetCacheDependencies, type VerifiedAssetSpec} from '@/src/platform/assets/verifiedAssetCache';

export interface InterfaceFontPreviewAsset {
    readonly asset: string;
    readonly family: string;
    readonly weight: '400' | '700';
    readonly bytes: number;
    readonly sha256: string;
}

export const INTERFACE_FONT_PREVIEW_REPOSITORY = 'FluentRead/FluentRead';
export const INTERFACE_FONT_PREVIEW_REVISION = '2017c16668c7ce427f6ad7289770b48a9949983f';
export const INTERFACE_FONT_PREVIEW_CACHE_NAME = 'fluentread-interface-font-previews-v1';

export const INTERFACE_FONT_PREVIEW_ASSETS: readonly InterfaceFontPreviewAsset[] = [
    {asset: 'Inter-Regular.woff2', family: 'FluentRead Preview Inter', weight: '400', bytes: 8860, sha256: '4c5c0747ef6e5c3f188249aa0d32c07b550ed92a61fb9596fe22a52c9172990a'},
    {asset: 'Inter-Bold.woff2', family: 'FluentRead Preview Inter', weight: '700', bytes: 3356, sha256: '077474a95d243271568437bee7e5fbc455b4b8c1cf7a3160764aef67a1a25382'},
    {asset: 'NotoSansSC-Regular.woff2', family: 'FluentRead Preview Noto Sans SC', weight: '400', bytes: 38048, sha256: 'f5a288e2d03483999a674c0d91a64ae281c7849127f0aa03e1f94c685e6a4aea'},
    {asset: 'NotoSansSC-Bold.woff2', family: 'FluentRead Preview Noto Sans SC', weight: '700', bytes: 11132, sha256: '958d5d063ee26e9a3da2b5b2cda1df91d73626484c6672d50dab286f873df85e'},
    {asset: 'Roboto-Regular.woff2', family: 'FluentRead Preview Roboto', weight: '400', bytes: 12108, sha256: 'e3bbffcbca7578efebd875a1a3c9a7e9d2296585414ce59c45d524f201baf478'},
    {asset: 'Roboto-Bold.woff2', family: 'FluentRead Preview Roboto', weight: '700', bytes: 7620, sha256: 'f549c0a7657da0f4818450df3a07c26c3fd860bdcf8ea776d01632caaa2f3cd4'},
    {asset: 'SourceSans3-Regular.woff2', family: 'FluentRead Preview Source Sans 3', weight: '400', bytes: 8752, sha256: '6c1ba2f33007ed53c8c520c259087470970f4af9691c38f68ee27e52f1a9dcba'},
    {asset: 'SourceSans3-Bold.woff2', family: 'FluentRead Preview Source Sans 3', weight: '700', bytes: 5252, sha256: '217bad6c02c7ada866d4d5ef7716db90dd58730e195f18926cc62228abb43bbc'},
    {asset: 'IBMPlexSans-Regular.woff2', family: 'FluentRead Preview IBM Plex Sans', weight: '400', bytes: 13516, sha256: 'b0d51a4ff8c0e6f38b165deb372036e9730c35884b5e2f48fc0689e0da47186c'},
    {asset: 'IBMPlexSans-Bold.woff2', family: 'FluentRead Preview IBM Plex Sans', weight: '700', bytes: 7420, sha256: '8befbfaa12fc097a7af9e6eb6722fa0979151e88b3fbe0727827379b7d6e60e5'},
    {asset: 'Manrope-Regular.woff2', family: 'FluentRead Preview Manrope', weight: '400', bytes: 8520, sha256: 'f185910069fbcae56708e4bd33f6d0e3f0ab893c07ba7f5a08634cd610edbac8'},
    {asset: 'Manrope-Bold.woff2', family: 'FluentRead Preview Manrope', weight: '700', bytes: 4672, sha256: 'dad916629d00c948c5eab5283e771e5efec894635b27514d1deeb3b4f451bdcb'},
    {asset: 'NunitoSans-Regular.woff2', family: 'FluentRead Preview Nunito Sans', weight: '400', bytes: 7668, sha256: '4b610e08ce6a9186cbca0f024e095cf6036b05160081c28c341d9a8ad65957ae'},
    {asset: 'NunitoSans-Bold.woff2', family: 'FluentRead Preview Nunito Sans', weight: '700', bytes: 4472, sha256: '9832338c7e1b95d9a458b88e620a5c18810940ad6aabfb140fbbc64660f2c9b1'},
    {asset: 'LXGWWenKaiTC-Regular.woff2', family: 'FluentRead Preview LXGW WenKai', weight: '400', bytes: 23464, sha256: '48e4f500ace000e82b10f1557c0f7cadd555bb2a8c3672bccf4e7bdb43b31f04'},
    {asset: 'LXGWWenKaiTC-Bold.woff2', family: 'FluentRead Preview LXGW WenKai', weight: '700', bytes: 9392, sha256: '7a3bf26a505152a6c6be6a52c9ea402a5730dfd170388e49fc7145914c7816de'},
    {asset: 'NotoSerifSC-Regular.woff2', family: 'FluentRead Preview Noto Serif SC', weight: '400', bytes: 27172, sha256: '791564d2be151250fe38998416dc550f515a890b7518337c9f137aeebfcb2a2d'},
    {asset: 'NotoSerifSC-Bold.woff2', family: 'FluentRead Preview Noto Serif SC', weight: '700', bytes: 7596, sha256: 'f378eebd6bb3f6e13e98dbadc08818f69de56995529c6d64a244857462cf04b0'},
];

const PREVIEW_LOAD_CONCURRENCY = 4;
const installedPreviewHashes = new Set<string>();
let activePreviewLoad: Promise<void> | null = null;

export function createInterfaceFontPreviewSpec(
    entry: InterfaceFontPreviewAsset,
    locale = detectPreferredMirrorLocale(),
): VerifiedAssetSpec {
    return {
        id: `interface-font-preview:${entry.asset}`,
        cacheName: INTERFACE_FONT_PREVIEW_CACHE_NAME,
        cacheKey: `https://fluentread.app/__interface_font_previews__/${entry.sha256}`,
        bytes: entry.bytes,
        sha256: entry.sha256,
        contentType: 'font/woff2',
        urls: buildGithubAssetMirrorUrls(
            INTERFACE_FONT_PREVIEW_REPOSITORY,
            INTERFACE_FONT_PREVIEW_REVISION,
            `assets/interface-font-previews/${entry.asset}`,
            locale,
        ),
    };
}

async function installSinglePreview(
    entry: InterfaceFontPreviewAsset,
    deps?: VerifiedAssetCacheDependencies,
): Promise<void> {
    try {
        const bytes = await fetchVerifiedAsset(createInterfaceFontPreviewSpec(entry), deps);
        const face = new FontFace(entry.family, bytes, {
            weight: entry.weight,
            style: 'normal',
            display: 'swap',
        });
        const loaded = await face.load();
        document.fonts.add(loaded);
        installedPreviewHashes.add(entry.sha256);
    } catch {
        // 离线或单份字体不可用时静默回退系统字体，不阻断其余预览加载。
    }
}

/** 按有界并发懒加载并注册尚未安装的设置页预览字库；并发调用共享同一轮任务。 */
export function ensureInterfaceFontPreviewsLoaded(deps?: VerifiedAssetCacheDependencies): Promise<void> {
    if (typeof FontFace !== 'function' || typeof document === 'undefined' || !document.fonts) {
        return Promise.resolve();
    }
    if (activePreviewLoad) return activePreviewLoad;
    const pending = INTERFACE_FONT_PREVIEW_ASSETS.filter(entry => !installedPreviewHashes.has(entry.sha256));
    if (pending.length === 0) return Promise.resolve();

    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < pending.length) {
            const next = pending[cursor++]!;
            await installSinglePreview(next, deps);
        }
    };
    const slots = Math.min(PREVIEW_LOAD_CONCURRENCY, pending.length);
    activePreviewLoad = Promise.all(Array.from({length: slots}, () => worker()))
        .then(() => undefined)
        .finally(() => { activePreviewLoad = null; });
    return activePreviewLoad;
}

/** 仅供测试重置模块级已安装记录。 */
export function resetInterfaceFontPreviewLoaderForTests(): void {
    installedPreviewHashes.clear();
    activePreviewLoad = null;
}
