/**
 * @file src/providers/translation/free-translation.ts
 * 服务启用：冻结配置中的全局关闭项不参与权重、自动候选或单路检查，原免费池选择与健康记录保留。
 * 文件职责：按冻结的用户设置编排免费翻译服务组合，并接入有界请求、取消和跨段冷却。
 * 主要内容：冻结匿名请求配置和共享预算；Safari 每次请求读取临时域授权集合，未授权候选不入池、不计健康，单服务检查同样拦截；多线路时按目标/源语言预过滤 360 非中英方向、Yandex/Wikimedia MinT/词霸/Glosbe 繁体目标及讯飞听见/LINDAT/TartuNLP/Mirai 不支持方向，单线路保留直调返回准确 400；向 Google 单条及 owner 批量透传剩余单次超时预算；同图多行批次采用三层兜底与本地策略记忆（首层单线路合批保持术语一致，微软/谷歌/讯飞听见/Vivaldi 原生合批、单文本线路按预算组装多句换行合批，按本地记住的 normal/reduced/disabled 策略自动缩块或直走逐句并在 TTL 到期后单探测重置；失败时保留已完成分块，二层按 4 条小组跨线路并发补齐剩余槽位并支持短冷却窗口恢复，三层降级逐句跨池兜底）；文档合批保留完整混合池，原生候选消费有界全组、其他候选只消费首段并继续余槽，普通调用沿用原分组条件和冻结的服务合批偏好；逐槽验证术语、文档标签、语言和原文回显，图片文字的内部策略接受有效原样结果且不继续换线，保持线路健康、间隔、取消及真实字符统计；向免费池与子服务传递真实在途租约，使取消后的迟到传输继续受候选、总池和后台并发约束；单服务检查不换线。
 * 模块边界：只装配已有 provider；健康状态与并发调度由 freeFallback 服务持有。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {normalizeLanguageCode} from '@/src/core/language/codes';
import {validateGlossaryProtectedTokens} from '@/src/core/glossary';
import {validateDocumentTranslationResult} from '@/src/services/translation/glossaryProtection';
import {translateMicrosoftTexts} from './microsoft';
import {translateGoogleText, translateGoogleOwnerTexts, translateGoogleTexts} from './google';
import {inferGoogleImageLabelSlots} from './googleImageContext';
import {translateFreeWebText} from './free-web';
import {translateFreeChineseWebText} from './free-chinese-web';
import {translateOfficialFreeWebProvider} from './free-official-web';
import {translatePublicFreeWebProvider} from './free-public-web';
import {
    isKnownUnsupportedIflyrecDirection,
    isKnownUnsupportedLindatDirection,
    isKnownUnsupportedMiraiDirection,
    isKnownUnsupportedTartuNlpDirection,
    translateExtendedFreeWebProvider,
    translateIflyrecBatch,
    translateVivaldiBatch,
} from './free-extended-web';
import myMemory from './mymemory';
import {translateBilibiliFree} from './bilibili-free';
import {services} from '@/src/core/config/catalog';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {urls} from '@/src/core/config/constants';
import {DEFAULT_DEEPLX_ENDPOINT} from '@/src/core/config/deeplx';
import {
    FREE_TRANSLATION_PROVIDERS,
    FREE_TRANSLATION_TOTAL_TIMEOUT_MS,
    isFreeTranslationProviderId,
    normalizeFreeTranslationOrder,
    normalizeFreeTranslationTimeoutMs,
    normalizeFreeTranslationCooldownMs,
    normalizeFreeTranslationMode,
} from '@/src/core/config/freeTranslation';
import {abortErrorFromSignal} from '@/src/platform/http/runtime';
import {isTranslationServiceDisabled, TRANSLATION_SERVICE_DISABLED_MESSAGE} from '@/src/core/config/serviceAvailability';
import {isFreeProviderAllowed, readFreePoolAccess, requireFreeProviderAccess, type FreePoolAccess} from '@/src/platform/browser/freeProviderPermissions';
import {freeTranslationHealthStorage} from '@/src/platform/storage/freeTranslationHealthStorage';
import {freeTranslationStrategyStorage} from '@/src/platform/storage/freeTranslationStrategyStorage';
import {createFreeFallbackRunner, UntranslatedFreeResultError, WrongLanguageFreeResultError, type FreeFallbackCandidate, type FreeFallbackLease} from '@/src/services/translation/freeFallback';
import {createFreeStrategyMemory, type FreeBatchStrategyMode, type FreeStrategyMemory, type PersistedFreeStrategyEntry} from '@/src/services/translation/freeStrategyMemory';
import {isClearlyWrongLanguageResponse, isLikelyUntranslatedResponse, isUnchangedTranslationResponse} from '@/src/core/translation/resultValidation';
import {hasTranslationContent} from '@/src/core/translation/result';
import {parseTranslationSlots, serializeTranslationSlots} from '@/src/core/translation/slotProtocol';
import {calculateFreeTranslationWeightSnapshot, type FreeTranslationWeightSnapshot} from '@/src/services/translation/freeWeights';
import {
    attachTranslationProviderConfig,
    attachTranslationRequestScheduler,
    createAnonymousFreeConfigSnapshot,
    getImageLabelSlots,
    requireTranslationProviderConfig,
    getTranslationRequestScheduler,
    reportTranslationBatchFailedSlot,
    reportTranslationRoute,
    isUnchangedTranslationResultAllowed,
    isImageTextBatch,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderConfigSnapshot, TranslationProviderRequest} from '@/src/services/translation/types';
import {
    documentFreeAttemptCharacters,
    runDocumentFreeNativeCandidate,
    serializeDocumentFreeFirstSlot,
    translateDocumentFreeGroups,
    translateDocumentFreeNativeGroups,
    translateDocumentFreeScalarSlots,
} from './documentFreeBatch';
import {
    getFreeImagePackLimits,
    groupFreeImageBackupIndices,
    groupPackedImageSources,
    parsePackedImageChunk,
    reduceFreeImagePackLimits,
    runProbedBoundedChunks,
    serializePackedImageChunk,
} from './freeImageBatch';

type FreeTranslationRequest = Omit<TranslationProviderRequest<string>, 'origin'>;
const FREE_TRANSLATION_DEADLINE = Symbol('free-translation-deadline');
const FREE_TRANSLATION_IMAGE_BACKUP_DEADLINE = Symbol('free-translation-image-backup-deadline');
const FREE_TRANSLATION_ACCESS = /* @__PURE__ */ Symbol('free-translation-access');
// 所有内部调用均先经过 prepareRequest；分组与恢复沿用必填的同一截止时间。
type FrozenRequest = FreeTranslationRequest & {
    readonly [FREE_TRANSLATION_DEADLINE]: number;
    readonly [FREE_TRANSLATION_IMAGE_BACKUP_DEADLINE]: number;
};
// 非 Safari 不创建权限快照；Safari 的唯一入口在查询成功后附加授权集合。
type PreparedRequest = FrozenRequest & {readonly [FREE_TRANSLATION_ACCESS]?: FreePoolAccess};
type FreeProviderId = typeof FREE_TRANSLATION_PROVIDERS[number]['id'];

