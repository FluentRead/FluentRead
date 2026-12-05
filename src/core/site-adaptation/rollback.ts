/**
 * @file src/core/site-adaptation/rollback.ts
 * 文件职责：实现站点适配热更新的确定性零网络原地回滚状态机、紧急规则熔断摘除、五层多源合并与单源独立退避状态转移。
 * 主要内容：基于 Manifest v2 的 revokedRevisions 与 emergencyDisabledRuleIds 决定原地回滚、增量差分或全量拉取；提供 L1–L5 优先级确定性合并、坏版本启动回退以及含 Safari permission-required 的每源独立重试调度。
 * 模块边界：纯同步状态机与规则合并算法，不直接操作 IndexedDB、browser.storage 或网络，由后台服务层持久化状态并执行返回计划。
 */

import type {
    PersistedRuleSourceState,
    SiteRuleManifestArtifact,
    SiteRuleManifestDiffEntry,
    SiteRuleManifestPayload,
} from './manifest';
import type {SiteRecipe, SiteRule, SiteRulePack} from './types';

export const RULE_SOURCE_BACKOFF_BASE_MS = 5 * 60_000;
export const RULE_SOURCE_BACKOFF_MAX_MS = 24 * 60 * 60_000;
export const RULE_SOURCE_SUCCESS_INTERVAL_MS = 6 * 60 * 60_000;

export interface RulePackSlot {
    revision: number;
    sha256: string;
    pack: SiteRulePack;
}

export interface RuleRollbackStorageSnapshot {
    state: PersistedRuleSourceState;
    active: RulePackSlot | null;
    previousGood: RulePackSlot | null;
}

export type SiteRuleUpdatePlan =
    | {action: 'ignore'; reason: 'stale-revision'}
    | {
        action: 'rollback-local';
        targetRevision: number;
        targetSha256: string;
        targetPack: SiteRulePack;
        emergencyDisabledRuleIds: readonly string[];
        nextManifestRevision: number;
    }
    | {
        action: 'keep-active';
        emergencyDisabledRuleIds: readonly string[];
        nextManifestRevision: number;
    }
    | {
        action: 'fetch-diff';
        diff: SiteRuleManifestDiffEntry;
        fallbackFullPack: SiteRuleManifestArtifact;
        emergencyDisabledRuleIds: readonly string[];
        nextManifestRevision: number;
    }
    | {
        action: 'fetch-full';
        artifact: SiteRuleManifestArtifact;
        reason:
            | 'revoked-no-matching-previous-good'
            | 'no-active-pack'
            | 'below-min-diff-base'
            | 'no-compatible-diff';
        emergencyDisabledRuleIds: readonly string[];
        nextManifestRevision: number;
    };

export type RuleSourceSyncOutcome =
    | {
        kind: 'updated';
        etag: string | null;
        manifestRevision: number;
        activePackRevision: number;
        activePackSha256: string;
    }
    | {
        kind: 'not-modified';
        etag: string | null;
    }
    | {
        kind: 'error';
        status: 'network-error' | 'permission-required' | 'verification-failed';
    };

export interface MultiLayerSiteRuleInput {
    builtinPack: SiteRulePack;
    officialPack?: SiteRulePack | null;
    communityPacks?: readonly SiteRulePack[];
    customPack?: SiteRulePack | null;
    disabledRuleIds?: readonly string[];
    emergencyDisabledRuleIds?: readonly string[];
    protectedBuiltinRuleIds?: ReadonlySet<string>;
}

/**
 * 确定性热更新与零网络回滚决策状态机：
 * 1. 拒绝 manifest.revision <= lastManifestRevision 的降级回放；
 * 2. 若当前生效版本命中 revokedRevisions，严禁对其应用任何差分补丁，优先零网络原子回滚至匹配的 previousGood；
 * 3. 若当前生效包哈希已与目标 fullPack 一致，零下载仅刷新 emergencyDisabledRuleIds；
 * 4. 其余情况在满足 minDiffBaseRevision 且存在匹配差分项时走增量补丁，否则走全量拉取。
 */
