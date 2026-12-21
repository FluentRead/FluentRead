/**
 * @file src/services/translation/privacyProtection.ts
 * 文件职责：将本地隐私防护接入统一翻译 provider 边界，覆盖正文、批次、上下文、摘要与自定义提示词。
 * 主要内容：每次调用使用独立会话，文本槽分别校验，敏感词不传递给 provider；图片输入明确拒绝，异常与重试不能绕过脱敏；向可选旁路回调交付仅含不可逆星号摘要与类别计数的防护活动事件。
 * 模块边界：只转换冻结的请求和配置，不调用网络、不写缓存；broker 负责调度、截止时间、统计及 finally 清理，术语保护在脱敏之后继续执行。
 */
import {createPrivacySession} from '@/src/core/privacy/session';
import type {PrivacyActivityAction, PrivacyActivityInput} from '@/src/core/privacy/activity';
import {normalizePrivacyPolicy, PrivacyProtectionError, type PrivacyProtectionPolicy} from '@/src/core/privacy/policy';
import {isSensitiveConfigKey} from '@/src/core/config/sensitiveKeys';
import {parseTranslationSlots, serializeTranslationSlots} from '@/src/core/translation/slotProtocol';
import {attachTranslationProviderConfig, getTranslationGlossarySourceSlots, getTranslationImageInput, getTranslationSnapshotBase, isPrivacyImageInputAllowed} from './requestSnapshot';
import type {TranslationProviderConfigSnapshot, TranslationRequestMessage} from './types';

export type PrivacyActivityObserver = (event: PrivacyActivityInput) => void;

const normalizedPolicyCache = new WeakMap<PrivacyProtectionPolicy, PrivacyProtectionPolicy>();
const cleanFrozenTemplatesCache = new WeakMap<TranslationProviderConfigSnapshot, Map<string, {
    readonly system_role: Readonly<Record<string, string>>;
    readonly user_role: Readonly<Record<string, string>>;
    readonly customBody: Readonly<Record<string, string>>;
}>>();

function isDeeplyFrozenPolicy(policy: PrivacyProtectionPolicy): boolean {
    return Object.isFrozen(policy)
        && Array.isArray(policy.categories)
        && Object.isFrozen(policy.categories);
}

function getNormalizedPolicy(policy: PrivacyProtectionPolicy): PrivacyProtectionPolicy {
    if (!isDeeplyFrozenPolicy(policy)) return normalizePrivacyPolicy(policy);
    let normalized = normalizedPolicyCache.get(policy);
    if (!normalized) {
        normalized = normalizePrivacyPolicy(policy);
        normalizedPolicyCache.set(policy, normalized);
    }
    return normalized;
}

function isFrozenTemplateConfig(current: TranslationProviderConfigSnapshot): boolean {
    return Object.isFrozen(current)
        && Boolean(current.privacyProtection && isDeeplyFrozenPolicy(current.privacyProtection))
        && Object.isFrozen(current.privacyProtectionSecretTerms)
        && Object.isFrozen(current.system_role)
        && Object.isFrozen(current.user_role)
        && Object.isFrozen(current.customBody);
}

function emitSafely(observer: PrivacyActivityObserver | undefined, event: PrivacyActivityInput): void {
    if (!observer) return;
    try {
        observer(event);
    } catch {
        // 旁路观测异常不能影响隐私防护与翻译主流程。
    }
}