export const FREE_TRANSLATION_BATCH_CONCURRENCY = 6;
const FREE_TRANSLATION_FIRST_GROUP_MAX_SLOTS = 8;
const FREE_TRANSLATION_GROUP_MAX_SLOTS = 16;
const FREE_TRANSLATION_DOCUMENT_GROUP_MAX_SLOTS = 24;
const FREE_TRANSLATION_GROUP_MAX_CHARACTERS = 4_000;
const FREE_TRANSLATION_GOOGLE_LABEL_SLOTS = 32;
const FREE_TRANSLATION_GOOGLE_LABEL_CHARACTERS = 8_000;
const FREE_TRANSLATION_REDUCED_NATIVE_SLOTS = 4;
const FREE_TRANSLATION_REDUCED_NATIVE_CHARACTERS = 1_000;
const FREE_TRANSLATION_IMAGE_BACKUP_TIMEOUT_MS = 45_000;
const FREE_TRANSLATION_IMAGE_BACKUP_MAX_COOLDOWN_WAIT_MS = 5_000;
const HIGH_INTERVAL_FREE_PROVIDERS = new Set<string>([
    'myMemory', 'laraFree', 'wikimediaMintFree', 'glosbeFree', 'lindatFree', 'tartuNlpFree', 'vivaldiFree', 'duckDuckGoFree', 'miraiFree',
]);
const FREE_PROVIDER_BY_ID = new Map<string, typeof FREE_TRANSLATION_PROVIDERS[number]>(
    FREE_TRANSLATION_PROVIDERS.map(item => [item.id, item]),
);
const STATIC_FREE_PROVIDER_IDENTITIES = new Map<string, string>(
    FREE_TRANSLATION_PROVIDERS
        .filter(item => item.id !== services.myMemory)
        .map(item => [item.id, `${item.id}:${sha256Hex(JSON.stringify([item.id]))}`]),
);
let cachedMyMemoryEmail: string | undefined | null = null;
let cachedMyMemoryIdentity = '';
const runFallback = createFreeFallbackRunner(FREE_TRANSLATION_BATCH_CONCURRENCY, {persistence: freeTranslationHealthStorage});
let strategyMemoryInstance: FreeStrategyMemory | undefined;
function getStrategyMemory(): FreeStrategyMemory {
    return (strategyMemoryInstance ??= createFreeStrategyMemory({persistence: freeTranslationStrategyStorage}));
}

/** 读取当前本地记住的免费线路合批降级策略快照（不含用户原文或凭据）。 */
export function getFreeTranslationStrategySnapshot(): Promise<readonly PersistedFreeStrategyEntry[]> {
    return import.meta.env.BROWSER === 'userscript' ? Promise.resolve([]) : getStrategyMemory().getSnapshot();
}

/** 立即重置单条或全部免费线路的本地合批降级策略，供手动恢复或排障使用。 */
export function resetFreeTranslationStrategy(providerId?: string): Promise<void> {
    return import.meta.env.BROWSER === 'userscript' ? Promise.resolve() : getStrategyMemory().reset(providerId);
}
const textTranslator = <T extends string>(
    translate: (id: T, text: string, source: string, target: string, signal?: AbortSignal) => Promise<string>,
    ids: readonly T[],
): Array<[T, (request: TranslationProviderRequest<string>) => Promise<string>]> => ids.map(
    id => [id, request => translate(id, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal)],
);
const providerTranslator = <T extends string>(
    translate: (id: T, request: TranslationProviderRequest<string>) => Promise<string>,
    ids: readonly T[],
): Array<[T, (request: TranslationProviderRequest<string>) => Promise<string>]> => ids.map(
    id => [id, request => translate(id, request)],
);
const providerTranslators: Record<FreeProviderId, (request: TranslationProviderRequest<string>, lease?: FreeFallbackLease) => Promise<unknown>> = {
    microsoft: async (request, lease) => {
        const results = await translateMicrosoftTexts([request.origin], request.sourceLanguage!, request.targetLanguage!, request.abortSignal,
            true, lease ?? getTranslationRequestScheduler(request)?.lease);
        return results[0];
    },
    google: (request, lease) => {
        // Google 候选在免费池内 maxConcurrency 为 1，单条请求无法与其他免费池调用合并，关闭收集窗避免白等 120ms。
        return translateGoogleText(request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal,
            false, request.requestTimeoutMs,
            lease ?? getTranslationRequestScheduler(request)?.lease, request.priority);
    },
    myMemory,
    bilibiliFree: request => translateBilibiliFree(request),
    ...Object.fromEntries([
        ...textTranslator(translateFreeWebText, ['yandexFree', 'volcengineFree'] as const),
        ...textTranslator(translateFreeChineseWebText, ['youdaoFree', 'icibaFree'] as const),
        ...providerTranslator(translateOfficialFreeWebProvider, ['alibabaFree', 'laraFree'] as const),
        ...providerTranslator(translatePublicFreeWebProvider, ['so360Free', 'itranslateFree', 'translateComFree', 'ponsFree', 'wikimediaMintFree'] as const),
        ...providerTranslator(translateExtendedFreeWebProvider, ['iflyrecFree', 'glosbeFree', 'lindatFree', 'tartuNlpFree', 'vivaldiFree', 'duckDuckGoFree', 'miraiFree'] as const),
    ]),
} as Record<FreeProviderId, (request: TranslationProviderRequest<string>, lease?: FreeFallbackLease) => Promise<unknown>>;

function translatePackedProviderText(id: FreeProviderId, request: TranslationProviderRequest<string>): Promise<unknown> {
    if (id === 'bilibiliFree') return translateBilibiliFree(request, {strictLines: true});
    if (id === 'yandexFree' || id === 'volcengineFree') {
        return translateFreeWebText(id, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal, {splitLines: false});
    }
    if (id === 'youdaoFree' || id === 'icibaFree') {
        return translateFreeChineseWebText(id, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal, {splitLines: false});
    }
    if (id === 'alibabaFree' || id === 'laraFree') return translateOfficialFreeWebProvider(id, request, {splitLines: false});
    if (id === 'so360Free' || id === 'itranslateFree' || id === 'translateComFree' || id === 'ponsFree' || id === 'wikimediaMintFree') {
        return translatePublicFreeWebProvider(id, request, {splitLines: false});
    }
    return translateExtendedFreeWebProvider(id as Parameters<typeof translateExtendedFreeWebProvider>[0], request, {splitLines: false});
}

async function translateProviderText(id: FreeProviderId, message: TranslationProviderRequest<string>, lease?: FreeFallbackLease): Promise<unknown> {
    const request = {...message, serviceOverride: id};
    const translated = id === services.google || id === services.microsoft ? await providerTranslators[id](request, lease)
        : await providerTranslators[id](request);
    const result = validateProtectedResult(message.origin, translated, message);
    if (typeof result === 'string' && hasTranslationContent(result)
        && isUnchangedTranslationResultAllowed(message) && isUnchangedTranslationResponse(message.origin, result)) return result;
    if (typeof result === 'string' && isLikelyUntranslatedResponse(message.origin, result, message.targetLanguage!)) {
        throw new UntranslatedFreeResultError();
    }
    if (typeof result === 'string' && isClearlyWrongLanguageResponse(message.origin, result, message.targetLanguage!)) {
        throw new WrongLanguageFreeResultError();
    }
    return result;
}

/** 文本级协议不兼容只让本段换线，不暂停正常文字在同一服务上的翻译。 */
function validateProtectedResult(origin: string, result: unknown, message: TranslationProviderRequest<string>): unknown {
    try {
        const current = requireTranslationProviderConfig(message);
        validateGlossaryProtectedTokens(origin, result, current.glossaryProtectedTokens);
        return validateDocumentTranslationResult(current, origin, result, message.targetLanguage);
    } catch (error) {
        throw Object.assign(error as Error, {freeFailure: 'request'});
    }
}

