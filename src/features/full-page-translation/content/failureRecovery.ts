/**
 * @file src/features/full-page-translation/content/failureRecovery.ts
 * 文件职责：将全文翻译失败诊断归类为简洁稳定的失败原因，并在不改动用户默认配置的前提下挑选可用的备用翻译服务与临时重试快照。
 * 主要内容：提供 classifyFullPageFailureReason、resolveFullPageFallbackService 与 createFallbackTranslationConfigSnapshot；排除已失败、已停用、不可用或缺少凭据的服务，离线场景仅允许本地/浏览器内置服务作为备用。
 * 模块边界：只做纯诊断映射、备用服务筛选与临时快照构造，不修改全局 config.service，不直接操作 DOM 或发起网络请求。
 */
import type {Config} from '@/src/core/config/model';
import {services, servicesType} from '@/src/core/config/catalog';
import {serviceOptions} from '@/src/core/config/catalog/options';
import {getCustomOpenAIProvider, getCustomOpenAIProviderLabel, isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {normalizeUiLanguage, translateLegacyText} from '@/src/core/i18n';
import type {Diagnostic, DiagnosticCode} from '@/src/services/diagnostics';
import {isTranslationServiceAvailable} from '@/src/services/translation/capabilities';
import {
    BROWSER_TRANSLATION_PREPARATION_REQUIRED,
    BROWSER_TRANSLATION_UNAVAILABLE,
} from '@/src/services/translation/errors';
import type {FullPageSession} from './fullPageSession';
import type {FullPageFailureReason, FullPageFallbackService} from '../progress';
import {captureFullPageTranslationConfig, type FullPageTranslationConfigSnapshot} from './translationRequest';

const SERVICE_LABEL_MAP: ReadonlyMap<string, string> = new Map(
    serviceOptions.filter(item => !item.disabled).map(item => [item.value, item.label]),
);

const LOCAL_FALLBACK_CANDIDATES: readonly string[] = [
    services.chromeTranslator,
    services.localTranslation,
];

const BUILTIN_ZERO_KEY_FALLBACKS: readonly string[] = [
    services.microsoft,
    services.google,
    services.bilibili,
    services.myMemory,
];

/** 将诊断码归一化为面向进度面板的简洁失败类别；取消、无正文与同语种跳过不视为段落失败。 */
export function classifyFullPageFailureReason(
    diagnostic?: Pick<Diagnostic, 'code'>,
): FullPageFailureReason | undefined {
    const code = diagnostic?.code;
    if (!code || code === 'cancelled' || code === 'no-content' || code === 'same-target-language') return undefined;
    if (code === 'rate-limit') return 'rate-limit';
    if (code === 'timeout') return 'timeout';
    if (code === 'authentication' || code === 'model-configuration' || code === 'configuration') return 'auth';
    if (code === 'network' || code === 'offline') return 'network';
    if (code === 'provider'
        || code === BROWSER_TRANSLATION_PREPARATION_REQUIRED
        || code === BROWSER_TRANSLATION_UNAVAILABLE) {
        return 'service-unavailable';
    }
    return 'unknown';
}

function hasConfiguredCredentialFlag(service: string, source: Config): boolean {
    return source.configuredCredentialServices?.[service] === true;
}

function hasExplicitCredential(service: string, source: Config): boolean {
    if (hasConfiguredCredentialFlag(service, source)) return true;
    if (source.token?.[service]?.trim()) return true;
    if (service === services.youdao && source.youdaoAppKey?.trim() && source.youdaoAppSecret?.trim()) return true;
    if (servicesType.isTencent(service) && source.tencentSecretId?.trim() && source.tencentSecretKey?.trim()) return true;
    return false;
}

function isHealthyFallbackCandidate(
    service: string,
    source: Config,
    excludedServices: ReadonlySet<string>,
): boolean {
    if (!service || excludedServices.has(service)) return false;
    if (isTranslationServiceDisabled(source.disabledTranslationServices, service)) return false;
    if (!isTranslationServiceAvailable(service)) return false;
    if (isCustomOpenAIProviderId(service) && !getCustomOpenAIProvider(source.customOpenAIProviders, service)) return false;
    if (!hasConfiguredCredentialFlag(service, source) && getMissingCredentialMessage(service, source)) return false;
    return true;
}

function resolveFallbackServiceLabel(service: string, source: Config): string {
    if (isCustomOpenAIProviderId(service)) {
        return getCustomOpenAIProviderLabel(source.customOpenAIProviders, service);
    }
    return translateLegacyText(SERVICE_LABEL_MAP.get(service)!, normalizeUiLanguage(source.uiLanguage));
}

/** 按免费池 → 其他已配置凭据服务 → 免密钥直连服务的顺序挑选一个与失败服务不同的健康备用引擎。 */
export function resolveFullPageFallbackService(
    source: Config,
    excludedServices: ReadonlySet<string>,
    diagnosticCode?: DiagnosticCode,
): FullPageFallbackService | undefined {
    if (diagnosticCode === 'offline') {
        for (const candidate of LOCAL_FALLBACK_CANDIDATES) {
            if (isHealthyFallbackCandidate(candidate, source, excludedServices)) {
                return {id: candidate, label: resolveFallbackServiceLabel(candidate, source)};
            }
        }
        return undefined;
    }

    const candidates: string[] = [services.freeTranslation];
    for (const option of serviceOptions) {
        if (option.disabled) continue;
        if (hasExplicitCredential(option.value, source)) candidates.push(option.value);
    }
    for (const provider of source.customOpenAIProviders ?? []) {
        if (hasExplicitCredential(provider.id, source)) candidates.push(provider.id);
    }
    candidates.push(...BUILTIN_ZERO_KEY_FALLBACKS);

    const seen = new Set<string>();
    for (const candidate of candidates) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (isHealthyFallbackCandidate(candidate, source, excludedServices)) {
            return {id: candidate, label: resolveFallbackServiceLabel(candidate, source)};
        }
    }
    return undefined;
}

