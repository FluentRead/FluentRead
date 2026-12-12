/**
 * @file src/services/site-adaptation/communitySubscriptions.ts
 * 文件职责：编排官方与社区多源站点规则订阅的安全拉取、ETag 协商、校验落盘、失败隔离与按源控制。
 * 主要内容：支持 `If-None-Match` / `304 Not Modified`、超时与分级字节上限流式读取、严格调用 `validateSiteRulePack` 与 SHA-256 校验，以及单源启停、独立刷新与回滚编排。
 * 模块边界：位于 src/services 编排层，网络与存储通过显式端口注入，严禁触碰 QuickJS、页面 DOM 或绕过官方源隔离边界。
 */

import {
    commitSubscriptionSnapshot,
    isSignedPayloadEnvelope,
    mergeSubscriptionRulePacks,
    recordSubscriptionFailure,
    recordSubscriptionNotModified,
    registerSubscriptionSource,
    removeSubscriptionSource,
    rollbackSubscriptionSource,
    setSubscriptionSourceEnabled,
    SUBSCRIPTION_REGISTRY_LIMITS,
    validateSiteRulePack,
    type RegisterSubscriptionInput,
    type SiteRuleSubscriptionRegistry,
    type SiteRuleSubscriptionSource,
    type SubscriptionMutationResult,
    type SubscriptionTrustTier,
} from '@/src/core/site-adaptation/subscriptions';
import type {SiteRulePack} from '@/src/core/site-adaptation/types';

export const COMMUNITY_SUBSCRIPTION_TIMEOUT_MS = 12_000;

export interface CommunitySubscriptionPorts {
    fetch: typeof globalThis.fetch;
    readRegistry(): Promise<SiteRuleSubscriptionRegistry>;
    writeRegistry(registry: SiteRuleSubscriptionRegistry): Promise<void>;
    now?: () => number;
    timeoutMs?: number;
    protectedRuleIds?: ReadonlySet<string>;
}

export interface RefreshSourceResult {
    sourceId: string;
    tier: SubscriptionTrustTier;
    status: 'updated' | 'not-modified' | 'skipped-disabled' | 'failed';
    version?: number;
    reason?: string;
}

type BoundedReadResult =
    | {ok: true; text: string}
    | {ok: false; reason: string};

async function discardBody(response: Response): Promise<void> {
    if (!response.body) return;
    try {
        await response.body.cancel();
    } catch {
        // 忽略已断开传输层的取消错误，保留原始响应分类。
    }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<BoundedReadResult> {
    if (!response.body) return {ok: false, reason: 'empty-body'};
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let bytes = 0;
    let text = '';
    try {
        if (Number(response.headers.get('content-length')) > maxBytes) {
            await reader.cancel();
            return {ok: false, reason: 'response-too-large'};
        }
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) return {ok: true, text: text + decoder.decode()};
            bytes += chunk.value.byteLength;
            if (bytes > maxBytes) {
                await reader.cancel();
                return {ok: false, reason: 'response-too-large'};
            }
            text += decoder.decode(chunk.value, {stream: true});
        }
    } catch {
        try {
            await reader.cancel();
        } catch {
            // 忽略底层流已中断时的取消异常。
        }
        return {ok: false, reason: 'read-error'};
    } finally {
        reader.releaseLock();
    }
}

interface ExtractedPayload {
    rawPackText: string;
    packCandidate: unknown;
    version: number;
    expectedSha256?: string;
}

function parseVersionHeader(headerValue: string | null, fallbackVersion: number): number {
    if (!headerValue) return fallbackVersion;
    const trimmed = headerValue.trim();
    if (!/^\d+$/u.test(trimmed)) return 0;
    return Number(trimmed);
}

function extractRemotePayload(
    rawBody: string,
    previousVersion: number,
    headers: Headers,
): {ok: true; value: ExtractedPayload} | {ok: false; reason: string} {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawBody);
    } catch {
        return {ok: false, reason: 'invalid-json'};
    }
    if (isSignedPayloadEnvelope(parsed)) {
        let packCandidate: unknown;
        try {
            packCandidate = JSON.parse(parsed.payload);
        } catch {
            return {ok: false, reason: 'invalid-envelope-payload'};
        }
        return {
            ok: true,
            value: {
                rawPackText: parsed.payload,
                packCandidate,
                version: parsed.version,
                expectedSha256: parsed.sha256,
            },
        };
    }
    const headerSha = headers.get('x-rule-sha256')?.trim();
    return {
        ok: true,
        value: {
            rawPackText: rawBody,
            packCandidate: parsed,
            version: parseVersionHeader(headers.get('x-rule-version'), previousVersion + 1),
            expectedSha256: headerSha || undefined,
        },
    };
}