/** 格式只属于本组，不因单槽空值、错位或类型异常暂停其他文本的正常线路。 */
class InvalidFreeGroupResultError extends Error {
    readonly freeFailure = 'request';
    constructor() { super('免费翻译分组返回格式或译文数量异常'); }
}

type NativeFreeBatchProviderId = 'microsoft' | 'google' | 'iflyrecFree' | 'vivaldiFree';

function isNativeFreeBatchProvider(id: string): id is NativeFreeBatchProviderId {
    return id === 'microsoft' || id === 'google' || id === 'iflyrecFree' || id === 'vivaldiFree';
}

function isNativeFreeBatchEnabledFor(id: string, current: TranslationProviderConfigSnapshot): id is NativeFreeBatchProviderId {
    return id === 'iflyrecFree' || id === 'vivaldiFree'
        || ((id === 'microsoft' || id === 'google') && isNativeTranslationBatchEnabled(id, current.nativeBatchTranslationEnabled));
}

const INJECTED_SLOT_MARKER_RE = /___FLUENTREAD_[a-z0-9_-]+_\d+_(?:BEGIN|END)___/giu;

function hasInjectedSlotMarker(source: string, translated: string): boolean {
    const lowerTranslated = translated.toLowerCase();
    if (!lowerTranslated.includes('___fluentread_')) return false;
    const lowerSource = source.toLowerCase();
    const matches = translated.match(INJECTED_SLOT_MARKER_RE);
    return Boolean(matches?.some(marker => !lowerSource.includes(marker.toLowerCase())));
}

function validateFreeGroupSlot(
    source: string, rawValue: unknown, message: TranslationProviderRequest<string>,
): string {
    const value = validateProtectedResult(source, rawValue, message);
    if (typeof value !== 'string' || !value.trim()) throw new InvalidFreeGroupResultError();
    if (!isUnchangedTranslationResultAllowed(message) || !isUnchangedTranslationResponse(source, value)) {
        if (isLikelyUntranslatedResponse(source, value, message.targetLanguage!)) throw new UntranslatedFreeResultError();
        if (isClearlyWrongLanguageResponse(source, value, message.targetLanguage!)) throw new WrongLanguageFreeResultError();
    }
    // provider 的边缘空白不能吞掉源槽缩进；纯空白槽已在 owner 本地保留。
    const content = source.trim();
    const prefix = source.slice(0, source.indexOf(content));
    const suffix = source.slice(prefix.length + content.length);
    return prefix + value.trim() + suffix;
}

function callNativeFreeBatch(
    id: NativeFreeBatchProviderId, message: TranslationProviderRequest<string>, sources: readonly string[],
    lease?: FreeFallbackLease, imageLabelSlots?: readonly number[],
): Promise<string[]> {
    if (id === 'microsoft') {
        return translateMicrosoftTexts([...sources], message.sourceLanguage!, message.targetLanguage!, message.abortSignal, true, lease);
    }
    if (id === 'google') {
        if (import.meta.env.BROWSER !== 'userscript' && imageLabelSlots?.length) {
            return translateGoogleTexts(
                sources, message.sourceLanguage!, message.targetLanguage!, message.abortSignal,
                message.requestTimeoutMs, true, lease, imageLabelSlots, message.priority,
            );
        }
        return message.priority
            ? translateGoogleOwnerTexts(
                sources, message.sourceLanguage!, message.targetLanguage!, message.abortSignal!, lease,
                message.requestTimeoutMs, message.priority,
            )
            : translateGoogleOwnerTexts(
                sources, message.sourceLanguage!, message.targetLanguage!, message.abortSignal!, lease,
                message.requestTimeoutMs,
            );
    }
    if (id === 'iflyrecFree') {
        return translateIflyrecBatch(sources, message.sourceLanguage!, message.targetLanguage!, message.abortSignal, lease);
    }
    return translateVivaldiBatch(sources, message.sourceLanguage!, message.targetLanguage!, message.abortSignal, lease);
}

async function translateNativeProviderTexts(
    id: NativeFreeBatchProviderId, message: TranslationProviderRequest<string>, sources: readonly string[],
    lease?: FreeFallbackLease, imageLabelSlots?: readonly number[],
): Promise<string[]> {
    // 只接原生数组 transport；不把文本适配器的串行 HTTP 压进同一 attempt。
    const result = await callNativeFreeBatch(id, message, sources, lease, imageLabelSlots);
    if (!Array.isArray(result) || result.length !== sources.length) throw new InvalidFreeGroupResultError();
    return sources.map((source, index) => validateFreeGroupSlot(source, result[index], message));
}

function packFreeGroupTranslations(
    packet: ReturnType<typeof serializeTranslationSlots>, translations: readonly string[],
): string {
    const nonce = packet.starts[0]!.slice('___FLUENTREAD_'.length, -'_0_BEGIN___'.length);
    const translatedPacket = serializeTranslationSlots(translations, nonce).payload;
    // 返回值仍使用同一槽协议；译文夹带本包标记时须在 candidate 内拒绝，才能按原池换线。
    if (!parseTranslationSlots(packet, translatedPacket)) throw new InvalidFreeGroupResultError();
    return translatedPacket;
}

async function translateNativeProviderGroup(
    id: NativeFreeBatchProviderId, message: TranslationProviderRequest<string>, sources: readonly string[],
    lease?: FreeFallbackLease,
): Promise<string> {
    const packet = serializeTranslationSlots(sources);
    const translations = await translateNativeProviderTexts(id, message, sources, lease);
    return packFreeGroupTranslations(packet, translations);
}

function coherentImageChunkConcurrency(id: FreeProviderId): number {
    if (HIGH_INTERVAL_FREE_PROVIDERS.has(id)) return 1;
    return id === 'google' || id === 'microsoft' ? 3 : 2;
}

function isPackedImageCompatibilityError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as {freeFailure?: unknown}).freeFailure === 'request');
}

function isAttemptTimeoutFailure(error: unknown, signal: AbortSignal, callerSignal: AbortSignal | undefined, attemptDeadline: number): boolean {
    if (callerSignal?.aborted) return false;
    if (signal.aborted && Date.now() >= attemptDeadline - 50) return true;
    const record = error && typeof error === 'object' ? error as {kind?: unknown; statusCode?: unknown} : undefined;
    return record?.kind === 'timeout' || record?.statusCode === 408 || record?.statusCode === 504;
}