/** 为失败段落构造临时备用服务快照，保留原会话的语种、样式与展示模式，绝不改动全局默认服务。 */
export function createFallbackTranslationConfigSnapshot(
    sessionConfig: FullPageTranslationConfigSnapshot,
    fallbackServiceId: string,
): FullPageTranslationConfigSnapshot {
    const captured = captureFullPageTranslationConfig({
        service: fallbackServiceId,
        targetLanguage: sessionConfig.targetLanguage,
        displayMode: sessionConfig.displayMode,
        ...(sessionConfig.glossaryIds ? {glossaryIds: sessionConfig.glossaryIds} : {}),
        ...(sessionConfig.profileId ? {profileId: sessionConfig.profileId} : {}),
    });
    return {
        ...captured,
        sourceLanguage: sessionConfig.sourceLanguage,
        sourceLanguageOnly: sessionConfig.sourceLanguageOnly,
        excludedLanguages: sessionConfig.excludedLanguages ? [...sessionConfig.excludedLanguages] : captured.excludedLanguages,
        style: sessionConfig.style,
        longParagraphLineBreak: sessionConfig.longParagraphLineBreak,
        translationBeforeOriginal: sessionConfig.translationBeforeOriginal,
        ...(sessionConfig.displayModeOverridden ? {displayModeOverridden: true as const} : {displayModeOverridden: undefined}),
    };
}

/** 仅对当前会话中处于失败态的段落按健康备用引擎发起局部重试，不改写用户默认服务。 */
export function runFullPageFallbackRetry(
    session: Pick<FullPageSession, 'failedServices' | 'translationConfig' | 'pendingFallbackConfig'>,
    source: Config,
    diagnosticCode: DiagnosticCode | undefined,
    retryAll: () => number,
): number {
    const excluded = new Set([session.translationConfig.service, ...session.failedServices]);
    const fallback = resolveFullPageFallbackService(source, excluded, diagnosticCode);
    if (!fallback) return 0;
    session.pendingFallbackConfig = createFallbackTranslationConfigSnapshot(session.translationConfig, fallback.id);
    try {
        return retryAll();
    } finally {
        session.pendingFallbackConfig = undefined;
    }
}
