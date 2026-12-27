/**
 * @file src/features/video-subtitle/background/bilibiliReferrer.ts
 * 文件职责：为后台或 Offscreen 读取 B 站官方 DASH 音轨 CDN 临时注入 Referer 请求头，处理防盗链校验。
 * 主要内容：仅允许 HTTPS 的 bilivideo.com / bilivideo.cn / hdslb.com 无凭据无自定义端口地址，使用独立 session rule 串行绑定扩展发起者与 GET xmlhttprequest/other 请求并在 finally 立即移除；在不支持 DNR updateSessionRules 的环境（如 Safari/iOS）优雅透传给调用方。
 * 模块边界：不附带 Cookie，不修改响应或 CORS，不绕过登录或 DRM 限制；仅负责临时 Referer 规则生命周期。
 */
import type {DeclarativeNetRequest} from 'webextension-polyfill';

export const BILIBILI_AUDIO_REFERRER_RULE_ID = 2_001_461;
const BILIBILI_AUDIO_REFERRER_LEASE_BASE_RULE_ID = 2_001_462;
export const BILIBILI_AUDIO_REQUEST_DOMAINS = ['bilivideo.com', 'bilivideo.cn', 'hdslb.com'] as const;
export const BILIBILI_AUDIO_REFERRER = 'https://www.bilibili.com/';

type RulesPort = Pick<typeof browser.declarativeNetRequest, 'updateSessionRules'>;
type SessionRule = DeclarativeNetRequest.Rule;
let tail: Promise<unknown> = Promise.resolve();
let leaseTail: Promise<unknown> = Promise.resolve();
let nextLeaseRuleId = BILIBILI_AUDIO_REFERRER_LEASE_BASE_RULE_ID;
const recycledLeaseRuleIds: number[] = [];
const activeLeaseRules = new Map<string, {ruleId: number; count: number}>();

function createReferrerRule(ruleId: number, normalizedUrl: string, extensionId: string): SessionRule {
    return {
        id: ruleId,
        priority: 1,
        action: {
            type: 'modifyHeaders',
            requestHeaders: [{header: 'Referer', operation: 'set', value: BILIBILI_AUDIO_REFERRER}],
        },
        condition: {
            regexFilter: `^${normalizedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
            initiatorDomains: [extensionId],
            requestDomains: [...BILIBILI_AUDIO_REQUEST_DOMAINS],
            requestMethods: ['get'],
            resourceTypes: ['xmlhttprequest', 'other'],
        },
    };
}

function enqueueLeaseMutation<T>(fn: () => Promise<T>): Promise<T> {
    const result = leaseTail.then(fn);
    leaseTail = result.then(() => undefined, () => undefined);
    return result;
}

function parseEligibleBilibiliAudioUrl(source: string): string | null {
    try {
        const parsed = new URL(source);
        if (parsed.protocol === 'https:'
            && !parsed.port
            && !parsed.username
            && !parsed.password
            && /(?:^|\.)(?:bilivideo\.com|bilivideo\.cn|hdslb\.com)$/.test(parsed.hostname)) {
            return parsed.href;
        }
    } catch { /* 非 B 站官方音频地址不安装临时 Referer 规则。 */ }
    return null;
}

export function isEligibleBilibiliAudioUrl(source: string): boolean {
    return parseEligibleBilibiliAudioUrl(source) !== null;
}

export function canUseBilibiliAudioReferrer(api?: RulesPort): boolean {
    const port = api ?? (globalThis as {browser?: {declarativeNetRequest?: RulesPort}}).browser?.declarativeNetRequest;
    return typeof port?.updateSessionRules === 'function';
}

export function withBilibiliAudioReferrer<T>(
    url: string,
    operation: () => Promise<T>,
    api?: RulesPort,
    extensionId?: string,
): Promise<T> {
    const normalizedUrl = parseEligibleBilibiliAudioUrl(url);
    if (!normalizedUrl) return operation();
    const port = api ?? (globalThis as {browser?: {declarativeNetRequest?: RulesPort}}).browser?.declarativeNetRequest;
    if (typeof port?.updateSessionRules !== 'function') return operation();
    const id = extensionId ?? new URL(browser.runtime.getURL('')).hostname;
    const rule = createReferrerRule(BILIBILI_AUDIO_REFERRER_RULE_ID, normalizedUrl, id);
    const result = tail.then(async () => {
        await port.updateSessionRules({removeRuleIds: [BILIBILI_AUDIO_REFERRER_RULE_ID], addRules: [rule]});
        try {
            return await operation();
        } finally {
            await port.updateSessionRules({removeRuleIds: [BILIBILI_AUDIO_REFERRER_RULE_ID]});
        }
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
}

/**
 * 面向长时流式请求（如 streamDirectMediaAsr）的引用计数 DNR Referer 租约。
 * 仅在规则增删瞬间串行化，不持有 withBilibiliAudioReferrer 的全局互斥锁，避免阻塞并发音频分片请求。
 */
export async function withBilibiliAudioReferrerLease<T>(
    url: string,
    operation: () => Promise<T>,
    api?: RulesPort,
    extensionId?: string,
): Promise<T> {
    const normalizedUrl = parseEligibleBilibiliAudioUrl(url);
    if (!normalizedUrl) return operation();
    const port = api ?? (globalThis as {browser?: {declarativeNetRequest?: RulesPort}}).browser?.declarativeNetRequest;
    if (typeof port?.updateSessionRules !== 'function') return operation();
    const id = extensionId ?? new URL(browser.runtime.getURL('')).hostname;
    const ruleId = await enqueueLeaseMutation(async () => {
        const existing = activeLeaseRules.get(normalizedUrl);
        if (existing) {
            existing.count += 1;
            return existing.ruleId;
        }
        const allocatedId = recycledLeaseRuleIds.pop() ?? nextLeaseRuleId++;
        const rule = createReferrerRule(allocatedId, normalizedUrl, id);
        await port.updateSessionRules({removeRuleIds: [allocatedId], addRules: [rule]});
        activeLeaseRules.set(normalizedUrl, {ruleId: allocatedId, count: 1});
        return allocatedId;
    });
    try {
        return await operation();
    } finally {
        await enqueueLeaseMutation(async () => {
            const existing = activeLeaseRules.get(normalizedUrl)!;
            existing.count -= 1;
            if (existing.count > 0) return;
            activeLeaseRules.delete(normalizedUrl);
            recycledLeaseRuleIds.push(ruleId);
            await port.updateSessionRules({removeRuleIds: [ruleId]});
        });
    }
}