/** 同图多行批次留在单条健康线路上完成，按本地策略记忆自动缩块或跳过不兼容合批，并实时保留已完成槽位供二层兜底复用。 */
async function translateCoherentImageProvider(
    id: FreeProviderId, message: PreparedRequest & {origin: string}, sources: readonly string[],
    signal: AbortSignal, attemptDeadline: number, callerSignal: AbortSignal | undefined,
    lease: FreeFallbackLease, scalarProviders: Set<string>, salvaged: Map<number, string>,
    imageLabelSlots?: readonly number[],
): Promise<string> {
    const current = requireTranslationProviderConfig(message);
    const packet = serializeTranslationSlots(sources);
    const baseConcurrency = coherentImageChunkConcurrency(id);
    const memory = getStrategyMemory();
    const strategy = memory.acquireStrategy(id);
    const effectiveMode: FreeBatchStrategyMode = scalarProviders.has(id) ? 'disabled' : strategy.mode;
    const makeChunkRequest = (chunkSignal: AbortSignal): TranslationProviderRequest<string> => ({
        ...message,
        abortSignal: chunkSignal,
        requestTimeoutMs: Math.max(0, Math.min(attemptDeadline - Date.now(), message[FREE_TRANSLATION_DEADLINE] - Date.now())),
    });
    const recordSalvaged = (indexes: readonly number[], values: readonly string[]) => {
        indexes.forEach((slotIndex, offset) => { salvaged.set(slotIndex, values[offset]!); });
    };
    const translateScalarItem = async (source: string, slotIndex: number, chunkSignal: AbortSignal): Promise<string[]> => {
        const value = await translateProviderText(id, {...makeChunkRequest(chunkSignal), origin: source}, lease);
        if (typeof value !== 'string' || !value.trim()) throw new InvalidFreeGroupResultError();
        recordSalvaged([slotIndex], [value]);
        return [value];
    };
    try {
        if (isNativeFreeBatchEnabledFor(id, current) && effectiveMode !== 'disabled') {
            const labelSlotSet = id === 'google' && imageLabelSlots?.length ? new Set(imageLabelSlots) : undefined;
            const chunks = effectiveMode === 'reduced'
                ? groupFreeSlots(sources, FREE_TRANSLATION_REDUCED_NATIVE_SLOTS, FREE_TRANSLATION_REDUCED_NATIVE_CHARACTERS)
                : labelSlotSet
                    ? groupFreeSlots(
                        sources,
                        FREE_TRANSLATION_GOOGLE_LABEL_SLOTS,
                        FREE_TRANSLATION_GOOGLE_LABEL_CHARACTERS,
                        FREE_TRANSLATION_GOOGLE_LABEL_SLOTS,
                    )
                    : groupFreeSlots(sources, FREE_TRANSLATION_FIRST_GROUP_MAX_SLOTS, 2_000);
            const concurrency = effectiveMode === 'reduced' ? 1 : baseConcurrency;
            try {
                const translations = await runProbedBoundedChunks(chunks, concurrency, signal, async (chunk, _index, chunkSignal) => {
                    const chunkLabelSlots = labelSlotSet
                        ? chunk.indexes.flatMap((slotIndex, offset) => labelSlotSet.has(slotIndex) ? [offset] : [])
                        : undefined;
                    const values = await translateNativeProviderTexts(
                        id,
                        makeChunkRequest(chunkSignal),
                        chunk.sources,
                        lease,
                        chunkLabelSlots?.length ? chunkLabelSlots : undefined,
                    );
                    recordSalvaged(chunk.indexes, values);
                    return values;
                });
                const packed = packFreeGroupTranslations(packet, translations);
                memory.recordSuccess(id, effectiveMode);
                return packed;
            } catch (error) {
                if (!callerSignal?.aborted) {
                    if (sources.length > 1 && isAttemptTimeoutFailure(error, signal, callerSignal, attemptDeadline)) {
                        memory.recordFailure(id, 'timeout');
                    } else if (error instanceof InvalidFreeGroupResultError) {
                        memory.recordFailure(id, 'protocol');
                        scalarProviders.add(id);
                    }
                }
                throw error;
            }
        }
        const basePackLimits = effectiveMode !== 'disabled' ? getFreeImagePackLimits(id) : undefined;
        if (basePackLimits && sources.length > 1) {
            const packLimits = effectiveMode === 'reduced' ? reduceFreeImagePackLimits(basePackLimits) : basePackLimits;
            const chunks = groupPackedImageSources(sources, packLimits);
            const concurrency = effectiveMode === 'reduced' ? 1 : baseConcurrency;
            const hasPackedChunk = chunks.some(chunk => chunk.packed);
            try {
                const translations = await runProbedBoundedChunks(chunks, concurrency, signal, async (chunk, _index, chunkSignal) => {
                    if (!chunk.packed) return translateScalarItem(chunk.sources[0]!, chunk.indexes[0]!, chunkSignal);
                    const chunkMessage = makeChunkRequest(chunkSignal);
                    const joined = serializePackedImageChunk(chunk.sources);
                    try {
                        const raw = await translatePackedProviderText(id, {...chunkMessage, origin: joined, serviceOverride: id});
                        const lines = parsePackedImageChunk(raw, chunk.sources.length);
                        const values = chunk.sources.map((source, offset) => validateFreeGroupSlot(source, lines[offset], chunkMessage));
                        recordSalvaged(chunk.indexes, values);
                        return values;
                    } catch (error) {
                        if (!signal.aborted && !callerSignal?.aborted && isPackedImageCompatibilityError(error)) {
                            scalarProviders.add(id);
                            memory.recordFailure(id, 'alignment');
                        }
                        throw error;
                    }
                });
                const packed = packFreeGroupTranslations(packet, translations);
                if (hasPackedChunk) memory.recordSuccess(id, effectiveMode);
                return packed;
            } catch (error) {
                if (hasPackedChunk && isAttemptTimeoutFailure(error, signal, callerSignal, attemptDeadline)) {
                    memory.recordFailure(id, 'timeout');
                }
                throw error;
            }
        }
        const translations = await runProbedBoundedChunks(sources, baseConcurrency, signal, (source, index, chunkSignal) =>
            translateScalarItem(source, index, chunkSignal));
        return packFreeGroupTranslations(packet, translations);
    } finally {
        strategy.releaseProbe();
    }
}

/** 逐服务检查复用免费池的匿名配置和结果验证，不受启用列表、冷却或自动换线影响。 */
export async function translateFreeTranslationProvider(providerId: string, message: TranslationProviderRequest<string>): Promise<unknown> {
    if (!isFreeTranslationProviderId(providerId)) throw new Error('无效的免费翻译服务');
    const origin = message.origin;
    const frozen = prepareRequest(message);
    if (isTranslationServiceDisabled(requireTranslationProviderConfig(frozen).disabledTranslationServices, providerId)) throw new Error(TRANSLATION_SERVICE_DISABLED_MESSAGE);
    const prepared = import.meta.env.BROWSER === 'safari'
        ? await prepareAuthorizedRequest(frozen, [providerId], providerId) : frozen;
    return translateProviderText(providerId, {...prepared, origin});
}

function prepareRequest(message: FreeTranslationRequest): FrozenRequest {
    // provider 直调也在第一次 await 之前冻结；批量中的所有文本共享该副本与截止时间。
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    // 免费链仅使用匿名公共服务，不能沿用独立 provider 已保存的 Key 或代理。
    // 独立服务的凭据和代理不进入免费池，DeepLX 只保留独立服务用途。
    const current = createAnonymousFreeConfigSnapshot(
        requireTranslationProviderConfig(message),
        DEFAULT_DEEPLX_ENDPOINT,
    );
    const budget = message.requestTimeoutMs;
    const startedAt = Date.now();
    return attachTranslationProviderConfig({
        ...message,
        sourceLanguage: message.sourceLanguage || current.from,
        targetLanguage: message.targetLanguage || current.to,
        [FREE_TRANSLATION_DEADLINE]: typeof budget === 'number' && Number.isFinite(budget)
            ? startedAt + Math.min(FREE_TRANSLATION_TOTAL_TIMEOUT_MS, Math.max(0, budget))
            : startedAt + FREE_TRANSLATION_TOTAL_TIMEOUT_MS,
        [FREE_TRANSLATION_IMAGE_BACKUP_DEADLINE]: typeof budget === 'number' && Number.isFinite(budget)
            ? startedAt + Math.min(FREE_TRANSLATION_IMAGE_BACKUP_TIMEOUT_MS, Math.max(0, budget))
            : startedAt + FREE_TRANSLATION_TOTAL_TIMEOUT_MS,
    }, current);
}

