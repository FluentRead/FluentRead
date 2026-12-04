/**
 * @file integrations/zotero/settings.ts
 * 文件职责：归一化 Zotero 独立插件的本地设置，提供页码范围解析、零依赖智能反向译向检测、学术领域术语预设与多服务配置档案切换。
 * 主要内容：默认自动识别并翻译为简体中文，支持 24 项翻译服务与按服务保存的端点/模型/思考强度档案，包含 PDF 导出质量预设、自定义学术提示词、翻译风格、篇章术语一致性、并发档位与阅读辅助开关；仅允许 HTTPS 或本机回环 HTTP，拒绝 URL 凭据及查询参数。
 * 模块边界：纯配置规则与零依赖辅助函数，不引入 franc-min 等大体积检测库，不读写 Zotero 偏好或发起翻译。
 */
import type {
    PdfPageRange,
    PdfPresentationMode,
    PdfQualityPreset,
    ReadingHighlightColor,
    ReadingHighlightDensity,
    ReadingHighlightStyle,
    ThinkingEffort,
    TranslationSettings,
    TranslationStyle,
    ZoteroConcurrencyMode,
    ZoteroServiceId,
    ZoteroServiceProfile,
} from './contracts';
import {
    getZoteroServiceDefinition,
    isValidZoteroService,
} from './serviceCatalog';

const THINKING_EFFORTS: readonly ThinkingEffort[] = ['auto', 'off', 'low', 'medium', 'high'];
const PDF_QUALITY_PRESETS: readonly PdfQualityPreset[] = ['compact', 'balanced', 'high-fidelity'];
const TRANSLATION_STYLES: readonly TranslationStyle[] = ['academic', 'faithful', 'fluent'];
const CONCURRENCY_MODES: readonly ZoteroConcurrencyMode[] = ['auto', 2, 3, 5];
const HIGHLIGHT_DENSITIES: readonly ReadingHighlightDensity[] = ['low', 'medium', 'high'];
const HIGHLIGHT_COLORS: readonly ReadingHighlightColor[] = ['rose', 'amber', 'mint', 'blue', 'violet', 'slate'];
const HIGHLIGHT_STYLES: readonly ReadingHighlightStyle[] = ['heatmap', 'background', 'underline'];
const MAX_CUSTOM_PROMPT_CHARS = 1000;
const MAX_GLOSSARY_ENTRIES = 500;
const MAX_PAGE_NUMBER = 99_999;

export const defaultSettings: TranslationSettings = Object.freeze({
    sourceLanguage: 'auto',
    targetLanguage: 'zh-Hans',
    service: 'microsoft',
    endpoint: '',
    model: '',
    apiKey: '',
    glossary: '',
    output: 'bilingual',
    autoOpen: true,
    thinkingEffort: 'auto',
    pdfPresentation: 'layout',
    pdfQualityPreset: 'balanced',
    translationStyle: 'academic',
    customPrompt: '',
    enableDiscourseContext: true,
    concurrency: 'auto',
    autoTranslateSelection: true,
    hoverSentenceHighlight: false,
    informationHighlight: false,
    informationHighlightDensity: 'medium',
    informationHighlightColor: 'rose',
    informationHighlightStyle: 'heatmap',
    readingRuler: false,
});

export interface GlossaryDomainPreset {
    readonly id: 'cs-ai' | 'biomed' | 'physics-math' | 'economics';
    readonly labelZh: string;
    readonly labelEn: string;
    readonly descriptionZh: string;
    readonly descriptionEn: string;
    readonly entries: ReadonlyArray<Readonly<{source: string; target: string}>>;
}

