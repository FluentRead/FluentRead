/**
 * @file src/core/config/model/clone.ts
 *
 * 文件职责：提供配置归一化边界使用的迭代深克隆、安全自有属性检查与字符串/布尔映射规范化纯工具函数。
 * 主要内容：导出 cloneConfigValue、hasOwn、isRecord、isBooleanMapping、configuredString、normalizeStringMapping 与 normalizeStringList；迭代克隆避免深层嵌套栈溢出并保留共享引用、稀疏数组与普通数据原型。
 * 模块边界：本文件为 config/model 内部基础工具模块，零外部运行时依赖，不涉及具体配置字段语义或业务迁移规则。
 */

import type {IMapping} from './types';

export function hasOwn(value: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key);
}

export function isRecord(value: unknown): value is Record<string, string> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
    if (key === '__proto__') {
        Object.defineProperty(target, key, {value, enumerable: true, writable: true, configurable: true});
    } else {
        target[key] = value;
    }
}

export function isBooleanMapping(value: unknown): value is Record<string, boolean> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (typeof record[key] !== 'boolean') return false;
    }
    return true;
}

export function configuredString(mapping: unknown, key: string): string {
    if (!isRecord(mapping)) return '';
    const value = mapping[key];
    return typeof value === 'string' ? value.trim() : '';
}

export function normalizeStringMapping(value: unknown): IMapping {
    if (!isRecord(value)) return {};
    const result: IMapping = {};
    for (const key of Object.keys(value)) {
        const item = value[key];
        if (typeof item === 'string') setOwnProperty(result, key, item);
    }
    return result;
}

export function normalizeStringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (trimmed) seen.add(trimmed);
    }
    return [...seen];
}

export function cloneConfigValue(value: unknown, rootTarget?: Record<string, unknown>): unknown {
    if (value === null || typeof value !== 'object') return value;
    type Container = Record<string, unknown> | unknown[];
    const clones = new WeakMap<object, Container>();
    // 扁平双槽工作栈（[source, target]），避免为每个嵌套对象分配临时包装对象与 Object.keys 数组。
    const pending: Array<object | Container> = [];
    const copy = (item: unknown): unknown => {
        if (item === null || typeof item !== 'object') return item;
        const existing = clones.get(item);
        if (existing) return existing;
        // 与原规则一致：对象落成普通数据对象，数组保留长度和稀疏位置。
        const target: Container = Array.isArray(item) ? new Array(item.length) : {};
        clones.set(item, target);
        pending.push(item, target);
        return target;
    };
    const rootContainer: Container = Array.isArray(value) ? new Array(value.length) : (rootTarget ?? {});
    clones.set(value, rootContainer);
    pending.push(value, rootContainer);
    // 每个对象只展开一次；深层 JSON 不消耗调用栈，循环和共享引用也能终止。
    while (pending.length > 0) {
        const target = pending.pop() as Container;
        const source = pending.pop() as object;
        if (Array.isArray(source)) {
            const targetArray = target as unknown[];
            for (let index = 0; index < source.length; index += 1) {
                // 保持 Array.map 的 HasProperty 语义，包括非枚举或继承的数组项。
                if (index in source) targetArray[index] = copy(source[index]);
            }
        } else {
            const sourceRecord = source as Record<string, unknown>;
            const targetRecord = target as Record<string, unknown>;
            for (const key in sourceRecord) {
                if (!hasOwn(sourceRecord, key)) continue;
                setOwnProperty(targetRecord, key, copy(sourceRecord[key]));
            }
        }
    }
    return rootContainer;
}
