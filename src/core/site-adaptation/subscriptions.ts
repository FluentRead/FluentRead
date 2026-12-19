/**
 * @file src/core/site-adaptation/subscriptions.ts
 * 文件职责：实现多源社区与官方站点规则订阅的纯领域注册表、严格校验、单源独立回滚与确定性分层合并引擎。
 * 主要内容：提供 HTTPS 公网订阅地址校验、`validateSiteRulePack` 分层规则校验、按源版本号/ETag/SHA-256 校验提交、单源失败隔离与回滚，以及 `user > official > community` 确定性合并（高层规则的 `+`/`-` 选择器前缀作为差分补丁叠加在低层规则之上）。
 * 模块边界：位于 src/core/site-adaptation 纯领域层，零网络与存储副作用，严禁引入 QuickJS 或动态求值，且不修改既有 schema/compiler/officialRelease 契约。
 */

import {isPlainRecord} from '@/src/shared/function/guards';
import {sha256Hex} from '@/src/shared/function/sha256';
import {
    COMMUNITY_SUBSCRIPTION_LIMITS,
    isSha256Hex,
    normalizeCommunitySubscriptionUrl,
    validateCommunitySubscriptionPack,
} from './manifest';
import {resolveSiteRuleOverride} from './ruleOverride';
import {parseSiteRulePack, SITE_RULE_LIMITS} from './schema';
import {
    canonicalizeRulePackPayload,
    importEcdsaPublicKey,
    RULE_PACK_SIGNING_CONTEXT,
    verifyRulePackSignature,
} from './signature';
import type {
    SiteRecipe,
    SiteRule,
    SiteRulePack,
    SiteRulePackParseResult,
} from './types';

export {
    canonicalizeRulePackPayload,
    importEcdsaPublicKey,
    RULE_PACK_SIGNING_CONTEXT,
    verifyRulePackSignature,
};

export type SubscriptionTrustTier = 'official' | 'community';

export const SUBSCRIPTION_REGISTRY_LIMITS = Object.freeze({
    maxSources: COMMUNITY_SUBSCRIPTION_LIMITS.maxSources,
    maxOfficialBytes: SITE_RULE_LIMITS.bytes,
    maxCommunityBytes: COMMUNITY_SUBSCRIPTION_LIMITS.maxBytes,
});

export interface SiteRuleSubscriptionSnapshot {
    version: number;
    etag: string | null;
    sha256: string;
    pack: SiteRulePack;
    updatedAt: number;
    signatureKeyId?: string;
}

export interface SiteRuleSubscriptionSource {
    id: string;
    name: string;
    url: string;
    tier: SubscriptionTrustTier;
    enabled: boolean;
    priority: number;
    requireSignature?: boolean;
    active: SiteRuleSubscriptionSnapshot | null;
    previous: SiteRuleSubscriptionSnapshot | null;
    lastError: string | null;
    lastCheckedAt: number | null;
}

export interface SiteRuleSubscriptionRegistry {
    version: 1;
    sources: SiteRuleSubscriptionSource[];
}

export interface RegisterSubscriptionInput {
    id: string;
    name: string;
    url: string;
    tier: SubscriptionTrustTier;
    enabled?: boolean;
    priority?: number;
    requireSignature?: boolean;
}

export interface CommitSourceSnapshotInput {
    rawText: string;
    pack: SiteRulePack;
    version: number;
    etag?: string | null;
    expectedSha256?: string;
    now: number;
    protectedRuleIds?: ReadonlySet<string>;
    verifiedSignatureKeyId?: string;
}

export interface CommitVerifiedSourceSnapshotInput extends Omit<CommitSourceSnapshotInput, 'verifiedSignatureKeyId'> {
    signature?: string;
    keyId?: string;
    requireSignature?: boolean;
    trustedKeys?: Readonly<Record<string, string | CryptoKey>>;
    signingContext?: string;
    subtle?: SubtleCrypto | null;
}

export type SubscriptionMutationResult<T> =
    | {ok: true; value: T}
    | {ok: false; reason: string};

export interface MergedSubscriptionPackInput {
    registry: SiteRuleSubscriptionRegistry;
    builtinPack?: SiteRulePack | null;
    userPack?: SiteRulePack | null;
    disabledRuleIds?: readonly string[];
    protectedRuleIds?: ReadonlySet<string>;
}

const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/u;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SOURCE_NAME_LENGTH = 120;
const MIN_PRIORITY = -1000;
const MAX_PRIORITY = 1000;

