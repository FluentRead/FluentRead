/**
 * @file src/core/site-adaptation/deltaPatch.ts
 * 文件职责：实现站点适配规则包的确定性规范化哈希计算、语义差分补丁生成、白名单校验与原子应用。
 * 主要内容：提供无歧义的 JSON 规范序列化与 SHA-256 摘要函数，按模板键和规则标识（rule.id）执行增删改差分补丁合并，并在应用前后双重校验摘要与 Schema，确保损坏补丁确定性失败以便回退全量拉取。
 * 模块边界：纯内存数据结构转换与 WebCrypto 摘要计算，不发起网络请求、不读写持久存储、不修改调用方传入的原始规则包对象。
 */

import {isPlainRecord} from '@/src/shared/function/guards';
import {isSha256Hex} from './manifest';
import {parseSiteRulePack, SITE_RULE_LIMITS} from './schema';
import type {SiteRecipe, SiteRule, SiteRulePack} from './types';

export const SITE_RULE_DIFF_PATCH_FORMAT = 2 as const;

export interface SiteRuleDiffPatch {
    format: typeof SITE_RULE_DIFF_PATCH_FORMAT;
    fromRevision: number;
    toRevision: number;
    fromPackSha256: string;
    toPackSha256: string;
    upsertProfiles?: Record<string, SiteRecipe>;
    removeProfileIds?: string[];
    upsertRules?: SiteRule[];
    removeRuleIds?: string[];
}

export type DeltaPatchApplyResult =
    | {ok: true; pack: SiteRulePack; sha256: string}
    | {
        ok: false;
        reason:
            | 'invalid-patch'
            | 'crypto-unavailable'
            | 'base-hash-mismatch'
            | 'invalid-result-pack'
            | 'target-hash-mismatch';
    };

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/u;

function readAllowedRecord(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> | null {
    if (!isPlainRecord(value) || Object.getOwnPropertySymbols(value).length > 0) return null;
    const result: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
        if (DANGEROUS_KEYS.has(key) || !allowedKeys.includes(key)) return null;
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor)) return null;
        result[key] = descriptor.value;
    }
    return result;
}

function parseIdList(value: unknown, maxItems: number): string[] | null {
    if (!Array.isArray(value) || value.length > maxItems) return null;
    const result: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || !ID_PATTERN.test(item) || DANGEROUS_KEYS.has(item)) return null;
        result.push(item);
    }
    return [...new Set(result)];
}

function canonicalizeJsonValueWithSeen(value: unknown, seen: WeakSet<object>): string {
    if (value && typeof value === 'object') {
        if (seen.has(value)) {
            throw new TypeError('Converting circular structure to canonical JSON');
        }
        seen.add(value);
        try {
            if (Array.isArray(value)) {
                return `[${value.map((item) => (item === undefined ? 'null' : canonicalizeJsonValueWithSeen(item, seen))).join(',')}]`;
            }
            const record = value as Record<string, unknown>;
            const entries = Object.keys(record)
                .sort()
                .filter((key) => record[key] !== undefined)
                .map((key) => `${JSON.stringify(key)}:${canonicalizeJsonValueWithSeen(record[key], seen)}`);
            return `{${entries.join(',')}}`;
        } finally {
            seen.delete(value);
        }
    }
    return JSON.stringify(value);
}

/** 生成键名字典序稳定的规范 JSON 字符串，确保同一规则包在不同运行时产出一致的 SHA-256。 */
export function canonicalizeJsonValue(value: unknown): string {
    return canonicalizeJsonValueWithSeen(value, new WeakSet<object>());
}