export const GLOSSARY_DOMAIN_PRESETS: readonly GlossaryDomainPreset[] = Object.freeze([
    {
        id: 'cs-ai',
        labelZh: '计算机与 AI',
        labelEn: 'CS & AI',
        descriptionZh: '深度学习、Transformer、系统与算法常见术语',
        descriptionEn: 'Deep learning, Transformer, systems & ML terms',
        entries: Object.freeze([
            {source: 'Transformer', target: ''},
            {source: 'self-attention', target: '自注意力'},
            {source: 'multi-head attention', target: '多头注意力'},
            {source: 'fine-tuning', target: '微调'},
            {source: 'embedding', target: '嵌入'},
            {source: 'ablation study', target: '消融实验'},
            {source: 'baseline', target: '基线'},
            {source: 'throughput', target: '吞吐量'},
            {source: 'latency', target: '延迟'},
            {source: 'overfitting', target: '过拟合'},
            {source: 'zero-shot', target: '零样本'},
            {source: 'token', target: ''},
        ]),
    },
    {
        id: 'biomed',
        labelZh: '生物医学',
        labelEn: 'BioMed',
        descriptionZh: '分子生物、临床研究与统计学常见术语',
        descriptionEn: 'Molecular biology, clinical & biostatistics terms',
        entries: Object.freeze([
            {source: 'in vivo', target: '体内'},
            {source: 'in vitro', target: '体外'},
            {source: 'placebo', target: '安慰剂'},
            {source: 'cohort study', target: '队列研究'},
            {source: 'biomarker', target: '生物标志物'},
            {source: 'phenotype', target: '表型'},
            {source: 'genotype', target: '基因型'},
            {source: 'assay', target: '测定'},
            {source: 'p-value', target: 'p 值'},
            {source: 'randomized controlled trial', target: '随机对照试验'},
            {source: 'meta-analysis', target: '荟萃分析'},
        ]),
    },
    {
        id: 'physics-math',
        labelZh: '物理与数学',
        labelEn: 'Physics & Math',
        descriptionZh: '线性代数、概率优化与理论物理常见术语',
        descriptionEn: 'Linear algebra, optimization & theoretical physics terms',
        entries: Object.freeze([
            {source: 'eigenvalue', target: '特征值'},
            {source: 'eigenvector', target: '特征向量'},
            {source: 'manifold', target: '流形'},
            {source: 'convex optimization', target: '凸优化'},
            {source: 'stochastic gradient', target: '随机梯度'},
            {source: 'asymptotic', target: '渐近的'},
            {source: 'lemma', target: '引理'},
            {source: 'corollary', target: '推论'},
            {source: 'Hamiltonian', target: '哈密顿量'},
            {source: 'entropy', target: '熵'},
            {source: 'invariance', target: '不变性'},
        ]),
    },
    {
        id: 'economics',
        labelZh: '经济与金融',
        labelEn: 'Economics',
        descriptionZh: '计量经济、宏观金融与实证研究常见术语',
        descriptionEn: 'Econometrics, finance & empirical economics terms',
        entries: Object.freeze([
            {source: 'endogeneity', target: '内生性'},
            {source: 'instrumental variable', target: '工具变量'},
            {source: 'panel data', target: '面板数据'},
            {source: 'difference-in-differences', target: '双重差分'},
            {source: 'heteroskedasticity', target: '异方差性'},
            {source: 'equilibrium', target: '均衡'},
            {source: 'elasticity', target: '弹性'},
            {source: 'marginal utility', target: '边际效用'},
            {source: 'volatility', target: '波动率'},
            {source: 'arbitrage', target: '套利'},
            {source: 'robustness check', target: '稳健性检验'},
        ]),
    },
]);

const bounded = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const language = (value: unknown, fallback: string, auto = false) => {
    const text = bounded(value, 32);
    return (auto && text === 'auto' || /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/iu.test(text)) ? text : fallback;
};
const thinkingEffort = (value: unknown): ThinkingEffort =>
    typeof value === 'string' && (THINKING_EFFORTS as readonly string[]).includes(value)
        ? value as ThinkingEffort : 'auto';
const pdfPresentation = (value: unknown): PdfPresentationMode =>
    value === 'readable' ? 'readable' : 'layout';
const pdfQualityPreset = (value: unknown): PdfQualityPreset =>
    typeof value === 'string' && (PDF_QUALITY_PRESETS as readonly string[]).includes(value)
        ? value as PdfQualityPreset : 'balanced';
const translationStyle = (value: unknown): TranslationStyle =>
    typeof value === 'string' && (TRANSLATION_STYLES as readonly string[]).includes(value)
        ? value as TranslationStyle : 'academic';
const concurrencyMode = (value: unknown): ZoteroConcurrencyMode => {
    if (value === 'auto') return 'auto';
    const num = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : value;
    return typeof num === 'number' && (CONCURRENCY_MODES as readonly unknown[]).includes(num)
        ? num as ZoteroConcurrencyMode : 'auto';
};
const highlightDensity = (value: unknown): ReadingHighlightDensity =>
    typeof value === 'string' && (HIGHLIGHT_DENSITIES as readonly string[]).includes(value)
        ? value as ReadingHighlightDensity : 'medium';
const highlightColor = (value: unknown): ReadingHighlightColor =>
    typeof value === 'string' && (HIGHLIGHT_COLORS as readonly string[]).includes(value)
        ? value as ReadingHighlightColor : 'rose';