async function prepareAuthorizedRequest(message: FrozenRequest, order: readonly string[], providerId?: FreeProviderId): Promise<PreparedRequest> {
    const access = await readFreePoolAccess(order, {signal: message.abortSignal, deadline: message[FREE_TRANSLATION_DEADLINE]});
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    requireFreeProviderAccess(access, providerId);
    return {...message, [FREE_TRANSLATION_ACCESS]: access};
}

function providerIdentity(id: string, current: TranslationProviderConfigSnapshot): string {
    // 微软/谷歌 ID 唯一对应固定匿名接口；只哈希公共端点及 MyMemory 可选邮箱。
    // 已保存的 Key、代理和独立 DeepLX 地址均不能改变免费链的连接或冷却身份。
    const staticIdentity = STATIC_FREE_PROVIDER_IDENTITIES.get(id);
    if (staticIdentity) return staticIdentity;
    const email = current.myMemoryEmail;
    if (email === cachedMyMemoryEmail) return cachedMyMemoryIdentity;
    cachedMyMemoryEmail = email;
    cachedMyMemoryIdentity = `${id}:${sha256Hex(JSON.stringify([urls[id], email]))}`;
    return cachedMyMemoryIdentity;
}

function enabledFreeProviders(current: TranslationProviderConfigSnapshot): string[] {
    return normalizeFreeTranslationOrder(current.freeTranslationOrder)
        .filter(id => !isTranslationServiceDisabled(current.disabledTranslationServices, id));
}

/** 为设置页提供实际可用池权重；关闭项与 Safari 未授权项不入池，保留健康记录与用户配置。 */
export async function getFreeTranslationWeightSnapshot(current: TranslationProviderConfigSnapshot, now = Date.now()): Promise<FreeTranslationWeightSnapshot> {
    const enabled = enabledFreeProviders(current);
    const enabledProviderIds = import.meta.env.BROWSER === 'safari'
        ? (await readFreePoolAccess(enabled)).grantedIds : enabled;
    const healthByIdentity = new Map((await runFallback.getHealthSnapshot()).map(entry => [entry.identity, entry]));
    const health = enabledProviderIds.flatMap(providerId => {
        const entry = healthByIdentity.get(providerIdentity(providerId, current));
        return entry ? [{
            providerId,
            retryAt: entry.retryAt,
            failures: entry.failures,
            category: entry.category,
            ...(entry.performance ? {performance: {...entry.performance}} : {}),
        }] : [];
    });
    return calculateFreeTranslationWeightSnapshot(enabledProviderIds, health, now);
}

function normalizeFreeDirectionLanguage(value: string): string {
    return value.trim().toLowerCase() === 'auto' ? 'auto' : normalizeLanguageCode(value);
}

function isKnownUnsupportedFreeDirection(id: string, sourceLanguage: string, targetLanguage: string): boolean {
    const target = normalizeFreeDirectionLanguage(targetLanguage);
    if (id === 'yandexFree' || id === 'wikimediaMintFree' || id === 'icibaFree' || id === 'glosbeFree') return target === 'zh-Hant';
    if (id === 'so360Free') {
        if (target !== 'en' && target !== 'zh-Hans') return true;
        const source = normalizeFreeDirectionLanguage(sourceLanguage);
        return source !== 'auto' && ((source !== 'en' && source !== 'zh-Hans') || source === target);
    }
    if (id === 'iflyrecFree') return isKnownUnsupportedIflyrecDirection(sourceLanguage, targetLanguage);
    if (id === 'lindatFree') return isKnownUnsupportedLindatDirection(sourceLanguage, targetLanguage);
    if (id === 'tartuNlpFree') return isKnownUnsupportedTartuNlpDirection(sourceLanguage, targetLanguage);
    if (id === 'miraiFree') return isKnownUnsupportedMiraiDirection(sourceLanguage, targetLanguage);
    return false;
}

function resolveEligibleFreeProviders(message: PreparedRequest): string[] {
    const current = requireTranslationProviderConfig(message);
    const enabled = enabledFreeProviders(current);
    const allowed = import.meta.env.BROWSER === 'safari'
        ? enabled.filter(id => isFreeProviderAllowed(message[FREE_TRANSLATION_ACCESS]!, id as FreeProviderId)) : enabled;
    // 多线路时预过滤已知不支持的语言方向；若全部允许线路都被排除则保留 allowed，让 provider 返回准确的语言方向错误。
    const supported = allowed.filter(id => !isKnownUnsupportedFreeDirection(id, message.sourceLanguage!, message.targetLanguage!));
    return supported.length > 0 ? supported : allowed;
}

function candidatesFor(
    text: string, message: PreparedRequest, attemptTimeoutMs: number, groupSources?: readonly string[],
    scalarProviders?: Set<string>, coherentImageBatch = false, salvaged?: Map<number, string>,
    mixedGroupBatch = false, imageLabelSlots?: readonly number[],
    nativeResults?: Map<string, string[]>,
    documentNativeOnly = false,
): {
    candidates: FreeFallbackCandidate[];
    routeByIdentity: Map<string, string>;
    preferGoogleContext: boolean;
} {
    const current = requireTranslationProviderConfig(message);
    const routeByIdentity = new Map<string, string>();
    const eligibleProviders = resolveEligibleFreeProviders(message);
    const baseProviders = import.meta.env.BROWSER !== 'userscript' && documentNativeOnly
        ? eligibleProviders.filter(id => isNativeFreeBatchProvider(id) && !scalarProviders?.has(id))
        : eligibleProviders;
    // 带界面标签槽的同图批次优先路由支持 HTML 邻文协议的 google，避免落入无上下文的孤立词直译；google 不可用或冷却时仍按原池回退。
    const preferGoogleContext = import.meta.env.BROWSER !== 'userscript'
        && coherentImageBatch
        && Boolean(imageLabelSlots?.length)
        && baseProviders.includes('google')
        && !scalarProviders!.has('google')
        && getStrategyMemory().peekMode('google') !== 'disabled';
    const orderedProviders = preferGoogleContext
        ? ['google', ...baseProviders.filter(id => id !== 'google')]
        : baseProviders;
    const candidates = orderedProviders.map(id => {
        const provider = FREE_PROVIDER_BY_ID.get(id)!;
        const identity = providerIdentity(id, current);
        routeByIdentity.set(identity, id);
        let candidateWeight: number = provider.defaultWeight;
        if (import.meta.env.BROWSER !== 'userscript' && coherentImageBatch && groupSources && groupSources.length > 1) {
            const rememberedMode = scalarProviders!.has(id) ? 'disabled' : getStrategyMemory().peekMode(id);
            if (groupSources.length > 3 && id === 'myMemory') candidateWeight = 0.1;
            else if (rememberedMode === 'disabled') candidateWeight = Math.min(candidateWeight, 0.25);
            else if (rememberedMode === 'reduced') candidateWeight = Math.max(0.5, candidateWeight * 0.6);
        }
        return {
            identity,
            label: provider.label,
            weight: candidateWeight,
            maxConcurrency: id === 'microsoft' ? 2 : 1,
            minIntervalMs: id === 'microsoft' ? 100 : HIGH_INTERVAL_FREE_PROVIDERS.has(id) ? 1000 : 300,
            translate: (signal: AbortSignal, lease: FreeFallbackLease) => {
                const requestTimeoutMs = Math.min(attemptTimeoutMs, Math.max(0, message[FREE_TRANSLATION_DEADLINE] - Date.now()));
                const attemptDeadline = Date.now() + requestTimeoutMs;
                let request: PreparedRequest & {origin: string} = {...message, origin: text, abortSignal: signal, requestTimeoutMs};
                const schedulerContext = getTranslationRequestScheduler(message);
                if (schedulerContext) request = attachTranslationRequestScheduler(
                    request, schedulerContext.scheduler, schedulerContext.identity, lease,
                );
                if (import.meta.env.BROWSER !== 'userscript' && coherentImageBatch && groupSources) {
                    return translateCoherentImageProvider(
                        provider.id, request, groupSources, signal, attemptDeadline, message.abortSignal, lease, scalarProviders!, salvaged!,
                        imageLabelSlots,
                    );
                }
                const isDocumentBatch = import.meta.env.BROWSER !== 'userscript' && message.documentBatch === true;
                const canUseNativeGroup = isDocumentBatch
                    ? isNativeFreeBatchProvider(provider.id)
                    : isNativeFreeBatchEnabledFor(provider.id, current);
                if (groupSources && canUseNativeGroup
                    && !(mixedGroupBatch && scalarProviders?.has(provider.id))) {
                    const nativeId = provider.id as NativeFreeBatchProviderId;
                    if (nativeResults) {
                        const translate = () => translateNativeProviderTexts(nativeId, request, groupSources, lease).then(values => {
                            if (values.some((value, idx) => hasInjectedSlotMarker(groupSources[idx]!, value))) {
                                throw new InvalidFreeGroupResultError();
                            }
                            const token = `fr-native-batch:${nativeResults.size + 1}`;
                            nativeResults.set(token, values);
                            return token;
                        });
                        return scalarProviders
                            ? runDocumentFreeNativeCandidate(nativeId, signal, scalarProviders, translate)
                            : translate();
                    }
                    const translate = () => translateNativeProviderGroup(nativeId, request, groupSources, lease);
                    return runDocumentFreeNativeCandidate(nativeId, signal, scalarProviders!, translate);
                }
                if (mixedGroupBatch && groupSources) {
                    return translateProviderText(provider.id, {...request, origin: groupSources[0]!, enableNativeBatch: false}, lease).then(result => {
                        if (signal.aborted) throw abortErrorFromSignal(signal);
                        return serializeDocumentFreeFirstSlot(groupSources, result);
                    });
                }
                return translateProviderText(provider.id, request, lease);
            },
        };
    });
    return {candidates, routeByIdentity, preferGoogleContext};
}