export function resolveSiteRuleUpdatePlan(
    manifest: SiteRuleManifestPayload,
    snapshot: RuleRollbackStorageSnapshot,
): SiteRuleUpdatePlan {
    if (manifest.revision <= snapshot.state.lastManifestRevision) {
        return {action: 'ignore', reason: 'stale-revision'};
    }

    const emergencyDisabledRuleIds = [...(manifest.emergencyDisabledRuleIds ?? [])];
    const active = snapshot.active;
    const isActiveRevoked = active !== null && (manifest.revokedRevisions?.includes(active.revision) ?? false);

    if (isActiveRevoked) {
        if (snapshot.previousGood && snapshot.previousGood.sha256 === manifest.fullPack.sha256) {
            return {
                action: 'rollback-local',
                targetRevision: snapshot.previousGood.revision,
                targetSha256: snapshot.previousGood.sha256,
                targetPack: snapshot.previousGood.pack,
                emergencyDisabledRuleIds,
                nextManifestRevision: manifest.revision,
            };
        }
        return {
            action: 'fetch-full',
            artifact: manifest.fullPack,
            reason: 'revoked-no-matching-previous-good',
            emergencyDisabledRuleIds,
            nextManifestRevision: manifest.revision,
        };
    }

    if (!active) {
        return {
            action: 'fetch-full',
            artifact: manifest.fullPack,
            reason: 'no-active-pack',
            emergencyDisabledRuleIds,
            nextManifestRevision: manifest.revision,
        };
    }

    if (active.sha256 === manifest.fullPack.sha256) {
        return {
            action: 'keep-active',
            emergencyDisabledRuleIds,
            nextManifestRevision: manifest.revision,
        };
    }

    if (active.revision < manifest.minDiffBaseRevision) {
        return {
            action: 'fetch-full',
            artifact: manifest.fullPack,
            reason: 'below-min-diff-base',
            emergencyDisabledRuleIds,
            nextManifestRevision: manifest.revision,
        };
    }

    const diff = manifest.diffs.find((entry) => entry.fromRevision === active.revision);
    if (!diff) {
        return {
            action: 'fetch-full',
            artifact: manifest.fullPack,
            reason: 'no-compatible-diff',
            emergencyDisabledRuleIds,
            nextManifestRevision: manifest.revision,
        };
    }

    return {
        action: 'fetch-diff',
        diff,
        fallbackFullPack: manifest.fullPack,
        emergencyDisabledRuleIds,
        nextManifestRevision: manifest.revision,
    };
}

/** 启动加载或热重载发生异常时的本地双槽回退：优先回退到 previousGood，否则回退内置基线。 */
export function applyLocalRollbackFallback(
    snapshot: Pick<RuleRollbackStorageSnapshot, 'previousGood'>,
    builtinPack: SiteRulePack,
    failedRevision: number,
): {pack: SiteRulePack; source: 'previous-good' | 'builtin'; blacklistedRevision: number} {
    if (snapshot.previousGood && snapshot.previousGood.revision !== failedRevision) {
        return {
            pack: snapshot.previousGood.pack,
            source: 'previous-good',
            blacklistedRevision: failedRevision,
        };
    }
    return {
        pack: builtinPack,
        source: 'builtin',
        blacklistedRevision: failedRevision,
    };
}

/** 从规则包中不可变地摘除命中紧急熔断列表的规则 ID。 */
export function applyEmergencyDisabledRules(
    pack: SiteRulePack,
    emergencyDisabledRuleIds: readonly string[],
): SiteRulePack {
    if (emergencyDisabledRuleIds.length === 0) return pack;
    const disabled = new Set(emergencyDisabledRuleIds);
    const rules = pack.rules.filter((rule) => !disabled.has(rule.id));
    return pack.profiles
        ? {version: 1, profiles: pack.profiles, rules}
        : {version: 1, rules};
}

function mergeProfiles(
    target: Record<string, SiteRecipe>,
    source: Record<string, SiteRecipe> | undefined,
): void {
    if (!source) return;
    for (const [id, recipe] of Object.entries(source)) {
        target[id] = recipe;
    }
}

