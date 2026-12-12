/**
 * @file src/core/stats/sanitize.ts
 * 文件职责：为统计事件、筛选参数和消息校验提供共享的纯输入白名单与边界检查函数。
 * 主要内容：提供普通对象判断、NFC 标识清洗、非负有限数/安全整数/有界整数/枚举成员/HTTP 状态码与事件主键校验，以及稳定的本地事件 ID 生成。
 * 模块边界：本文件只做确定性的输入校验与字符串清洗，不访问浏览器 API、存储或翻译业务配置。
 */

export const STATS_MAX_IDENTIFIER_LENGTH = 200 as const;
export const STATS_MAX_TIMESTAMP = 8_640_000_000_000_000 as const;

let generatedEventSequence = 0;

/** 仅接受普通对象（拒绝 null、数组和自定义原型对象）。 */
export {isPlainRecord} from '@/src/shared/function/guards';

/** 按白名单清洗标识文本：移除控制字符、折叠空白并截断到安全长度。 */
export function normalizeIdentifier(value: unknown, label: string, allowEmpty = false): string {
    if (typeof value !== 'string') throw new TypeError(`${label} 必须是字符串`);
    const normalized = value
        .normalize('NFC')
        .replace(/[\u0000-\u001F\u007F]/gu, '')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, STATS_MAX_IDENTIFIER_LENGTH);
    if (!normalized && !allowEmpty) throw new TypeError(`${label} 不能为空`);
    return normalized;
}

/** 可选标识：undefined 返回 undefined，否则按非空标识校验。 */
export function optionalIdentifier(value: unknown, label: string, allowEmpty = false): string | undefined {
    if (value === undefined) return undefined;
    return normalizeIdentifier(value, label, allowEmpty);
}

/** 校验非负有限数字，可指定上限。 */
export function assertFiniteNonNegative(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) {
        throw new TypeError(`${label} 必须是非负有限数字`);
    }
    return value;
}

/** 校验非负安全整数。 */
export function assertSafeCount(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`${label} 必须是非负安全整数`);
    }
    return value;
}

/** 可选非负安全整数：undefined 返回 undefined。 */
export function optionalSafeCount(value: unknown, label: string): number | undefined {
    if (value === undefined) return undefined;
    return assertSafeCount(value, label);
}

/** 校验并回退有界整数（常用于分页 offset/limit）。 */
export function boundedInteger(
    value: unknown,
    fallback: number,
    minimum: number,
    maximum: number,
    label: string,
): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
        throw new TypeError(`${label} 必须是 ${minimum}-${maximum} 的整数`);
    }
    return value;
}

/** 校验字符串枚举成员。 */
export function assertMember<T extends string>(value: unknown, values: readonly T[], label: string): T {
    if (typeof value !== 'string' || !values.includes(value as T)) {
        throw new TypeError(`${label} 无效`);
    }
    return value as T;
}

/** 可选字符串枚举成员。 */
export function optionalMember<T extends string>(value: unknown, values: readonly T[], label: string): T | undefined {
    if (value === undefined) return undefined;
    return assertMember(value, values, label);
}

/** 校验可选 HTTP 状态码（100–599）。 */
export function optionalHttpStatusCode(value: unknown, label: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 599) {
        throw new TypeError(`${label} 必须是有效 HTTP 状态码`);
    }
    return value;
}

/** 生成用于本地去重和分页排序的唯一事件 ID。 */
export function createStatsEventId(prefix: string): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    generatedEventSequence = (generatedEventSequence + 1) % Number.MAX_SAFE_INTEGER;
    return `${prefix}-${Date.now().toString(36)}-${generatedEventSequence.toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 校验严格格式的事件 ID（允许省略时自动生成）。 */
export function normalizeStrictEventId(value: unknown, prefix: string, label: string): string {
    if (value === undefined) return createStatsEventId(prefix);
    if (typeof value !== 'string') throw new TypeError(`${label} 必须是字符串`);
    const id = value.trim();
    if (!id || id.length > STATS_MAX_IDENTIFIER_LENGTH || !/^[A-Za-z0-9._:-]+$/u.test(id)) {
        throw new TypeError(`${label} 格式无效`);
    }
    return id;
}

export const STATS_LOCALE_COLLATOR = new Intl.Collator();

/** 合并日桶与小时桶的 `[serviceId, model]` 复合键并去重。 */
export function mergeServiceModelDimensionKeys(
    dailyKeys: readonly unknown[],
    hourlyKeys: readonly unknown[],
): Array<{serviceId: string; model: string}> {
    const seen = new Set<string>();
    const pairs: Array<{serviceId: string; model: string}> = [];
    for (const [serviceId, model] of [...dailyKeys, ...hourlyKeys] as Array<[string, string]>) {
        const id = `${serviceId}\u0000${model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        pairs.push({serviceId, model});
    }
    return pairs;
}

/** 按稳定本地字典序整理服务与模型筛选维度列表。 */
export function finalizeServiceModelDimensions(
    modelsByService: Map<string, Set<string>>,
): Array<{serviceId: string; models: string[]}> {
    return [...modelsByService]
        .map(([serviceId, models]) => ({
            serviceId,
            models: [...models].sort(STATS_LOCALE_COLLATOR.compare),
        }))
        .sort((left, right) => STATS_LOCALE_COLLATOR.compare(left.serviceId, right.serviceId));
}