async function translatePreparedText(
    text: string, message: PreparedRequest, groupSources?: readonly string[],
    scalarProviders?: Set<string>, coherentImageBatch = false, salvaged?: Map<number, string>,
    mixedGroupBatch = false, imageLabelSlots?: readonly number[],
    nativeResults?: Map<string, string[]>,
    documentNativeOnly = false,
): Promise<string> {
    const current = requireTranslationProviderConfig(message);
    const scalarBeforeAttempt = mixedGroupBatch ? new Set(scalarProviders) : undefined;
    const baseTimeoutMs = normalizeFreeTranslationTimeoutMs(current.freeTranslationTimeoutMs);
    const maxCoherentImageTimeoutMs = Math.floor(FREE_TRANSLATION_TOTAL_TIMEOUT_MS / 2);
    const timeoutMs = coherentImageBatch && groupSources
        ? Math.min(maxCoherentImageTimeoutMs, baseTimeoutMs * Math.min(2, Math.ceil(groupSources.length / 6)))
        : baseTimeoutMs;
    const {candidates, routeByIdentity, preferGoogleContext} = candidatesFor(
        text, message, timeoutMs, groupSources, scalarProviders, coherentImageBatch, salvaged, mixedGroupBatch, imageLabelSlots,
        nativeResults, documentNativeOnly,
    );
    return runFallback(candidates, {
        signal: message.abortSignal,
        lease: getTranslationRequestScheduler(message)?.lease,
        // 每条线路的真实表现只按标识与耗时上报，供设置页比较免费服务。
        onAttempt: attempt => reportTranslationRoute(message, {
            route: routeByIdentity.get(attempt.identity)!,
            outcome: attempt.outcome,
            durationMs: attempt.durationMs,
            chars: mixedGroupBatch && groupSources
                ? documentFreeAttemptCharacters(routeByIdentity.get(attempt.identity)!, groupSources, scalarBeforeAttempt!)
                : groupSources ? groupSources.reduce((total, source) => total + source.length, 0) : text.length,
        }),
        timeoutMs,
        cooldownMs: normalizeFreeTranslationCooldownMs(current.freeTranslationCooldownMs),
        mode: preferGoogleContext ? 'sequential' : normalizeFreeTranslationMode(current.freeTranslationMode),
        deadline: message[FREE_TRANSLATION_DEADLINE],
        priority: message.priority,
    });
}

interface FreeSlotGroup { indexes: number[]; sources: string[]; characters: number; }

function isVideoFreeBatch(message: FrozenRequest): boolean {
    return message.glossaryContext === 'video'
        || requireTranslationProviderConfig(message).glossaryMatchContext?.context === 'video';
}

/** 判断免费池批量策略：视频字幕（>=2 槽）与高槽位批次（>8 槽）启用原生组/混合原生合批；普通网页小批（<=8 槽）保持既有标量路径以保留单线路并发间隔与取消语义。 */
function resolveFreeBatchGroupMode(length: number, message: FrozenRequest): 'native-only' | 'mixed-native' | 'scalar' {
    if (isVideoFreeBatch(message) ? length < 2 : length <= FREE_TRANSLATION_FIRST_GROUP_MAX_SLOTS) return 'scalar';
    const current = requireTranslationProviderConfig(message);
    const enabled = enabledFreeProviders(current);
    const nativeCount = enabled.filter(id => isNativeFreeBatchEnabledFor(id, current)).length;
    if (nativeCount === 0) return 'scalar';
    return nativeCount === enabled.length ? 'native-only' : 'mixed-native';
}

function groupFreeSlots(
    texts: readonly string[],
    maxSlots = FREE_TRANSLATION_GROUP_MAX_SLOTS,
    maxCharacters = FREE_TRANSLATION_GROUP_MAX_CHARACTERS,
    firstGroupMaxSlots = FREE_TRANSLATION_FIRST_GROUP_MAX_SLOTS,
): FreeSlotGroup[] {
    const groups: FreeSlotGroup[] = [];
    texts.forEach((text, index) => {
        if (!text.trim()) return;
        // 按最坏 HTML 实体长度计量，含已有 Google <pre> 的固定成本，不另造协议包装。
        const characters = text.replace(/[&<>"']/gu, '&quot;').length + 11;
        let group = groups[groups.length - 1];
        const groupLimit = groups.length === 1 ? Math.min(firstGroupMaxSlots, maxSlots) : maxSlots;
        if (!group || group.sources.length >= groupLimit
            || group.characters + characters > maxCharacters) {
            group = {indexes: [], sources: [], characters: 0};
            groups.push(group);
        }
        group.indexes.push(index);
        group.sources.push(text);
        group.characters += characters;
    });
    return groups;
}

function readShortBackupRetryDelayMs(error: unknown, backupDeadline: number): number | undefined {
    const {code, retryAfterMs} = error as {code?: unknown; retryAfterMs?: unknown};
    if (code !== 'FREE_TRANSLATION_TEMPORARILY_UNAVAILABLE'
        || typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs)
        || retryAfterMs <= 0 || retryAfterMs > FREE_TRANSLATION_IMAGE_BACKUP_MAX_COOLDOWN_WAIT_MS) {
        return undefined;
    }
    return Date.now() + retryAfterMs < backupDeadline - 500 ? Math.ceil(retryAfterMs) : undefined;
}

async function waitForBackupCooldown(delayMs: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortErrorFromSignal(signal));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(1, delayMs));
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