function cloneSource(source: SiteRuleSubscriptionSource): SiteRuleSubscriptionSource {
    return {
        ...source,
        active: source.active ? {...source.active} : null,
        previous: source.previous ? {...source.previous} : null,
    };
}

/** 校验并规范化订阅源 URL，仅允许无凭据、无查询与哈希的公网 HTTPS 地址。 */
export function validateSubscriptionUrl(rawUrl: unknown): string | null {
    return normalizeCommunitySubscriptionUrl(rawUrl);
}

/** 计算站点规则包原始文本的 UTF-8 SHA-256 小写十六进制摘要。 */
export function computeSiteRulePackSha256(rawText: string): string {
    return sha256Hex(rawText);
}

/** 严格调用既有站点规则包解析与社区安全边界校验，对官方源与社区源施加分层约束。 */
export function validateSiteRulePack(
    value: unknown,
    tier: SubscriptionTrustTier = 'official',
    protectedRuleIds: ReadonlySet<string> = new Set(),
): SiteRulePackParseResult {
    const parsed = parseSiteRulePack(value);
    if (!parsed.ok) return parsed;
    if (tier === 'community') {
        const checked = validateCommunitySubscriptionPack(parsed.pack, protectedRuleIds);
        if (!checked.ok) {
            return {ok: false, issues: [{path: '$', message: checked.reason}]};
        }
    }
    return parsed;
}

/** 创建空或带初始源快照的多源规则订阅注册表。 */
export function createSubscriptionRegistry(
    sources: readonly SiteRuleSubscriptionSource[] = [],
): SiteRuleSubscriptionRegistry {
    return {
        version: 1,
        sources: sources.map(cloneSource),
    };
}

/** 登记新的官方或社区规则订阅源，拒绝非法 ID、非 HTTPS URL、重复 ID 与超量源。 */
export function registerSubscriptionSource(
    registry: SiteRuleSubscriptionRegistry,
    input: RegisterSubscriptionInput,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    if (registry.sources.length >= SUBSCRIPTION_REGISTRY_LIMITS.maxSources) {
        return {ok: false, reason: 'too-many-sources'};
    }
    const id = input.id.trim();
    if (!SOURCE_ID_RE.test(id) || DANGEROUS_KEYS.has(id)) {
        return {ok: false, reason: 'invalid-source-id'};
    }
    if (registry.sources.some((item) => item.id === id)) {
        return {ok: false, reason: 'duplicate-source-id'};
    }
    const name = input.name.trim();
    if (!name || name.length > MAX_SOURCE_NAME_LENGTH) {
        return {ok: false, reason: 'invalid-source-name'};
    }
    const normalizedUrl = validateSubscriptionUrl(input.url);
    if (!normalizedUrl) {
        return {ok: false, reason: 'invalid-subscription-url'};
    }
    const priority = input.priority ?? 0;
    if (!Number.isSafeInteger(priority) || priority < MIN_PRIORITY || priority > MAX_PRIORITY) {
        return {ok: false, reason: 'invalid-priority'};
    }
    const nextSource: SiteRuleSubscriptionSource = {
        id,
        name,
        url: normalizedUrl,
        tier: input.tier,
        enabled: input.enabled !== false,
        priority,
        ...(input.requireSignature ? {requireSignature: true} : {}),
        active: null,
        previous: null,
        lastError: null,
        lastCheckedAt: null,
    };
    return {
        ok: true,
        value: {
            version: 1,
            sources: [...registry.sources.map(cloneSource), nextSource],
        },
    };
}

/** 从注册表中移除指定订阅源。 */
export function removeSubscriptionSource(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    if (!registry.sources.some((item) => item.id === sourceId)) {
        return {ok: false, reason: 'source-not-found'};
    }
    return {
        ok: true,
        value: {
            version: 1,
            sources: registry.sources.filter((item) => item.id !== sourceId).map(cloneSource),
        },
    };
}

/** 按源独立切换启用/停用状态，不影响其余订阅源与已缓存快照。 */
export function setSubscriptionSourceEnabled(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    enabled: boolean,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    let found = false;
    const sources = registry.sources.map((item) => {
        if (item.id !== sourceId) return cloneSource(item);
        found = true;
        return {...cloneSource(item), enabled};
    });
    if (!found) return {ok: false, reason: 'source-not-found'};
    return {ok: true, value: {version: 1, sources}};
}