/** 创建多源站点规则订阅编排服务，隔离单源拉取失败并支持独立启停、刷新与回滚。 */
export function createCommunitySubscriptionService(ports: CommunitySubscriptionPorts) {
    const now = ports.now ?? (() => Date.now());
    const timeoutMs = ports.timeoutMs ?? COMMUNITY_SUBSCRIPTION_TIMEOUT_MS;
    const protectedRuleIds = ports.protectedRuleIds ?? new Set<string>();

    const persistMutation = async (
        result: SubscriptionMutationResult<SiteRuleSubscriptionRegistry>,
    ): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> => {
        if (result.ok) {
            await ports.writeRegistry(result.value);
        }
        return result;
    };

    const failOne = async (
        registry: SiteRuleSubscriptionRegistry,
        source: SiteRuleSubscriptionSource,
        reason: string,
        timestamp: number,
    ): Promise<{registry: SiteRuleSubscriptionRegistry; result: RefreshSourceResult}> => {
        const failed = recordSubscriptionFailure(registry, source.id, reason, timestamp) as {
            ok: true;
            value: SiteRuleSubscriptionRegistry;
        };
        await ports.writeRegistry(failed.value);
        return {
            registry: failed.value,
            result: {sourceId: source.id, tier: source.tier, status: 'failed', reason},
        };
    };

    const refreshOneSource = async (
        registry: SiteRuleSubscriptionRegistry,
        source: SiteRuleSubscriptionSource,
    ): Promise<{registry: SiteRuleSubscriptionRegistry; result: RefreshSourceResult}> => {
        if (!source.enabled) {
            return {
                registry,
                result: {sourceId: source.id, tier: source.tier, status: 'skipped-disabled'},
            };
        }

        const timestamp = now();
        const maxBytes = source.tier === 'official'
            ? SUBSCRIPTION_REGISTRY_LIMITS.maxOfficialBytes
            : SUBSCRIPTION_REGISTRY_LIMITS.maxCommunityBytes;

        const headers: Record<string, string> = {Accept: 'application/json'};
        if (source.active?.etag) {
            headers['If-None-Match'] = source.active.etag;
        }

        let response: Response;
        try {
            response = await ports.fetch(source.url, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                headers,
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            const isTimeout = error instanceof Error && error.name === 'TimeoutError';
            return failOne(registry, source, isTimeout ? 'timeout' : 'network-error', timestamp);
        }

        if (response.redirected) {
            await discardBody(response);
            return failOne(registry, source, 'redirect-blocked', timestamp);
        }

        if (response.status === 304) {
            await discardBody(response);
            const updated = recordSubscriptionNotModified(
                registry,
                source.id,
                timestamp,
                response.headers.get('etag'),
            ) as {ok: true; value: SiteRuleSubscriptionRegistry};
            await ports.writeRegistry(updated.value);
            return {
                registry: updated.value,
                result: {
                    sourceId: source.id,
                    tier: source.tier,
                    status: 'not-modified',
                    version: source.active?.version,
                },
            };
        }

        if (!response.ok) {
            await discardBody(response);
            return failOne(registry, source, `http-${response.status}`, timestamp);
        }

        const body = await readBoundedResponseText(response, maxBytes);
        if (!body.ok) {
            return failOne(registry, source, body.reason, timestamp);
        }

        const extracted = extractRemotePayload(body.text, source.active?.version ?? 0, response.headers);
        if (!extracted.ok) {
            return failOne(registry, source, extracted.reason, timestamp);
        }

        const validated = validateSiteRulePack(extracted.value.packCandidate, source.tier, protectedRuleIds);
        if (!validated.ok) {
            return failOne(registry, source, `invalid-pack:${validated.issues[0]!.path}`, timestamp);
        }

        const committed = commitSubscriptionSnapshot(registry, source.id, {
            rawText: extracted.value.rawPackText,
            pack: validated.pack,
            version: extracted.value.version,
            etag: response.headers.get('etag'),
            expectedSha256: extracted.value.expectedSha256,
            now: timestamp,
            protectedRuleIds,
        });
        if (!committed.ok) {
            return failOne(registry, source, committed.reason, timestamp);
        }

        await ports.writeRegistry(committed.value);
        return {
            registry: committed.value,
            result: {
                sourceId: source.id,
                tier: source.tier,
                status: 'updated',
                version: extracted.value.version,
            },
        };
    };

    return {
        getRegistry: () => ports.readRegistry(),

        async addSource(input: RegisterSubscriptionInput): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> {
            const registry = await ports.readRegistry();
            return persistMutation(registerSubscriptionSource(registry, input));
        },

        async removeSource(sourceId: string): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> {
            const registry = await ports.readRegistry();
            return persistMutation(removeSubscriptionSource(registry, sourceId));
        },

        async setSourceEnabled(
            sourceId: string,
            enabled: boolean,
        ): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> {
            const registry = await ports.readRegistry();
            return persistMutation(setSubscriptionSourceEnabled(registry, sourceId, enabled));
        },

        async rollbackSource(sourceId: string): Promise<SubscriptionMutationResult<SiteRuleSubscriptionRegistry>> {
            const registry = await ports.readRegistry();
            return persistMutation(rollbackSubscriptionSource(registry, sourceId, now()));
        },

        async refreshSource(sourceId: string): Promise<RefreshSourceResult> {
            const registry = await ports.readRegistry();
            const source = registry.sources.find((item) => item.id === sourceId);
            if (!source) {
                return {sourceId, tier: 'community', status: 'failed', reason: 'source-not-found'};
            }
            const {result} = await refreshOneSource(registry, source);
            return result;
        },

        async refreshAll(): Promise<RefreshSourceResult[]> {
            let registry = await ports.readRegistry();
            const results: RefreshSourceResult[] = [];
            for (const source of [...registry.sources]) {
                const outcome = await refreshOneSource(registry, source);
                registry = outcome.registry;
                results.push(outcome.result);
            }
            return results;
        },

        async getMergedPack(options: {
            builtinPack?: SiteRulePack | null;
            userPack?: SiteRulePack | null;
            disabledRuleIds?: readonly string[];
        } = {}): Promise<SiteRulePack> {
            const registry = await ports.readRegistry();
            return mergeSubscriptionRulePacks({
                registry,
                builtinPack: options.builtinPack,
                userPack: options.userPack,
                disabledRuleIds: options.disabledRuleIds,
                protectedRuleIds,
            });
        },
    };
}