/** 二层/三层图片兜底：保留首层已完成槽位，将剩余槽拆为有界小组跨池并发，小组仍失败则降级逐句跨池完成。 */
async function translateImageBackupSlots(
    sources: readonly string[],
    missingOrdinals: readonly number[],
    salvaged: Map<number, string>,
    slotErrors: Map<number, unknown>,
    message: PreparedRequest,
    scalarProviders: Set<string>,
    backupDeadline: number,
    sourceLabelSlots?: readonly number[],
): Promise<void> {
    const groups = groupFreeImageBackupIndices(missingOrdinals, sources);
    const sourceLabelSet = sourceLabelSlots?.length ? new Set(sourceLabelSlots) : undefined;
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(message.abortSignal?.reason);
    message.abortSignal?.addEventListener('abort', onCallerAbort, {once: true});
    const backupMessage: PreparedRequest = {
        ...message,
        abortSignal: controller.signal,
        [FREE_TRANSLATION_DEADLINE]: backupDeadline,
    };
    let nextIndex = 0;
    let stopped = false;
    let firstError: unknown;

    const withShortCooldownRetry = async <T>(operation: () => Promise<T>): Promise<T> => {
        try {
            return await operation();
        } catch (error) {
            const delayMs = !controller.signal.aborted ? readShortBackupRetryDelayMs(error, backupDeadline) : undefined;
            if (delayMs === undefined) throw error;
            await waitForBackupCooldown(delayMs, controller.signal);
            return operation();
        }
    };

    const translateSingleSlot = async (ordinal: number): Promise<void> => {
        try {
            const value = await withShortCooldownRetry(() => translatePreparedText(sources[ordinal]!, backupMessage));
            salvaged.set(ordinal, value);
        } catch (slotError) {
            if (controller.signal.aborted || Date.now() >= backupDeadline) throw slotError;
            if (salvaged.size === 0 && slotError instanceof Error && slotError.message.includes('正在冷却')) throw slotError;
            slotErrors.set(ordinal, slotError);
            firstError ??= slotError;
        }
    };

    const worker = async () => {
        while (!stopped) {
            const groupIndex = nextIndex++;
            if (groupIndex >= groups.length) return;
            const group = groups[groupIndex]!;
            try {
                if (group.sources.length === 1) {
                    await translateSingleSlot(group.ordinals[0]!);
                    continue;
                }
                const groupPacket = serializeTranslationSlots(group.sources);
                const groupSalvaged = new Map<number, string>();
                const groupLabelSlots = sourceLabelSet
                    ? group.ordinals.flatMap((ordinal, offset) => sourceLabelSet.has(ordinal) ? [offset] : [])
                    : undefined;
                try {
                    const translated = await withShortCooldownRetry(() => translatePreparedText(
                        groupPacket.payload, backupMessage, group.sources, scalarProviders, true, groupSalvaged,
                        false, groupLabelSlots?.length ? groupLabelSlots : undefined,
                    ));
                    const values = parseTranslationSlots(groupPacket, translated)!;
                    group.ordinals.forEach((ordinal, offset) => {
                        salvaged.set(ordinal, values[offset]!);
                    });
                } catch (groupError) {
                    if (controller.signal.aborted || Date.now() >= backupDeadline) throw groupError;
                    groupSalvaged.forEach((value, offset) => {
                        salvaged.set(group.ordinals[offset]!, value);
                    });
                    for (const ordinal of group.ordinals) {
                        if (salvaged.has(ordinal)) continue;
                        await translateSingleSlot(ordinal);
                    }
                }
            } catch (error) {
                stopped = true;
                if (!controller.signal.aborted) controller.abort(error);
                throw error;
            }
        }
    };

    try {
        await Promise.all(Array.from({length: Math.min(FREE_TRANSLATION_BATCH_CONCURRENCY, groups.length)}, () => worker()));
        if (salvaged.size === 0 && firstError !== undefined) throw firstError;
    } finally {
        message.abortSignal?.removeEventListener('abort', onCallerAbort);
    }
}

async function translateFreeSlotGroupWithFallback(
    message: PreparedRequest,
    sources: readonly string[],
    signal: AbortSignal,
    scalarProviders: Set<string>,
): Promise<string> {
    const previousFailures = scalarProviders.size;
    const translate = () => translatePreparedText(
        serializeTranslationSlots(sources).payload, {...message, abortSignal: signal}, sources, scalarProviders, false, undefined, true,
    );
    try {
        return await translate();
    } catch (error) {
        // 本轮全池失败且新发现原生协议不兼容时，重入一次原调度器实施已记录的逐段降级。
        // 第二轮直接传播失败，不延长预算、不绕过线路间隔，也不重跑没有新标记的 HTTP 错误。
        if (signal.aborted || scalarProviders.size <= previousFailures
            || Date.now() >= message[FREE_TRANSLATION_DEADLINE]) throw error;
        return translate();
    }
}

async function translateDocumentGroupWithFallback(
    message: PreparedRequest,
    sources: readonly string[],
    signal: AbortSignal,
    scalarProviders: Set<string>,
): Promise<string[]> {
    const eligibleProviders = resolveEligibleFreeProviders(message);
    const hasNative = eligibleProviders.some(id => isNativeFreeBatchProvider(id) && !scalarProviders.has(id));
    const hasScalar = eligibleProviders.some(id => !isNativeFreeBatchProvider(id));
    const previousFailures = scalarProviders.size;
    if (hasNative) {
        const nativeResults = new Map<string, string[]>();
        try {
            const winnerToken = await translatePreparedText(
                '', {...message, abortSignal: signal}, sources, scalarProviders,
                false, undefined, false, undefined, nativeResults, true,
            );
            return nativeResults.get(winnerToken)!;
        } catch (error) {
            // 纯原生池未发现新的协议异常标记（如 HTTP 503 / 超时）时直接传播，避免无效重放。
            if (signal.aborted || Date.now() >= message[FREE_TRANSLATION_DEADLINE]
                || (!hasScalar && scalarProviders.size <= previousFailures)) {
                throw error;
            }
        }
    }
    // 标量溢出/回退阶段在共同截止时间与各线路并发上限内并行执行，并关闭收集窗避免二次合批。
    return translateDocumentFreeScalarSlots(
        sources,
        FREE_TRANSLATION_BATCH_CONCURRENCY,
        signal,
        (source, slotSignal) => translatePreparedText(
            source,
            {...message, abortSignal: slotSignal, enableNativeBatch: false},
            undefined, scalarProviders,
        ),
    );
}