/** 校验版本号单调性、SHA-256 与规则包合法性后原子提交单源新快照，并保留上一版本用于独立回滚。 */
export function commitSubscriptionSnapshot(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    input: CommitSourceSnapshotInput,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    const target = registry.sources.find((item) => item.id === sourceId);
    if (!target) return {ok: false, reason: 'source-not-found'};
    if (target.requireSignature && !input.verifiedSignatureKeyId) {
        return {ok: false, reason: 'signature-required'};
    }
    if (!Number.isSafeInteger(input.version) || input.version < 1) {
        return {ok: false, reason: 'invalid-version'};
    }
    if (target.active && input.version < target.active.version) {
        return {ok: false, reason: 'version-downgrade'};
    }
    const actualSha256 = computeSiteRulePackSha256(input.rawText);
    if (input.expectedSha256 !== undefined) {
        const expected = input.expectedSha256.trim().toLowerCase();
        if (!isSha256Hex(expected) || expected !== actualSha256) {
            return {ok: false, reason: 'sha256-mismatch'};
        }
    }
    const validated = validateSiteRulePack(input.pack, target.tier, input.protectedRuleIds);
    if (!validated.ok) {
        return {ok: false, reason: `invalid-pack:${validated.issues[0]!.path}`};
    }

    const nextSnapshot: SiteRuleSubscriptionSnapshot = {
        version: input.version,
        etag: input.etag ?? null,
        sha256: actualSha256,
        pack: validated.pack,
        updatedAt: input.now,
        ...(input.verifiedSignatureKeyId ? {signatureKeyId: input.verifiedSignatureKeyId} : {}),
    };

    const sources = registry.sources.map((item) => {
        if (item.id !== sourceId) return cloneSource(item);
        const cloned = cloneSource(item);
        const changed = cloned.active !== null
            && (cloned.active.version !== nextSnapshot.version || cloned.active.sha256 !== nextSnapshot.sha256);
        return {
            ...cloned,
            previous: changed ? cloned.active : cloned.previous,
            active: nextSnapshot,
            lastError: null,
            lastCheckedAt: input.now,
        };
    });
    return {ok: true, value: {version: 1, sources}};
}

/** 校验远程规则包 ECDSA P-256 签名（若携带签名或源/调用启用 requireSignature）后再提交快照。 */
export async function commitVerifiedSubscriptionSnapshot(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    input: CommitVerifiedSourceSnapshotInput,
): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> {
    const target = registry.sources.find((item) => item.id === sourceId);
    if (!target) return {ok: false, reason: 'source-not-found'};
    const hasSignatureMetadata = input.signature !== undefined || input.keyId !== undefined;
    const mustVerify = Boolean(target.requireSignature || input.requireSignature || hasSignatureMetadata);
    if (!mustVerify) {
        return commitSubscriptionSnapshot(registry, sourceId, input);
    }
    if (typeof input.signature !== 'string' || typeof input.keyId !== 'string') {
        return {ok: false, reason: 'signature-required'};
    }
    if (!input.trustedKeys) {
        return {ok: false, reason: 'signature-trusted-keys-missing'};
    }
    const verified = await verifyRulePackSignature(
        {keyId: input.keyId, signature: input.signature, payload: input.rawText},
        {
            trustedKeys: input.trustedKeys,
            signingContext: input.signingContext,
            subtle: input.subtle,
        },
    );
    if (!verified.ok) {
        return {ok: false, reason: `invalid-signature:${verified.code}`};
    }
    return commitSubscriptionSnapshot(registry, sourceId, {
        ...input,
        verifiedSignatureKeyId: verified.keyId,
    });
}

/** 记录单源 ETag 304 未变更状态，刷新检查时间戳并保留当前生效快照。 */
export function recordSubscriptionNotModified(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    now: number,
    etag?: string | null,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    let found = false;
    const sources = registry.sources.map((item) => {
        if (item.id !== sourceId) return cloneSource(item);
        found = true;
        const cloned = cloneSource(item);
        const active = cloned.active
            ? {...cloned.active, etag: etag ?? cloned.active.etag}
            : null;
        return {
            ...cloned,
            active,
            lastError: null,
            lastCheckedAt: now,
        };
    });
    if (!found) return {ok: false, reason: 'source-not-found'};
    return {ok: true, value: {version: 1, sources}};
}

/** 记录单源拉取或校验失败，严格隔离故障不改动当前生效快照或其他订阅源。 */
export function recordSubscriptionFailure(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    reason: string,
    now: number,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    let found = false;
    const sources = registry.sources.map((item) => {
        if (item.id !== sourceId) return cloneSource(item);
        found = true;
        return {
            ...cloneSource(item),
            lastError: reason,
            lastCheckedAt: now,
        };
    });
    if (!found) return {ok: false, reason: 'source-not-found'};
    return {ok: true, value: {version: 1, sources}};
}

