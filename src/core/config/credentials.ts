/**
 * @file src/core/config/credentials.ts
 *
 * 文件职责：定义配置中的敏感凭据边界，并提供从完整配置提取、解析、比较和清除凭据的纯函数。
 * 隐私词：字段名保留 Secret 语义，使旧版未知字段清洗器也会排除该内容；新版本沿用独立凭据存储和备份权限。
 * 主要内容：列出敏感字段和专用存储契约，只提取自有凭据字段；使用迭代复制清洗深层对象、循环及重复引用，网站与局部区域规则按专用结构校验且移除未知字段，并按内容比较凭据，避免对象键顺序导致重复保存。
 * 模块边界：本文件属于 core 领域层，只定义规则、类型与纯转换；不直接读写浏览器存储、不发起网络请求、不挂载 Vue/WXT 入口，持久化、协议调用和界面编排分别由 services、providers 与 features 承担。
 */

import {isRecord} from '@/src/shared/function/guards';
import type { Config } from './model';
import {setOwnProperty} from './model/clone';
import {normalizePrivacyTerms} from '../privacy/policy';
import {normalizeNativeAsrBaseUrl} from './nativeAsr';
import {isSensitiveConfigKey} from './sensitiveKeys';
import {normalizeApiKeys} from './apiKeys';
import {normalizeSiteAdaptationSettings} from '@/src/core/site-adaptation/schema';
import {normalizeSectionTranslationRules} from './sectionTranslationRules';

export {isSensitiveConfigKey} from './sensitiveKeys';

export const SESSION_CREDENTIALS_STORAGE_KEY = 'session:credentials' as const;
export const LOCAL_CREDENTIALS_STORAGE_KEY = 'local:credentials' as const;
export const CREDENTIALS_SCHEMA_VERSION = 1 as const;

export const CONFIG_CREDENTIAL_FIELDS = [
    'privacyProtectionSecretTerms',
    'token',
    'apiKeys',
    'secret',
    'customHeaders',
    'ak',
    'sk',
    'appid',
    'key',
    'youdaoAppKey',
    'youdaoAppSecret',
    'tencentSecretId',
    'tencentSecretKey',
    'extra',
] as const;

export type ConfigCredentialField = typeof CONFIG_CREDENTIAL_FIELDS[number];
const CONFIG_CREDENTIAL_FIELD_SET: ReadonlySet<string> = new Set(CONFIG_CREDENTIAL_FIELDS);
export type PublicConfig = Omit<Config, ConfigCredentialField>;

export interface ConfigCredentials {
    privacyProtectionSecretTerms: string[];
    schemaVersion: typeof CREDENTIALS_SCHEMA_VERSION;
    token: Record<string, string>;
    apiKeys: Record<string, string[]>;
    secret: Record<string, string>;
    customHeaders: Record<string, string>;
    ak: string;
    sk: string;
    appid: string;
    key: string;
    youdaoAppKey: string;
    youdaoAppSecret: string;
    tencentSecretId: string;
    tencentSecretKey: string;
    extra: Record<string, unknown>;
}

function cloneValue(value: unknown, stripSensitive = false): unknown {
    if (value === null || typeof value !== 'object') return value;
    const createCopy = (input: object): object => Array.isArray(input) ? new Array(input.length) : {};
    const cloned = createCopy(value);
    const copies = new WeakMap<object, object>([[value, cloned]]);
    const pending = [{source: value, target: cloned}];
    const cloneItem = (item: unknown): unknown => {
        if (item === null || typeof item !== 'object') return item;
        let objectCopy = copies.get(item);
        if (objectCopy === undefined) {
            objectCopy = createCopy(item);
            copies.set(item, objectCopy);
            pending.push({source: item, target: objectCopy});
        }
        return objectCopy;
    };
    while (pending.length > 0) {
        const {source, target} = pending.pop()!;
        if (Array.isArray(source)) {
            const targetArray = target as unknown[];
            for (let index = 0; index < source.length; index += 1) {
                // 保持与 Object.keys 稀疏数组一致：只复制自有数组索引元素，忽略自定义属性。
                if (Object.hasOwn(source, index)) {
                    targetArray[index] = cloneItem(source[index]);
                }
            }
            continue;
        }
        const sourceRecord = source as Record<string, unknown>;
        const targetRecord = target as Record<string, unknown>;
        for (const key of Object.keys(sourceRecord)) {
            if (stripSensitive && (CONFIG_CREDENTIAL_FIELD_SET.has(key) || isSensitiveConfigKey(key))) continue;
            // __proto__ 使用数据属性写入，避免触发原型 setter；普通键直接赋值。
            setOwnProperty(targetRecord, key, cloneItem(sourceRecord[key]));
        }
    }
    return cloned;
}