async function translateFreeBatch(
    texts: string[], message: PreparedRequest, imageBatch: boolean, imageLabelSlots?: readonly number[],
): Promise<string[]> {
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    if (import.meta.env.BROWSER !== 'userscript' && message.documentBatch === true) {
        return translateDocumentFreeNativeGroups(
            texts,
            groupFreeSlots(texts, FREE_TRANSLATION_DOCUMENT_GROUP_MAX_SLOTS, FREE_TRANSLATION_GROUP_MAX_CHARACTERS, FREE_TRANSLATION_DOCUMENT_GROUP_MAX_SLOTS),
            FREE_TRANSLATION_BATCH_CONCURRENCY,
            message.abortSignal,
            (sources, signal, scalarProviders) => translateDocumentGroupWithFallback(message, sources, signal, scalarProviders),
        );
    }
    if (import.meta.env.BROWSER !== 'userscript' && imageBatch && texts.length > 1) {
        await getStrategyMemory().ensureLoaded(message.abortSignal);
        const current = requireTranslationProviderConfig(message);
        const entries = texts.flatMap((source, index) => source.trim() ? [{index, source}] : []);
        const sources = entries.map(entry => entry.source);
        const labelSet = imageLabelSlots?.length ? new Set(imageLabelSlots) : undefined;
        const explicitLabelSlots = labelSet
            ? entries.flatMap((entry, ordinal) => labelSet.has(entry.index) ? [ordinal] : [])
            : undefined;
        // 缓存部分命中时 broker 会缩减 origin 长度，导致坐标标签槽标记失效；balanced 模式下从连续短标签保守恢复以保持谷歌上下文翻译。
        const inferredLabelSlots = !imageLabelSlots && normalizeFreeTranslationMode(current.freeTranslationMode) === 'balanced'
            ? inferGoogleImageLabelSlots(sources)
            : undefined;
        const sourceLabelSlots = explicitLabelSlots?.length
            ? explicitLabelSlots
            : inferredLabelSlots?.length ? inferredLabelSlots : undefined;
        const packet = serializeTranslationSlots(sources);
        const scalarImageProviders = new Set<string>();
        const salvaged = new Map<number, string>();
        const buildResult = (values: readonly string[]): string[] => {
            const result = [...texts];
            entries.forEach((entry, ordinal) => { result[entry.index] = values[ordinal]!; });
            return result;
        };
        const buildSalvagedResult = (fallbackError: unknown, slotErrors?: ReadonlyMap<number, unknown>): string[] => {
            const result = [...texts];
            entries.forEach((entry, ordinal) => {
                const value = salvaged.get(ordinal);
                if (value !== undefined) {
                    result[entry.index] = value;
                    return;
                }
                const reason = slotErrors?.get(ordinal) ?? fallbackError;
                reportTranslationBatchFailedSlot(message, {
                    index: entry.index,
                    error: reason instanceof Error ? reason.message : String(reason),
                });
            });
            return result;
        };
        try {
            const translated = await translatePreparedText(
                packet.payload, message, sources, scalarImageProviders, true, salvaged,
                false, sourceLabelSlots,
            );
            return buildResult(parseTranslationSlots(packet, translated)!);
        } catch (tier1Error) {
            if (message.abortSignal?.aborted) throw tier1Error;
            const missingOrdinals = sources.map((_, ordinal) => ordinal).filter(ordinal => !salvaged.has(ordinal));
            if (missingOrdinals.length === 0) {
                return buildResult(sources.map((_, ordinal) => salvaged.get(ordinal)!));
            }
            const backupDeadline = message[FREE_TRANSLATION_IMAGE_BACKUP_DEADLINE];
            if (Date.now() >= backupDeadline) {
                if (salvaged.size > 0) return buildSalvagedResult(tier1Error);
                throw tier1Error;
            }
            const slotErrors = new Map<number, unknown>();
            try {
                await translateImageBackupSlots(
                    sources, missingOrdinals, salvaged, slotErrors, message, scalarImageProviders, backupDeadline, sourceLabelSlots,
                );
                return buildSalvagedResult(tier1Error, slotErrors);
            } catch (tier2Error) {
                if (message.abortSignal?.aborted) throw tier2Error;
                if (salvaged.size > 0) {
                    return buildSalvagedResult(tier2Error, slotErrors);
                }
                // 若二层兜底全池已冷却而零新进展，保留首层原始错误原因（如 HTTP 503 / 超时）。
                if (tier2Error instanceof Error && tier2Error.message.includes('正在冷却')) {
                    throw tier1Error;
                }
                throw tier2Error;
            }
        }
    }
    const groupMode = resolveFreeBatchGroupMode(texts.length, message);
    const slotGroups = () => isVideoFreeBatch(message)
        ? groupFreeSlots(texts, FREE_TRANSLATION_DOCUMENT_GROUP_MAX_SLOTS, FREE_TRANSLATION_GROUP_MAX_CHARACTERS, FREE_TRANSLATION_DOCUMENT_GROUP_MAX_SLOTS)
        : groupFreeSlots(texts);
    if (groupMode === 'mixed-native') {
        return translateDocumentFreeGroups(texts, slotGroups(), FREE_TRANSLATION_BATCH_CONCURRENCY, message.abortSignal,
            (sources, signal, scalarProviders) => translateFreeSlotGroupWithFallback(message, sources, signal, scalarProviders));
    }
    const grouped = groupMode === 'native-only';
    const translations = [...texts];
    const groups = grouped ? slotGroups()
        : texts.map((source, index) => ({indexes: [index], sources: [source], characters: 0}));
    const batchController = new AbortController();
    const onCallerAbort = () => batchController.abort(message.abortSignal?.reason);
    // 上面的入口检查与这里之间没有异步边界，已取消请求在入口拒绝。
    message.abortSignal?.addEventListener('abort', onCallerAbort, {once: true});
    const batchMessage = {...message, abortSignal: batchController.signal};
    let nextIndex = 0;
    let stopped = false;

    const worker = async () => {
        while (!stopped) {
            if (batchController.signal.aborted) throw abortErrorFromSignal(batchController.signal);
            const index = nextIndex++;
            if (index >= groups.length) return;
            const group = groups[index]!;
            try {
                if (grouped) {
                    const nativeResults = new Map<string, string[]>();
                    const winnerToken = await translatePreparedText('', batchMessage, group.sources, undefined, false, undefined, false, undefined, nativeResults);
                    const values = nativeResults.get(winnerToken)!;
                    group.indexes.forEach((slot, ordinal) => { translations[slot] = values[ordinal]!; });
                } else {
                    translations[group.indexes[0]!] = await translatePreparedText(group.sources[0]!, batchMessage);
                }
            } catch (error) {
                stopped = true;
                if (!batchController.signal.aborted) batchController.abort(error);
                throw error;
            }
        }
    };
    try {
        await Promise.all(Array.from({length: Math.min(FREE_TRANSLATION_BATCH_CONCURRENCY, groups.length)}, () => worker()));
        return translations;
    } finally {
        message.abortSignal?.removeEventListener('abort', onCallerAbort);
    }
}

export default async function freeTranslation(message: TranslationProviderRequest) {
    // 权限查询之前冻结调用方数组；异步期间的外部修改不能改变本次段落与槽位。
    const origin = Array.isArray(message.origin) ? [...message.origin] : message.origin;
    if (typeof origin !== 'string' && !Array.isArray(origin)
        || Array.isArray(origin) && origin.some(text => typeof text !== 'string')) throw new Error('免费翻译服务仅支持文本输入');
    const frozen = prepareRequest(message);
    const imageBatch = import.meta.env.BROWSER !== 'userscript' && isImageTextBatch(message);
    const imageLabelSlots = imageBatch ? getImageLabelSlots(message) : undefined;
    if (Array.isArray(origin)) {
        // 只提前返回原本没有候选工作的路径；普通小批次/混合池的逐段策略保持原样。
        if (origin.length === 0 || ((import.meta.env.BROWSER !== 'userscript' && message.documentBatch === true || imageBatch
            || resolveFreeBatchGroupMode(origin.length, frozen) !== 'scalar') && origin.every(text => !text.trim()))) return origin;
    }
    const prepared = import.meta.env.BROWSER === 'safari'
        ? await prepareAuthorizedRequest(frozen, enabledFreeProviders(requireTranslationProviderConfig(frozen))) : frozen;
    if (typeof origin === 'string') return translatePreparedText(origin, prepared);
    return translateFreeBatch(origin, prepared, imageBatch, imageLabelSlots);
}