/** 计算站点规则包规范化 JSON 字节的 SHA-256 小写十六进制摘要。 */
export async function computeCanonicalPackSha256(
    pack: SiteRulePack,
    subtle: SubtleCrypto | null | undefined = globalThis.crypto?.subtle,
): Promise<string | null> {
    if (!subtle) return null;
    const bytes = new TextEncoder().encode(canonicalizeJsonValue(pack));
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 按白名单严格校验语义差分补丁结构，拒绝未知字段、原型污染与非法版本递进。 */
export function parseSiteRuleDiffPatch(value: unknown): SiteRuleDiffPatch | null {
    const data = readAllowedRecord(value, [
        'format',
        'fromRevision',
        'toRevision',
        'fromPackSha256',
        'toPackSha256',
        'upsertProfiles',
        'removeProfileIds',
        'upsertRules',
        'removeRuleIds',
    ]);
    if (!data) return null;
    if (data.format !== SITE_RULE_DIFF_PATCH_FORMAT) return null;
    if (typeof data.fromRevision !== 'number'
        || !Number.isSafeInteger(data.fromRevision)
        || data.fromRevision < 1
        || typeof data.toRevision !== 'number'
        || !Number.isSafeInteger(data.toRevision)
        || data.toRevision <= data.fromRevision) {
        return null;
    }
    if (!isSha256Hex(data.fromPackSha256) || !isSha256Hex(data.toPackSha256)) return null;

    const patch: SiteRuleDiffPatch = {
        format: SITE_RULE_DIFF_PATCH_FORMAT,
        fromRevision: data.fromRevision,
        toRevision: data.toRevision,
        fromPackSha256: data.fromPackSha256,
        toPackSha256: data.toPackSha256,
    };

    if (data.removeProfileIds !== undefined) {
        const ids = parseIdList(data.removeProfileIds, SITE_RULE_LIMITS.profiles);
        if (!ids) return null;
        patch.removeProfileIds = ids;
    }

    if (data.removeRuleIds !== undefined) {
        const ids = parseIdList(data.removeRuleIds, SITE_RULE_LIMITS.rules);
        if (!ids) return null;
        patch.removeRuleIds = ids;
    }

    if (data.upsertProfiles !== undefined) {
        if (!isPlainRecord(data.upsertProfiles)
            || Object.getOwnPropertySymbols(data.upsertProfiles).length > 0
            || Object.keys(data.upsertProfiles).length > SITE_RULE_LIMITS.profiles) {
            return null;
        }
        const validated = parseSiteRulePack({version: 1, profiles: data.upsertProfiles, rules: []});
        if (!validated.ok || !validated.pack.profiles) return null;
        patch.upsertProfiles = validated.pack.profiles;
    }

    if (data.upsertRules !== undefined) {
        if (!Array.isArray(data.upsertRules) || data.upsertRules.length > SITE_RULE_LIMITS.rules) return null;
        const upsertRules: SiteRule[] = [];
        const seenIds = new Set<string>();
        for (const rawRule of data.upsertRules) {
            if (!isPlainRecord(rawRule)) return null;
            const ruleId = rawRule.id;
            if (typeof ruleId !== 'string' || seenIds.has(ruleId)) return null;
            seenIds.add(ruleId);
            upsertRules.push(JSON.parse(JSON.stringify(rawRule)) as SiteRule);
        }
        patch.upsertRules = upsertRules;
    }

    return patch;
}

/** 生成从 basePack 到 nextPack 的最小语义差分补丁，并附带双向规范 SHA-256 摘要。 */
export async function createSiteRuleDiffPatch(
    basePack: SiteRulePack,
    nextPack: SiteRulePack,
    fromRevision: number,
    toRevision: number,
    subtle: SubtleCrypto | null | undefined = globalThis.crypto?.subtle,
): Promise<SiteRuleDiffPatch | null> {
    if (!Number.isSafeInteger(fromRevision) || fromRevision < 1
        || !Number.isSafeInteger(toRevision) || toRevision <= fromRevision) {
        return null;
    }
    const [fromPackSha256, toPackSha256] = await Promise.all([
        computeCanonicalPackSha256(basePack, subtle),
        computeCanonicalPackSha256(nextPack, subtle),
    ]);
    if (!fromPackSha256 || !toPackSha256) return null;

    const baseProfiles = basePack.profiles ?? {};
    const nextProfiles = nextPack.profiles ?? {};
    const removeProfileIds = Object.keys(baseProfiles).filter((id) => !Object.hasOwn(nextProfiles, id));
    const upsertProfiles: Record<string, SiteRecipe> = {};
    for (const [id, recipe] of Object.entries(nextProfiles)) {
        if (!Object.hasOwn(baseProfiles, id)
            || canonicalizeJsonValue(baseProfiles[id]) !== canonicalizeJsonValue(recipe)) {
            upsertProfiles[id] = JSON.parse(JSON.stringify(recipe)) as SiteRecipe;
        }
    }

    const baseRulesById = new Map(basePack.rules.map((rule) => [rule.id, rule]));
    const nextRuleIds = new Set(nextPack.rules.map((rule) => rule.id));
    const removeRuleIds = basePack.rules.filter((rule) => !nextRuleIds.has(rule.id)).map((rule) => rule.id);
    const upsertRules: SiteRule[] = [];
    for (const rule of nextPack.rules) {
        const previous = baseRulesById.get(rule.id);
        if (!previous || canonicalizeJsonValue(previous) !== canonicalizeJsonValue(rule)) {
            upsertRules.push(JSON.parse(JSON.stringify(rule)) as SiteRule);
        }
    }

    const patch: SiteRuleDiffPatch = {
        format: SITE_RULE_DIFF_PATCH_FORMAT,
        fromRevision,
        toRevision,
        fromPackSha256,
        toPackSha256,
    };
    if (Object.keys(upsertProfiles).length > 0) patch.upsertProfiles = upsertProfiles;
    if (removeProfileIds.length > 0) patch.removeProfileIds = removeProfileIds;
    if (upsertRules.length > 0) patch.upsertRules = upsertRules;
    if (removeRuleIds.length > 0) patch.removeRuleIds = removeRuleIds;
    return patch;
}

/**
 * 将语义差分补丁应用到基线规则包上，先后校验基线摘要、合并后 Schema 与目标摘要。
 * 任一步骤失败均不修改 basePack，返回明确失败原因供调用方安全回退全量下载。
 */
export async function applySiteRuleDiffPatch(
    basePack: SiteRulePack,
    rawPatch: unknown,
    subtle: SubtleCrypto | null | undefined = globalThis.crypto?.subtle,
): Promise<DeltaPatchApplyResult> {
    const patch = parseSiteRuleDiffPatch(rawPatch);
    if (!patch) return {ok: false, reason: 'invalid-patch'};

    const baseSha256 = await computeCanonicalPackSha256(basePack, subtle);
    if (!baseSha256) return {ok: false, reason: 'crypto-unavailable'};
    if (baseSha256 !== patch.fromPackSha256) return {ok: false, reason: 'base-hash-mismatch'};

    const nextProfiles: Record<string, SiteRecipe> = JSON.parse(JSON.stringify(basePack.profiles ?? {})) as Record<string, SiteRecipe>;
    for (const removedId of patch.removeProfileIds ?? []) {
        delete nextProfiles[removedId];
    }
    for (const [id, recipe] of Object.entries(patch.upsertProfiles ?? {})) {
        nextProfiles[id] = JSON.parse(JSON.stringify(recipe)) as SiteRecipe;
    }

    const removedRuleSet = new Set(patch.removeRuleIds ?? []);
    const mergedRules = new Map<string, SiteRule>();
    for (const rule of basePack.rules) {
        if (!removedRuleSet.has(rule.id)) {
            mergedRules.set(rule.id, JSON.parse(JSON.stringify(rule)) as SiteRule);
        }
    }
    for (const rule of patch.upsertRules ?? []) {
        mergedRules.set(rule.id, JSON.parse(JSON.stringify(rule)) as SiteRule);
    }

    const candidatePack: SiteRulePack = Object.keys(nextProfiles).length > 0
        ? {version: 1, profiles: nextProfiles, rules: [...mergedRules.values()]}
        : {version: 1, rules: [...mergedRules.values()]};

    const parsed = parseSiteRulePack(candidatePack);
    if (!parsed.ok) return {ok: false, reason: 'invalid-result-pack'};

    const actualTargetSha256 = await computeCanonicalPackSha256(parsed.pack, subtle);
    if (actualTargetSha256 !== patch.toPackSha256) return {ok: false, reason: 'target-hash-mismatch'};

    return {ok: true, pack: parsed.pack, sha256: actualTargetSha256};
}