function ownCredentialValue(source: Record<string, unknown>, field: ConfigCredentialField): unknown {
    return Object.prototype.hasOwnProperty.call(source, field) ? source[field] : undefined;
}

function stringValue(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function stringMapping(value: unknown): Record<string, string> {
    if (!isRecord(value)) return {};
    const result: Record<string, string> = {};
    for (const key of Object.keys(value)) {
        const item = value[key];
        if (typeof item === 'string') setOwnProperty(result, key, item);
    }
    return result;
}

function extraMapping(value: unknown): Record<string, unknown> {
    return isRecord(value) ? cloneValue(value) as Record<string, unknown> : {};
}

export function extractConfigCredentials(value: unknown): ConfigCredentials {
    const source = isRecord(value) ? value : {};
    return {
        schemaVersion: CREDENTIALS_SCHEMA_VERSION,
        privacyProtectionSecretTerms: normalizePrivacyTerms(ownCredentialValue(source, 'privacyProtectionSecretTerms')),
        token: stringMapping(ownCredentialValue(source, 'token')),
        apiKeys: normalizeApiKeys(ownCredentialValue(source, 'apiKeys')),
        secret: stringMapping(ownCredentialValue(source, 'secret')),
        customHeaders: stringMapping(ownCredentialValue(source, 'customHeaders')),
        ak: stringValue(ownCredentialValue(source, 'ak')),
        sk: stringValue(ownCredentialValue(source, 'sk')),
        appid: stringValue(ownCredentialValue(source, 'appid')),
        key: stringValue(ownCredentialValue(source, 'key')),
        youdaoAppKey: stringValue(ownCredentialValue(source, 'youdaoAppKey')),
        youdaoAppSecret: stringValue(ownCredentialValue(source, 'youdaoAppSecret')),
        tencentSecretId: stringValue(ownCredentialValue(source, 'tencentSecretId')),
        tencentSecretKey: stringValue(ownCredentialValue(source, 'tencentSecretKey')),
        extra: extraMapping(ownCredentialValue(source, 'extra')),
    };
}

export function parseStoredCredentials(value: unknown): ConfigCredentials | null {
    if (!hasCredentialFields(value)) return null;
    return extractConfigCredentials(value);
}

export function hasCredentialFields(value: unknown): boolean {
    return isRecord(value) && CONFIG_CREDENTIAL_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(value, field));
}

export function hasCredentialData(value: ConfigCredentials): boolean {
    return value.privacyProtectionSecretTerms.length > 0 || Object.keys(value.token).length > 0
        || Object.keys(value.apiKeys).length > 0
        || Object.keys(value.secret).length > 0
        || Object.keys(value.customHeaders).length > 0
        || Boolean(value.ak || value.sk || value.appid || value.key)
        || Boolean(value.youdaoAppKey || value.youdaoAppSecret)
        || Boolean(value.tencentSecretId || value.tencentSecretKey)
        || Object.keys(value.extra).length > 0;
}

/** 与本地 JSON 保存的值语义一致，忽略对象中的不可序列化字段和键顺序。 */
function jsonCredentialValue(value: unknown): unknown {
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    return value;
}

export function jsonValuesEqual(left: unknown, right: unknown): boolean {
    const initialA = jsonCredentialValue(left);
    const initialB = jsonCredentialValue(right);
    if (initialA === initialB) return true;
    if (initialA === null || initialB === null || typeof initialA !== 'object' || typeof initialB !== 'object') return false;

    const pending: Array<[object, object]> = [[initialA, initialB]];
    let compared: WeakMap<object, WeakSet<object>> | undefined;
    const markCompared = (a: object, b: object): void => {
        compared ??= new WeakMap<object, WeakSet<object>>();
        let pairs = compared.get(a);
        if (!pairs) {
            pairs = new WeakSet<object>();
            compared.set(a, pairs);
        }
        pairs.add(b);
    };

    while (pending.length > 0) {
        const [a, b] = pending.pop()!;
        const isArrayA = Array.isArray(a);
        if (isArrayA !== Array.isArray(b)) return false;
        if (isArrayA && a.length !== (b as unknown[]).length) return false;
        if (compared?.get(a)?.has(b)) continue;

        let marked = false;
        const enqueue = (nextA: object, nextB: object): void => {
            if (!marked) {
                marked = true;
                markCompared(a, b);
            }
            pending.push([nextA, nextB]);
        };

        if (isArrayA) {
            const arrA = a as unknown[];
            const arrB = b as unknown[];
            for (let i = 0; i < arrA.length; i += 1) {
                const itemA = jsonCredentialValue(arrA[i]) ?? null;
                const itemB = jsonCredentialValue(arrB[i]) ?? null;
                if (itemA === itemB) continue;
                if (itemA === null || itemB === null || typeof itemA !== 'object' || typeof itemB !== 'object') return false;
                enqueue(itemA, itemB);
            }
            continue;
        }

        const recA = a as Record<string, unknown>;
        const recB = b as Record<string, unknown>;
        const keysA = Object.keys(recA);
        const keysB = Object.keys(recB);
        let countA = 0;
        for (let i = 0; i < keysA.length; i += 1) {
            const key = keysA[i];
            const valA = jsonCredentialValue(recA[key]);
            if (valA === undefined) continue;
            countA += 1;
            if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
            const valB = jsonCredentialValue(recB[key]);
            if (valA === valB) continue;
            if (valA === null || valB === null || typeof valA !== 'object' || typeof valB !== 'object') return false;
            enqueue(valA, valB);
        }
        let countB = 0;
        for (let i = 0; i < keysB.length; i += 1) {
            if (jsonCredentialValue(recB[keysB[i]]) !== undefined) countB += 1;
        }
        if (countA !== countB) return false;
    }
    return true;
}