const highlightStyle = (value: unknown): ReadingHighlightStyle =>
    typeof value === 'string' && (HIGHLIGHT_STYLES as readonly string[]).includes(value)
        ? value as ReadingHighlightStyle : 'heatmap';

/** 校验并归一化按任务指定的 PDF 页码范围（1 基闭区间）；无效时返回 undefined。 */
export function normalizePdfPageRange(value: unknown): PdfPageRange | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const raw = value as {start?: unknown; end?: unknown};
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
    if (start < 1 || end < start || end > MAX_PAGE_NUMBER) return undefined;
    return {start, end};
}

/** 解析用户输入的页码范围字符串（如 "1-5"、"3"、"1–8"）；空串或无效格式返回 undefined。 */
export function parsePageRangeInput(raw: string): PdfPageRange | undefined {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return undefined;
    const single = trimmed.match(/^(\d{1,5})$/u);
    if (single) {
        const page = Number(single[1]);
        return normalizePdfPageRange({start: page, end: page});
    }
    const span = trimmed.match(/^(\d{1,5})\s*[-–—~]\s*(\d{1,5})$/u);
    if (span) {
        return normalizePdfPageRange({start: Number(span[1]), end: Number(span[2])});
    }
    return undefined;
}

/** 校验页码范围输入并返回清晰错误提示，供工作台表单即时反馈。 */
export function validatePageRangeInput(raw: string): {ok: true; range?: PdfPageRange} | {ok: false; error: string} {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return {ok: true, range: undefined};
    const range = parsePageRangeInput(trimmed);
    if (!range) {
        return {ok: false, error: '页码范围请填写如 1-5 或 3（起始页须小于等于结束页）'};
    }
    return {ok: true, range};
}

/**
 * 零依赖智能反向译向检测：当源语言为 auto 且目标语言为中文，但划词正文以汉字为主（>= 55%）时，
 * 自动切换目标语言为英文（中 → 英），避免选中中文返回未翻译原文；无外部检测库依赖。
 */
export function detectSmartTargetLanguage(
    text: string,
    sourceLanguage: string,
    targetLanguage: string,
): {effectiveSource: string; effectiveTarget: string; autoReversed: boolean} {
    const src = sourceLanguage || 'auto';
    const tgt = targetLanguage || 'zh-Hans';
    if (src !== 'auto') {
        return {effectiveSource: src, effectiveTarget: tgt, autoReversed: false};
    }
    const hanCount = (text.match(/\p{Script=Han}/gu) ?? []).length;
    const latinCount = (text.match(/[A-Za-z]/gu) ?? []).length;
    const total = hanCount + latinCount;
    if (total < 2) {
        return {effectiveSource: src, effectiveTarget: tgt, autoReversed: false};
    }
    const hanRatio = hanCount / total;
    if (tgt.toLowerCase().startsWith('zh') && hanRatio >= 0.55) {
        return {effectiveSource: 'zh-Hans', effectiveTarget: 'en', autoReversed: true};
    }
    return {effectiveSource: src, effectiveTarget: tgt, autoReversed: false};
}

function collectGlossarySourceKeys(glossary: string): {lines: string[]; existing: Set<string>; count: number} {
    const lines = glossary ? glossary.split(/\r?\n/u).map(line => line.trimEnd()) : [];
    const existing = new Set<string>();
    let count = 0;
    for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const match = trimmed.match(/^([^=\t]+?)(?:\t|\s*=\s*)(.*)$/u);
        if (match?.[1]?.trim()) {
            existing.add(match[1].trim().toLowerCase());
            count++;
        }
    }
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    return {lines, existing, count};
}

/** 向术语表追加单条「原词 = 译法」，按原词忽略大小写去重并遵守 500 词条上限。 */
export function appendGlossaryEntry(
    currentGlossary: string,
    source: string,
    target: string,
): {glossary: string; added: boolean} {
    const cleanSource = source.replace(/[\r\n=\t]+/gu, ' ').trim();
    const cleanTarget = target.replace(/[\r\n]+/gu, ' ').trim();
    if (!cleanSource) return {glossary: currentGlossary, added: false};
    const {lines, existing, count} = collectGlossarySourceKeys(currentGlossary);
    if (existing.has(cleanSource.toLowerCase()) || count >= MAX_GLOSSARY_ENTRIES) {
        return {glossary: currentGlossary, added: false};
    }
    lines.push(cleanTarget ? `${cleanSource} = ${cleanTarget}` : `${cleanSource} =`);
    return {glossary: lines.join('\n').slice(0, 20_000), added: true};
}

