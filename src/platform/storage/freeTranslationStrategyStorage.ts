/**
 * @file src/platform/storage/freeTranslationStrategyStorage.ts
 * 文件职责：持久保存免费翻译线路的合批降级策略与自动重置时间，使重启后继续避开已知不兼容或易超时的合批模式，并在到期后重新探测。
 * 主要内容：提供独立本地存储键与读取、写入端口；userscript 通过现有 WXT 存储别名使用 GM 私有存储。
 * 模块边界：只存固定线路 ID、降级模式、失败次数、原因与时间戳，不存原文、译文、Cookie、用户密钥或个人配置。
 */
import {storage} from '@wxt-dev/storage';
import type {FreeStrategyPersistence} from '@/src/services/translation/freeStrategyMemory';

export const FREE_TRANSLATION_STRATEGY_STORAGE_KEY = 'local:freeTranslationStrategy:v1';
export const freeTranslationStrategyStorage: FreeStrategyPersistence = {
    load: () => storage.getItem(FREE_TRANSLATION_STRATEGY_STORAGE_KEY),
    save: entries => storage.setItem(FREE_TRANSLATION_STRATEGY_STORAGE_KEY, entries),
};