export function credentialsEqual(left: ConfigCredentials, right: ConfigCredentials): boolean {
    return jsonValuesEqual(left, right);
}

/** 供已由 normalizeConfig 新建并独占的 Config 实例就地剥离凭据与嵌套敏感键，避免二次深克隆与重复规则归一化。 */
export function stripOwnedNormalizedConfigCredentials(owned: Config): Record<string, unknown> {
    const source = owned as unknown as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    const visited = new WeakSet<object>();
    const pending: object[] = [];
    for (const key of Object.keys(source)) {
        if (CONFIG_CREDENTIAL_FIELD_SET.has(key) || isSensitiveConfigKey(key)) continue;
        const val = source[key];
        setOwnProperty(sanitized, key, val);
        // siteAdaptation 与 sectionTranslationRules 已经过严格 schema 归一化，内部结构不含未知凭据键且须保留 content.key。
        if (key !== 'siteAdaptation' && key !== 'sectionTranslationRules' && val !== null && typeof val === 'object') {
            if (!visited.has(val)) {
                visited.add(val);
                pending.push(val);
            }
        }
    }
    while (pending.length > 0) {
        const current = pending.pop()!;
        if (Array.isArray(current)) {
            for (let index = 0; index < current.length; index += 1) {
                const item = current[index];
                if (item !== null && typeof item === 'object' && !visited.has(item)) {
                    visited.add(item);
                    pending.push(item);
                }
            }
            continue;
        }
        const record = current as Record<string, unknown>;
        for (const key of Object.keys(record)) {
            if (CONFIG_CREDENTIAL_FIELD_SET.has(key) || isSensitiveConfigKey(key)) {
                delete record[key];
                continue;
            }
            const item = record[key];
            if (item !== null && typeof item === 'object' && !visited.has(item)) {
                visited.add(item);
                pending.push(item);
            }
        }
    }
    return sanitized;
}

export function sanitizeConfigCredentials(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) return {};
    const sanitized = cloneValue(value, true) as Record<string, unknown>;
    // Imported/history records can reach this boundary before Config normalization.
    if (Object.hasOwn(value, 'videoNativeAsrBaseUrl')) {
        sanitized.videoNativeAsrBaseUrl = normalizeNativeAsrBaseUrl(value.videoNativeAsrBaseUrl);
    }
    // 仅配置根字段采用严格网站规则 schema；content.key 是标签，其他位置仍按凭据清洗。
    if (Object.hasOwn(value, 'siteAdaptation')) sanitized.siteAdaptation = normalizeSiteAdaptationSettings(value.siteAdaptation);
    if (Object.hasOwn(value, 'sectionTranslationRules')) sanitized.sectionTranslationRules = normalizeSectionTranslationRules(value.sectionTranslationRules);
    return sanitized;
}

export function mergeConfigCredentials(value: unknown, credentials: ConfigCredentials): Record<string, unknown> {
    const {schemaVersion: _schemaVersion, ...credentialFields} = credentials;
    return {
        ...sanitizeConfigCredentials(value),
        ...cloneValue(credentialFields) as Omit<ConfigCredentials, 'schemaVersion'>,
    };
}

export function sanitizeConfigHistoryCredentials(value: unknown): unknown {
    let parsed = value;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            // 损坏的旧历史无法可靠判断哪些片段属于凭据；继续保留原字符串会让
            // 已知敏感信息永久滞留在 local storage，因此按不可恢复历史丢弃。
            return null;
        }
    }
    const sanitized = cloneValue(parsed);
    if (!isRecord(sanitized) || !Array.isArray(sanitized.entries)) return sanitized;

    sanitized.entries = sanitized.entries.map((entry) => {
        if (!isRecord(entry)) return entry;
        return {
            ...entry,
            config: sanitizeConfigCredentials(entry.config),
        };
    });
    return sanitized;
}