/** 向术语表去重追加指定学术领域预设词条。 */
export function mergeGlossaryPreset(
    currentGlossary: string,
    presetId: string,
): {glossary: string; added: number} {
    const preset = GLOSSARY_DOMAIN_PRESETS.find(item => item.id === presetId);
    if (!preset) return {glossary: currentGlossary, added: 0};
    let next = currentGlossary;
    let added = 0;
    for (const entry of preset.entries) {
        const res = appendGlossaryEntry(next, entry.source, entry.target);
        if (res.added) {
            next = res.glossary;
            added++;
        }
    }
    return {glossary: next, added};
}

/** 按 Zotero 界面语言推导合理的默认目标语言；未知或缺失时保持简体中文。 */
export function defaultTargetLanguageForLocale(locale?: string): string {
    const normalized = typeof locale === 'string' ? locale.trim().toLowerCase() : '';
    if (!normalized) return 'zh-Hans';
    if (/^zh(?:[-_](?:tw|hk|mo|hant))\b/u.test(normalized)) return 'zh-Hant';
    if (/^zh(?:[-_]|$)/u.test(normalized)) return 'zh-Hans';
    if (/^en(?:[-_]|$)/u.test(normalized)) return 'en';
    if (/^ja(?:[-_]|$)/u.test(normalized)) return 'ja';
    if (/^ko(?:[-_]|$)/u.test(normalized)) return 'ko';
    if (/^fr(?:[-_]|$)/u.test(normalized)) return 'fr';
    if (/^de(?:[-_]|$)/u.test(normalized)) return 'de';
    if (/^es(?:[-_]|$)/u.test(normalized)) return 'es';
    if (/^ru(?:[-_]|$)/u.test(normalized)) return 'ru';
    return 'zh-Hans';
}

function validateSafeUrl(value: string): URL {
    let url: URL;
    try {url = new URL(value.trim());} catch {throw new Error('请填写有效的翻译接口地址');}
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('翻译接口须使用 HTTPS；本机模型可使用回环 HTTP 地址');
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('接口地址不能包含账号、密码、查询参数或片段；请将密钥填入 API Key');
    }
    return url;
}

/** 完整接口和常见根地址均可填写；验证错误不包含原始 URL 或凭据。 */
export function normalizeCompatibleEndpoint(value: string): string {
    const url = validateSafeUrl(value);
    const path = url.pathname.replace(/\/+$/u, '');
    if (!path) url.pathname = '/v1/chat/completions';
    else if (/\/v\d+$/u.test(path)) url.pathname = `${path}/chat/completions`;
    else url.pathname = path;
    return url.toString();
}

/** 按服务协议规范化自定义端点/代理地址；统一保持 HTTPS 或回环 HTTP 与无凭据 URL 边界。 */
export function normalizeServiceEndpoint(service: ZoteroServiceId, value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const def = getZoteroServiceDefinition(service);
    if (def.protocol === 'openai-compatible') {
        return normalizeCompatibleEndpoint(trimmed);
    }
    if (def.protocol === 'gemini') {
        const probe = trimmed.replaceAll('{model}', 'model-placeholder');
        validateSafeUrl(probe);
        return trimmed.replace(/\/+$/u, '');
    }
    const url = validateSafeUrl(trimmed);
    url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
    return url.toString();
}

function normalizeServiceProfiles(raw: unknown): Record<string, ZoteroServiceProfile> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const result: Record<string, ZoteroServiceProfile> = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
        if (count >= 24) break;
        if (!isValidZoteroService(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const entry = value as Record<string, unknown>;
        const profile: ZoteroServiceProfile = {};
        const rawEp = bounded(entry.endpoint, 2048);
        if (rawEp) {
            try {profile.endpoint = normalizeServiceEndpoint(key, rawEp);} catch { /* drop unsafe profile endpoint */ }
        }
        const rawModel = bounded(entry.model, 200);
        if (rawModel) profile.model = rawModel;
        if (typeof entry.thinkingEffort === 'string' && (THINKING_EFFORTS as readonly string[]).includes(entry.thinkingEffort)) {
            profile.thinkingEffort = entry.thinkingEffort as ThinkingEffort;
        }
        if (profile.endpoint !== undefined || profile.model !== undefined || profile.thinkingEffort !== undefined) {
            result[key] = profile;
            count++;
        }
    }
    return count > 0 ? result : undefined;
}