/** 将指定订阅源独立回滚至上一稳定快照，不触碰其他订阅源状态。 */
export function rollbackSubscriptionSource(
    registry: SiteRuleSubscriptionRegistry,
    sourceId: string,
    now: number,
): SubscriptionMutationResult<SiteRuleSubscriptionRegistry> {
    const target = registry.sources.find((item) => item.id === sourceId);
    if (!target) return {ok: false, reason: 'source-not-found'};
    if (!target.previous) return {ok: false, reason: 'no-previous-snapshot'};
    const sources = registry.sources.map((item) => {
        if (item.id !== sourceId) return cloneSource(item);
        const cloned = cloneSource(item);
        return {
            ...cloned,
            active: cloned.previous,
            previous: null,
            lastError: null,
            lastCheckedAt: now,
        };
    });
    return {ok: true, value: {version: 1, sources}};
}

function compareSourcesDeterministically(left: SiteRuleSubscriptionSource, right: SiteRuleSubscriptionSource): number {
    if (left.priority !== right.priority) return left.priority - right.priority;
    return left.id.localeCompare(right.id);
}

function applyPack(
    targetProfiles: Record<string, SiteRecipe>,
    targetRules: Map<string, SiteRule>,
    pack: SiteRulePack,
    blockedRuleIds?: ReadonlySet<string>,
): void {
    // 带 `+`/`-` 前缀的规则在高层只记录相对低层的增删：必须先于本层模板覆盖解析，才能叠加在低层最新选择器上。
    const inherited: SiteRulePack = {version: 1, profiles: targetProfiles, rules: []};
    const accepted = pack.rules
        .filter((rule) => !blockedRuleIds?.has(rule.id))
        .map((rule) => resolveSiteRuleOverride(pack, rule, (id) => {
            const base = targetRules.get(id);
            return base && {pack: inherited, rule: base, isBuiltin: false};
        }));
    if (pack.profiles) {
        for (const [id, recipe] of Object.entries(pack.profiles)) {
            targetProfiles[id] = recipe;
        }
    }
    for (const rule of accepted) {
        targetRules.set(rule.id, rule);
    }
}

/**
 * 确定性多源站点规则合并引擎：
 * 优先级严格满足 `user > official > community`（可选 `builtinPack` 作为最低基线），
 * 同信任层级内按 `(priority 升序, id 字典序)` 稳定覆盖，最后移除 `disabledRuleIds`。
 */
export function mergeSubscriptionRulePacks(input: MergedSubscriptionPackInput): SiteRulePack {
    const profiles: Record<string, SiteRecipe> = {};
    const rules = new Map<string, SiteRule>();
    const protectedIds = input.protectedRuleIds ?? new Set<string>();

    if (input.builtinPack) {
        applyPack(profiles, rules, input.builtinPack);
    }

    const activeEnabled = input.registry.sources.filter(
        (source): source is SiteRuleSubscriptionSource & {active: SiteRuleSubscriptionSnapshot} =>
            source.enabled && source.active !== null,
    );

    const communitySources = activeEnabled
        .filter((source) => source.tier === 'community')
        .sort(compareSourcesDeterministically);
    for (const source of communitySources) {
        applyPack(profiles, rules, source.active.pack, protectedIds);
    }

    const officialSources = activeEnabled
        .filter((source) => source.tier === 'official')
        .sort(compareSourcesDeterministically);
    for (const source of officialSources) {
        applyPack(profiles, rules, source.active.pack);
    }

    if (input.userPack) {
        applyPack(profiles, rules, input.userPack);
    }

    for (const disabledId of input.disabledRuleIds ?? []) {
        rules.delete(disabledId);
    }

    const mergedRules = [...rules.values()];
    return Object.keys(profiles).length > 0
        ? {version: 1, profiles, rules: mergedRules}
        : {version: 1, rules: mergedRules};
}

/** 校验远程响应是否为带 `payload` 字符串的订阅信封对象（可选携带 SHA-256 与 ECDSA 签名元数据）。 */
export function isSignedPayloadEnvelope(value: unknown): value is {
    version: number;
    payload: string;
    sha256?: string;
    keyId?: string;
    signature?: string;
} {
    return isPlainRecord(value)
        && typeof value.payload === 'string'
        && typeof value.version === 'number';
}
