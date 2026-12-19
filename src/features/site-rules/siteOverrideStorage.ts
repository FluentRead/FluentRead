/**
 * @file src/features/site-rules/siteOverrideStorage.ts
 * 文件职责：把按站点/路径覆盖持久化到 browser.storage.local 的独立命名空间键，不触碰全局配置模型。
 * 主要内容：读取时对存储载荷做规范化（丢弃非法模式与字段），写入时空集合直接删除键；提供串行化的读-改-写更新入口，避免设置面板与拾取器并发保存时互相覆盖，并在写入前把与全局默认相同的字段压缩回继承状态。
 * 模块边界：只访问传入的存储区域（默认 browser.storage.local），不监听变更、不解析当前页面也不应用覆盖；覆盖解析与压缩算法位于 core/site-rules/siteOverrides。
 */

import {
    normalizeSiteOverrideStore,
    setSiteOverride,
    type SiteOverrideDefaults,
    type SiteOverrideInput,
    type SiteOverrideStore,
} from '@/src/core/site-rules/siteOverrides';

export const SITE_OVERRIDES_STORAGE_KEY = 'fluentread.siteOverrides.v1';

export interface SiteOverrideStorageArea {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
}

let queue: Promise<unknown> = Promise.resolve();

/** 读取并规范化已保存的站点覆盖；缺失或损坏的载荷得到空集合。 */
export async function loadSiteOverrides(area: SiteOverrideStorageArea = browser.storage.local): Promise<SiteOverrideStore> {
    const stored = await area.get(SITE_OVERRIDES_STORAGE_KEY);
    return normalizeSiteOverrideStore(stored[SITE_OVERRIDES_STORAGE_KEY]);
}

/** 保存站点覆盖；空集合删除存储键，避免遗留空载荷。 */
export async function saveSiteOverrides(
    store: SiteOverrideStore,
    area: SiteOverrideStorageArea = browser.storage.local,
): Promise<void> {
    if (Object.keys(store).length === 0) await area.remove(SITE_OVERRIDES_STORAGE_KEY);
    else await area.set({[SITE_OVERRIDES_STORAGE_KEY]: store});
}

/**
 * 串行化的读-改-写：写入某模式的覆盖（压缩后为空则移除），返回保存后的完整集合。
 * 前一次更新失败不会阻塞后续更新。
 */
export function updateSiteOverride(
    pattern: string,
    override: SiteOverrideInput,
    defaults: SiteOverrideDefaults = {},
    area: SiteOverrideStorageArea = browser.storage.local,
): Promise<SiteOverrideStore> {
    const run = async (): Promise<SiteOverrideStore> => {
        const next = setSiteOverride(await loadSiteOverrides(area), pattern, override, defaults);
        await saveSiteOverrides(next, area);
        return next;
    };
    const result = queue.then(run);
    queue = result.catch(() => undefined);
    return result;
}