/** 切换翻译服务时自动保存旧服务的模型/自定义代理/思考强度档案，并恢复目标服务的已保存档案与密钥。 */
export function applyServiceSelection(
    current: TranslationSettings,
    nextService: ZoteroServiceId,
    savedApiKey = '',
): TranslationSettings {
    const normalized = normalizeSettings(current);
    const profiles: Record<string, ZoteroServiceProfile> = {...(normalized.serviceProfiles ?? {})};
    const prevDef = getZoteroServiceDefinition(normalized.service);
    if (prevDef.supportsCustomEndpoint || prevDef.supportsModel || prevDef.supportsThinkingEffort) {
        const prevProfile: ZoteroServiceProfile = {};
        if (prevDef.supportsCustomEndpoint && normalized.endpoint) prevProfile.endpoint = normalized.endpoint;
        if (prevDef.supportsModel && normalized.model) prevProfile.model = normalized.model;
        if (prevDef.supportsThinkingEffort && normalized.thinkingEffort) prevProfile.thinkingEffort = normalized.thinkingEffort;
        if (Object.keys(prevProfile).length > 0) profiles[normalized.service] = prevProfile;
    }

    const nextDef = getZoteroServiceDefinition(nextService);
    const restored = profiles[nextService];
    const nextEndpoint = nextDef.supportsCustomEndpoint ? (restored?.endpoint ?? '') : '';
    const nextModel = nextDef.supportsModel ? (restored?.model ?? nextDef.defaultModel) : '';
    const nextThinking = nextDef.supportsThinkingEffort ? (restored?.thinkingEffort ?? 'auto') : 'auto';

    return normalizeSettings({
        ...normalized,
        service: nextService,
        endpoint: nextEndpoint,
        model: nextModel,
        thinkingEffort: nextThinking,
        apiKey: nextDef.requiresApiKey || nextDef.optionalApiKey ? savedApiKey : '',
        serviceProfiles: profiles,
    });
}

export function normalizeSettings(value: unknown): TranslationSettings {
    const data = value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) as Partial<TranslationSettings> : {};
    const service: ZoteroServiceId = isValidZoteroService(data.service) ? data.service : defaultSettings.service;
    let endpoint = '';
    const candidate = bounded(data.endpoint, 2048);
    if (candidate) {
        try {
            endpoint = normalizeServiceEndpoint(service, candidate);
        } catch { /* 损坏或含凭据的旧地址不进入任务快照。 */ }
    }
    const serviceProfiles = normalizeServiceProfiles(data.serviceProfiles);
    return {
        sourceLanguage: language(data.sourceLanguage, defaultSettings.sourceLanguage, true),
        targetLanguage: language(data.targetLanguage, defaultSettings.targetLanguage),
        service,
        endpoint,
        model: bounded(data.model, 200),
        apiKey: bounded(data.apiKey, 16_384),
        glossary: bounded(data.glossary, 20_000),
        output: data.output === 'translated' ? 'translated' : 'bilingual',
        autoOpen: typeof data.autoOpen === 'boolean' ? data.autoOpen : defaultSettings.autoOpen,
        thinkingEffort: thinkingEffort(data.thinkingEffort),
        pdfPresentation: pdfPresentation(data.pdfPresentation),
        pdfQualityPreset: pdfQualityPreset(data.pdfQualityPreset),
        translationStyle: translationStyle(data.translationStyle),
        customPrompt: bounded(data.customPrompt, MAX_CUSTOM_PROMPT_CHARS),
        enableDiscourseContext: typeof data.enableDiscourseContext === 'boolean'
            ? data.enableDiscourseContext : defaultSettings.enableDiscourseContext,
        concurrency: concurrencyMode(data.concurrency),
        ...(serviceProfiles ? {serviceProfiles} : {}),
        autoTranslateSelection: typeof data.autoTranslateSelection === 'boolean'
            ? data.autoTranslateSelection : defaultSettings.autoTranslateSelection,
        hoverSentenceHighlight: typeof data.hoverSentenceHighlight === 'boolean'
            ? data.hoverSentenceHighlight : defaultSettings.hoverSentenceHighlight,
        informationHighlight: typeof data.informationHighlight === 'boolean'
            ? data.informationHighlight : defaultSettings.informationHighlight,
        informationHighlightDensity: highlightDensity(data.informationHighlightDensity),
        informationHighlightColor: highlightColor(data.informationHighlightColor),
        informationHighlightStyle: highlightStyle(data.informationHighlightStyle),
        readingRuler: typeof data.readingRuler === 'boolean'
            ? data.readingRuler : defaultSettings.readingRuler,
    };
}
