/**
 * @file src/shared/function/guards.ts
 * 文件职责：提供跨模块共享的基础对象类型守卫与未知异常文本提取函数，消除各层重复实现的细碎判定逻辑。
 * 主要内容：提供排除 null 与数组的通用键值对象守卫 `isRecord`、仅接受普通原型对象的 `isPlainRecord`，以及统一提取异常消息的 `getErrorMessage`。
 * 模块边界：位于 src/shared 零业务依赖基础层，只操作通用运行时值，不读取配置、浏览器 API、DOM 或翻译领域类型。
 */

/** 判断未知值是否为非空、非数组的键值对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 判断未知值是否为原型为 Object.prototype 或 null 的纯普通对象。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/** 从未知异常值中提取可读错误消息字符串。 */
export function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