export function preparePrivacyRequest<T extends TranslationRequestMessage>(
    message: T,
    current: TranslationProviderConfigSnapshot,
    onActivity?: PrivacyActivityObserver,
) {
    if (!current.privacyProtection?.enabled) return {message, config: current, restore: (result: unknown) => result, restoreSlot: (_index: number, result: unknown) => result, dispose() {}};
    const service = message.serviceOverride || current.service;
    if (getTranslationImageInput(message) && !isPrivacyImageInputAllowed(message)) {
        emitSafely(onActivity, {action: 'image-blocked', serviceId: service, hitCount: 1});
        throw new PrivacyProtectionError('PRIVACY_IMAGE_BLOCKED');
    }
    const policy = getNormalizedPolicy(current.privacyProtection);
    const session = createPrivacySession(policy, current.privacyProtectionSecretTerms);
    let reported = false;
    function reportSession(action: PrivacyActivityAction): void {
        if (reported) return;
        const summary = session.summary;
        if (action === 'masked' && summary.hitCount === 0) return;
        reported = true;
        emitSafely(onActivity, {
            action,
            serviceId: service,
            hitCount: summary.hitCount,
            categoryCounts: summary.categoryCounts,
            samples: summary.samples,
        });
    }
    try {
        const summary = 'summaryPrompt' in message && typeof message.summaryPrompt === 'string' && Boolean(message.summaryPrompt.trim());
        const slots = typeof message.origin === 'string' ? getTranslationGlossarySourceSlots(message.origin) : undefined;
        const sources = slots?.texts ?? (Array.isArray(message.origin) ? message.origin : [message.origin]);
        const packets = sources.map(text => session.mask(text));
        const nonce = slots?.packet.starts[0].slice('___FLUENTREAD_'.length, -'_0_BEGIN___'.length);
        const origin = slots ? serializeTranslationSlots(packets.map(packet => packet.text), nonce).payload
            : Array.isArray(message.origin) ? packets.map(packet => packet.text) : packets[0].text;
        const sanitized = {...message, origin} as T;
        // 所有可进入提示词的数据字段都按同一映射处理，不扫描语言/模型标识或认证头。
        const fields = ['context', 'pageContext', 'discourseContext', 'subtitleContext', 'sourceLanguageDetectionText', 'summaryPrompt', 'summarySystemPrompt'] as const;
        for (const key of fields) {
            const value = (message as unknown as Record<string, unknown>)[key];
            if (typeof value === 'string') (sanitized as unknown as Record<string, unknown>)[key] = session.mask(value).text;
        }
        // 只处理实际服务的模板。其他服务的私密提示词既不需要扫描，也不能触发本次阻止模式。
        const templateCacheOwner = getTranslationSnapshotBase(current);
        const canReuseCleanTemplates = isFrozenTemplateConfig(templateCacheOwner);
        let templateMaps = canReuseCleanTemplates ? cleanFrozenTemplatesCache.get(templateCacheOwner)?.get(service) : undefined;
        if (!templateMaps) {
            const hitsBeforeTemplates = session.summary.hitCount;
            const maskMap = (mapping: Record<string, string>, transform = (value: string) => session.mask(value).text) =>
                Object.freeze({[service]: mapping[service] ? transform(mapping[service]) : ''});
            const maskBody = (value: string) => {
                let body: unknown;
                try {body = JSON.parse(value);} catch {return session.mask(value).text;}
                // JSON 转义必须先解码；对有明确秘密语义的键保护完整值，包括空格与引号。
                return JSON.stringify(body, (key, field) => {
                    const secret = policy.categories.includes('secret')
                        && (isSensitiveConfigKey(key) || /^(?:otp|验证码|密码|密钥)$/u.test(key));
                    return typeof field === 'string' || secret && typeof field === 'number'
                        ? session.mask(String(field), secret ? 'secret' : undefined).text : field;
                });
            };
            templateMaps = {
                system_role: maskMap(current.system_role),
                user_role: maskMap(current.user_role),
                customBody: maskMap(current.customBody, maskBody),
            };
            // 仅当冻结配置的模板零命中时复用已净化映射，含敏感词的模板仍逐请求独立生成随机占位符。
            if (canReuseCleanTemplates && session.summary.hitCount === hitsBeforeTemplates) {
                let byService = cleanFrozenTemplatesCache.get(templateCacheOwner);
                if (!byService) {
                    byService = new Map();
                    cleanFrozenTemplatesCache.set(templateCacheOwner, byService);
                }
                byService.set(service, templateMaps);
            }
        }
        const config = Object.freeze({...current,
            system_role: templateMaps.system_role, user_role: templateMaps.user_role,
            customBody: templateMaps.customBody,
            privacyProtectionSecretTerms: Object.freeze([]),
            glossaryProtectedTokens: Object.freeze([...(current.glossaryProtectedTokens ?? []), ...session.tokens]),
        });
        return {
            message: attachTranslationProviderConfig(sanitized, config), config,
            restore(result: unknown): unknown {
                try {
                    let restored: unknown;
                    if (slots) {
                        const outputs = typeof result === 'string' ? parseTranslationSlots(slots.packet, result) : null;
                        if (!outputs) throw new PrivacyProtectionError('PRIVACY_RESTORE_FAILED');
                        restored = serializeTranslationSlots(outputs.map((text, index) => session.restore(text, packets[index])), nonce).payload;
                    } else if (!Array.isArray(message.origin)) {
                        restored = session.restore(result, packets[0], summary);
                    } else {
                        if (!Array.isArray(result) || result.length !== packets.length) throw new PrivacyProtectionError('PRIVACY_RESTORE_FAILED');
                        restored = result.map((text, index) => session.restore(text, packets[index]));
                    }
                    reportSession('masked');
                    return restored;
                } catch (error) {
                    if (error instanceof PrivacyProtectionError && error.code === 'PRIVACY_RESTORE_FAILED') {
                        reportSession('restore-failed');
                    }
                    throw error;
                }
            },
            restoreSlot(index: number, result: unknown): unknown {
                if (!Array.isArray(message.origin)) {
                    if (index !== 0) throw new PrivacyProtectionError('PRIVACY_RESTORE_FAILED');
                    return session.restore(result, packets[0], summary);
                }
                if (!Number.isInteger(index) || index < 0 || index >= packets.length) {
                    throw new PrivacyProtectionError('PRIVACY_RESTORE_FAILED');
                }
                return session.restore(result, packets[index]!);
            },
            dispose() {
                reportSession('masked');
                session.dispose();
            },
        };
    } catch (error) {
        if (error instanceof PrivacyProtectionError && error.code === 'PRIVACY_CONTENT_BLOCKED') {
            reportSession('blocked');
        } else if (error instanceof PrivacyProtectionError && error.code === 'PRIVACY_CAPACITY_EXCEEDED') {
            reportSession('capacity-exceeded');
        }
        session.dispose();
        throw error;
    }
}