/**
 * 确定性 5 层规则优先级合并：
 * L5 内置基线 < L4 社区订阅源（禁止覆盖受保护内置规则） < L3 官方热更新（含紧急熔断） < L2 用户自定义规则 < L1 用户显式禁用列表。
 */
export function mergeLayeredSiteRulePacks(layers: MultiLayerSiteRuleInput): SiteRulePack {
    const protectedBuiltin = layers.protectedBuiltinRuleIds ?? new Set<string>();
    const emergencyDisabled = new Set(layers.emergencyDisabledRuleIds ?? []);
    const userDisabled = new Set(layers.disabledRuleIds ?? []);

    const profiles: Record<string, SiteRecipe> = {};
    const rules = new Map<string, SiteRule>();

    // L5: 内置基线
    mergeProfiles(profiles, layers.builtinPack.profiles);
    for (const rule of layers.builtinPack.rules) {
        rules.set(rule.id, rule);
    }

    // L4: 社区只读订阅源（不可覆盖核心受保护规则）
    for (const communityPack of layers.communityPacks ?? []) {
        mergeProfiles(profiles, communityPack.profiles);
        for (const rule of communityPack.rules) {
            if (protectedBuiltin.has(rule.id)) continue;
            rules.set(rule.id, rule);
        }
    }

    // L3: 官方签名热更新源
    if (layers.officialPack) {
        mergeProfiles(profiles, layers.officialPack.profiles);
        for (const rule of layers.officialPack.rules) {
            rules.set(rule.id, rule);
        }
    }

    // L3 紧急熔断：摘除官方声明的坏规则（用户 L2 自定义同名规则仍可在下一步显式覆盖）
    for (const id of emergencyDisabled) {
        rules.delete(id);
    }

    // L2: 用户个人自定义规则
    if (layers.customPack) {
        mergeProfiles(profiles, layers.customPack.profiles);
        for (const rule of layers.customPack.rules) {
            rules.set(rule.id, rule);
        }
    }

    // L1: 用户绝对禁用主权
    for (const id of userDisabled) {
        rules.delete(id);
    }

    const mergedRules = [...rules.values()];
    return Object.keys(profiles).length > 0
        ? {version: 1, profiles, rules: mergedRules}
        : {version: 1, rules: mergedRules};
}

/** 推进单个规则订阅源的独立状态机（独立 ETag、指数退避重试与 Safari permission-required 状态保留）。 */
export function advanceRuleSourceState(
    previous: PersistedRuleSourceState,
    outcome: RuleSourceSyncOutcome,
    now: number,
): PersistedRuleSourceState {
    if (outcome.kind === 'updated') {
        return {
            sourceId: previous.sourceId,
            etag: outcome.etag,
            lastManifestRevision: outcome.manifestRevision,
            activePackRevision: outcome.activePackRevision,
            activePackSha256: outcome.activePackSha256,
            lastSuccessAt: now,
            nextRetryAt: now + RULE_SOURCE_SUCCESS_INTERVAL_MS,
            consecutiveFailures: 0,
            lastStatus: 'ok',
        };
    }

    if (outcome.kind === 'not-modified') {
        return {
            ...previous,
            etag: outcome.etag ?? previous.etag,
            lastSuccessAt: now,
            nextRetryAt: now + RULE_SOURCE_SUCCESS_INTERVAL_MS,
            consecutiveFailures: 0,
            lastStatus: 'not-modified',
        };
    }

    const consecutiveFailures = previous.consecutiveFailures + 1;
    const backoffMs = outcome.status === 'permission-required'
        ? RULE_SOURCE_BACKOFF_MAX_MS
        : Math.min(RULE_SOURCE_BACKOFF_MAX_MS, RULE_SOURCE_BACKOFF_BASE_MS * (2 ** Math.min(consecutiveFailures - 1, 10)));
    return {
        ...previous,
        consecutiveFailures,
        nextRetryAt: now + backoffMs,
        lastStatus: outcome.status,
    };
}
