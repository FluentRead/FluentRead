/**
 * @file src/core/config/freeTranslation.ts
 * 文件职责：定义免费翻译服务组合池、默认智能加速策略及请求预算的合法范围。
 * 主要内容：维护仅直连供应商的默认启用免密钥目录、B站官方固定域名与模型、均衡与顺序模式，规范启用列表、超时及可选邮箱；迁移时移除第三方代理和已退役节点，保留其余明确选择，旧列表无有效节点时恢复当前默认池。
 * 模块边界：本文件只包含纯配置规则，不读取存储、调用供应商或持有请求健康状态；运行时降级由翻译服务编排。
 */

/** official 表示由供应商运营，网页端点不等于有文档或服务保证的公开 API。 */
export const BILIBILI_FREE_TRANSLATION_DOMAIN = 'index-translate.bilibili.com';
export const BILIBILI_FREE_TRANSLATION_MODEL = 'Index-Translate-35B-A3B';

export const FREE_TRANSLATION_PROVIDERS = [
    {id: 'microsoft', label: '微软翻译', description: 'Edge 网页接口，非官方公开 API', official: true, defaultWeight: 5},
    {id: 'bilibiliFree', label: 'B站翻译', description: '官方免费文本 API，Index-Translate-35B-A3B，无需密钥', official: true, defaultWeight: 3},
    {id: 'google', label: '谷歌翻译', description: '网页接口，非官方公开 API', official: true, defaultWeight: 3},
    {id: 'volcengineFree', label: '火山翻译', description: '免密钥网页接口，无需配置火山云账号', official: true, defaultWeight: 3},
    {id: 'alibabaFree', label: '阿里翻译', description: '官方网页接口，无需密钥', official: true, defaultWeight: 3},
    {id: 'youdaoFree', label: '有道网页翻译', description: '免密钥普通文本翻译，与有道智云不同', official: true, defaultWeight: 2},
    {id: 'icibaFree', label: '金山词霸', description: '免密钥网页翻译，自动处理网页签名', official: true, defaultWeight: 2},
    {id: 'laraFree', label: 'Lara', description: '官方网页接口，无需密钥', official: true, defaultWeight: 2},
    {id: 'yandexFree', label: 'Yandex', description: '免密钥网页接口，暂不支持繁体目标语言', official: true, defaultWeight: 1},
    {id: 'myMemory', label: 'MyMemory', description: '官方 API，匿名每天 5,000 字符', official: true, defaultWeight: 1},
    {id: 'so360Free', label: '360 翻译', description: '免密钥网页接口，仅支持中英互译', official: true, defaultWeight: 3},
    {id: 'itranslateFree', label: 'iTranslate', description: '官方网页接口，无需密钥', official: true, defaultWeight: 2},
    {id: 'translateComFree', label: 'Translate.com', description: '官方网页接口，无需密钥', official: true, defaultWeight: 2},
    {id: 'ponsFree', label: 'PONS', description: '官方网页接口，无需密钥', official: true, defaultWeight: 2},
    {id: 'wikimediaMintFree', label: 'Wikimedia MinT', description: '维基媒体官方开放神经翻译，暂不支持繁体目标', official: true, defaultWeight: 2},
    {id: 'iflyrecFree', label: '讯飞听见', description: '免密钥网页接口，支持 11 语种与简体中文互译及原生合批', official: true, defaultWeight: 3},
    {id: 'glosbeFree', label: 'Glosbe', description: '官方网页接口，暂不支持繁体目标', official: true, defaultWeight: 2},
    {id: 'lindatFree', label: 'LINDAT', description: '查理大学官方开放神经翻译，仅支持欧语与印地语，暂无中译', official: true, defaultWeight: 1},
    {id: 'tartuNlpFree', label: 'TartuNLP', description: '塔尔图大学官方开放神经翻译，仅支持欧洲多语，暂无中译', official: true, defaultWeight: 1},
    {id: 'vivaldiFree', label: 'Vivaldi 翻译', description: '实验性免密钥网页接口，支持多语种与原生合批', official: true, defaultWeight: 2},
    {id: 'duckDuckGoFree', label: 'DuckDuckGo', description: '实验性免密钥网页接口，经微软上游提供备用线路', official: true, defaultWeight: 1},
    {id: 'miraiFree', label: 'Mirai 翻译', description: '实验性 NTT 日语网页接口，支持日语多语互译', official: true, defaultWeight: 1},
] as const;

export type FreeTranslationProviderId = typeof FREE_TRANSLATION_PROVIDERS[number]['id'];

export function isFreeTranslationProviderId(value: unknown): value is FreeTranslationProviderId {
    return typeof value === 'string' && FREE_TRANSLATION_PROVIDERS.some(provider => provider.id === value);
}

export type FreeTranslationMode = 'balanced' | 'sequential';
export const DEFAULT_FREE_TRANSLATION_MODE: FreeTranslationMode = 'balanced';
export const DEFAULT_FREE_TRANSLATION_ORDER = FREE_TRANSLATION_PROVIDERS
    .map(provider => provider.id);
export const DEFAULT_FREE_TRANSLATION_TIMEOUT_MS = 5_000;
export const DEFAULT_FREE_TRANSLATION_COOLDOWN_MS = 60_000;
export const FREE_TRANSLATION_TOTAL_TIMEOUT_MS = 20_000;

export function normalizeFreeTranslationMode(value: unknown): FreeTranslationMode {
    return value === 'sequential' ? 'sequential' : DEFAULT_FREE_TRANSLATION_MODE;
}

/** 显式列表只保留用户选中的服务，不能在读取设置时重新启用已停用接口。 */
export function normalizeFreeTranslationOrder(value: unknown): string[] {
    if (!Array.isArray(value)) return [...DEFAULT_FREE_TRANSLATION_ORDER];
    const known = new Set<string>(FREE_TRANSLATION_PROVIDERS.map(item => item.id));
    const order = [...new Set(value.filter((id): id is string => typeof id === 'string' && known.has(id)))];
    return order.length ? order : [...DEFAULT_FREE_TRANSLATION_ORDER];
}

function normalizeDuration(value: unknown, fallback: number, maximum: number): number {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(maximum, Math.max(1_000, Math.floor(value)))
        : fallback;
}

export function normalizeFreeTranslationTimeoutMs(value: unknown): number {
    return normalizeDuration(value, DEFAULT_FREE_TRANSLATION_TIMEOUT_MS, 15_000);
}

export function normalizeFreeTranslationCooldownMs(value: unknown): number {
    return normalizeDuration(value, DEFAULT_FREE_TRANSLATION_COOLDOWN_MS, 300_000);
}

export function normalizeMyMemoryEmail(value: unknown): string {
    if (typeof value !== 'string') return '';
    const email = value.trim();
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : '';
}
