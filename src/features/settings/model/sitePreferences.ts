/**
 * @file src/features/settings/model/sitePreferences.ts
 * 文件职责：将自动翻译、排除自动翻译、禁用扩展、隐藏悬浮球、仅译文和智能高亮网站规则组合成可编辑偏好与可解释的生效状态。
 * 主要内容：按站点规则模式（精确主机或 *.子域通配）去重展示、生成仅涉及目标规则的更新、保留重叠偏好，并复用运行时特异性与拒绝优先判定解释生效原因。
 * 模块边界：不持久化、不读取标签页、不请求网址；数据来自现有配置，禁用扩展优先于自动翻译且不清除其他偏好。
 */
import {
    findBestSiteRuleMatch,
    getSiteBaseDomain,
    normalizeSiteHostname,
    normalizeSiteRulePattern,
    normalizeSiteRulePatterns,
    resolveSiteAutoTranslateState,
    resolveSiteRuleBooleanPair,
    resolveSiteTranslationDisplay,
} from '@/src/core/site-rules/domain';

export type SiteInformationHighlightPreference = 'default' | 'enabled' | 'disabled';

export interface SitePreferences {
    on: boolean;
    autoTranslate: boolean;
    disableFloatingBall: boolean;
    alwaysTranslateDomains: string[];
    neverAutoTranslateDomains?: string[];
    disabledExtensionDomains: string[];
    floatingBallDisabledDomains: string[];
    translationOnlyDomains?: string[];
    informationHighlightEnabledDomains?: string[];
    informationHighlightDisabledDomains?: string[];
    informationHighlight?: {enabled?: boolean};
    display?: number;
}

export type SitePreferenceLists = Pick<
    SitePreferences,
    | 'alwaysTranslateDomains'
    | 'neverAutoTranslateDomains'
    | 'disabledExtensionDomains'
    | 'floatingBallDisabledDomains'
    | 'translationOnlyDomains'
    | 'informationHighlightEnabledDomains'
    | 'informationHighlightDisabledDomains'
>;

export interface SitePreferenceRow {
    domain: string;
    alwaysTranslate: boolean;
    neverAutoTranslate: boolean;
    extensionDisabled: boolean;
    floatingBallHidden: boolean;
    translationOnly: boolean;
    informationHighlight: SiteInformationHighlightPreference;
}

export type SitePreferenceRowInput = Omit<SitePreferenceRow, 'domain' | 'neverAutoTranslate' | 'informationHighlight'> & {
    neverAutoTranslate?: boolean;
    informationHighlight?: SiteInformationHighlightPreference;
};

export interface SitePreferencePreview {
    url: string;
    domain: string | null;
    hostname: string | null;
    extension: 'paused' | 'disabled' | 'enabled';
    disabledMatchedRule: string | null;
    translation: 'paused' | 'disabled' | 'global' | 'site' | 'manual';
    neverAutoTranslate: boolean;
    autoTranslateMatchedRule: string | null;
    autoTranslateExcludedByRule: string | null;
    floatingBall: 'paused' | 'disabled' | 'hidden-global' | 'hidden-site' | 'visible';
    floatingBallMatchedRule: string | null;
    display: 'bilingual' | 'single';
    displayMatchedRule: string | null;
    informationHighlight: 'paused' | 'disabled' | 'site-disabled' | 'site-enabled' | 'global' | 'manual';
    informationHighlightMatchedRule: string | null;
}

/** 同一站点规则模式只出现一行，不改变存储格式或悄悄消除用户的重叠偏好。 */
export function listSitePreferences(config: SitePreferenceLists): SitePreferenceRow[] {
    const always = new Set(normalizeSiteRulePatterns(config.alwaysTranslateDomains));
    const never = new Set(normalizeSiteRulePatterns(config.neverAutoTranslateDomains));
    const disabled = new Set(normalizeSiteRulePatterns(config.disabledExtensionDomains));
    const hidden = new Set(normalizeSiteRulePatterns(config.floatingBallDisabledDomains));
    const single = new Set(normalizeSiteRulePatterns(config.translationOnlyDomains));
    const highlightOn = new Set(normalizeSiteRulePatterns(config.informationHighlightEnabledDomains));
    const highlightOff = new Set(normalizeSiteRulePatterns(config.informationHighlightDisabledDomains));
    return [...new Set([...always, ...never, ...disabled, ...hidden, ...single, ...highlightOn, ...highlightOff])]
        .sort((a, b) => a.localeCompare(b)).map((domain) => ({
            domain,
            alwaysTranslate: always.has(domain),
            neverAutoTranslate: never.has(domain),
            extensionDisabled: disabled.has(domain),
            floatingBallHidden: hidden.has(domain),
            translationOnly: single.has(domain),
            informationHighlight: highlightOff.has(domain) ? 'disabled' : highlightOn.has(domain) ? 'enabled' : 'default',
        }));
}

/** 添加、修改、删除与撤销均只重建网站名单，绝不写入全局开关或适配包。 */
export function updateSitePreference(
    config: SitePreferenceLists,
    input: string,
    row: SitePreferenceRowInput | null,
): SitePreferenceLists | null {
    const pattern = normalizeSiteRulePattern(input);
    if (!pattern) return null;
    const update = (values: string[] | undefined, included: boolean) => {
        const result = normalizeSiteRulePatterns(values).filter((value) => value !== pattern);
        if (included) result.push(pattern);
        return result;
    };
    const existingNever = normalizeSiteRulePatterns(config.neverAutoTranslateDomains).includes(pattern);
    const nextNever = row === null
        ? false
        : row.neverAutoTranslate === undefined
            ? existingNever
            : row.neverAutoTranslate === true;
    return {
        alwaysTranslateDomains: update(config.alwaysTranslateDomains, row?.alwaysTranslate === true),
        neverAutoTranslateDomains: update(config.neverAutoTranslateDomains, nextNever),
        disabledExtensionDomains: update(config.disabledExtensionDomains, row?.extensionDisabled === true),
        floatingBallDisabledDomains: update(config.floatingBallDisabledDomains, row?.floatingBallHidden === true),
        translationOnlyDomains: update(config.translationOnlyDomains, row?.translationOnly === true),
        informationHighlightEnabledDomains: update(config.informationHighlightEnabledDomains, row?.informationHighlight === 'enabled'),
        informationHighlightDisabledDomains: update(config.informationHighlightDisabledDomains, row?.informationHighlight === 'disabled'),
    };
}

/** 只接受完整 HTTP(S) 网址；未识别公共后缀名单不影响全局自动翻译的既有语义。 */
export function previewSitePreferences(input: string, config: SitePreferences): SitePreferencePreview | null {
    let url: URL;
    try { url = new URL(input.trim()); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const domain = getSiteBaseDomain(url);
    const hostname = normalizeSiteHostname(url) || null;
    const disabledMatch = findBestSiteRuleMatch(url, config.disabledExtensionDomains);
    const extension = !config.on ? 'paused' : disabledMatch ? 'disabled' : 'enabled';
    const disabledMatchedRule = extension === 'disabled' ? disabledMatch?.pattern ?? null : null;

    const autoTranslate = resolveSiteAutoTranslateState(url, config);
    const translation: SitePreferencePreview['translation'] = extension !== 'enabled'
        ? extension
        : autoTranslate.reason === 'global'
            ? 'global'
            : autoTranslate.reason === 'matched-by-rule'
                ? 'site'
                : 'manual';
    const neverAutoTranslate = extension === 'enabled' && autoTranslate.reason === 'excluded-by-rule';
    const autoTranslateMatchedRule = extension === 'enabled' && autoTranslate.reason === 'matched-by-rule'
        ? autoTranslate.matchedPattern
        : null;
    const autoTranslateExcludedByRule = neverAutoTranslate ? autoTranslate.matchedPattern : null;

    const displayMatch = findBestSiteRuleMatch(url, config.translationOnlyDomains);
    const display = resolveSiteTranslationDisplay({...config, display: config.display ?? 1}, url) === 0 ? 'single' : 'bilingual';
    const displayMatchedRule = displayMatch?.pattern ?? null;

    const ballMatch = findBestSiteRuleMatch(url, config.floatingBallDisabledDomains);
    const floatingBall: SitePreferencePreview['floatingBall'] = extension !== 'enabled'
        ? extension
        : config.disableFloatingBall
            ? 'hidden-global'
            : ballMatch
                ? 'hidden-site'
                : 'visible';
    const floatingBallMatchedRule = floatingBall === 'hidden-site' ? ballMatch?.pattern ?? null : null;

    const highlightPair = resolveSiteRuleBooleanPair(
        url,
        config.informationHighlightEnabledDomains,
        config.informationHighlightDisabledDomains,
    );
    const informationHighlight: SitePreferencePreview['informationHighlight'] = extension !== 'enabled'
        ? extension
        : highlightPair.state === 'disabled'
            ? 'site-disabled'
            : highlightPair.state === 'enabled'
                ? 'site-enabled'
                : config.informationHighlight?.enabled === true
                    ? 'global'
                    : 'manual';
    const informationHighlightMatchedRule = extension === 'enabled' && highlightPair.state !== 'default'
        ? highlightPair.matchedPattern
        : null;

    return {
        url: url.href,
        domain,
        hostname,
        extension,
        disabledMatchedRule,
        translation,
        neverAutoTranslate,
        autoTranslateMatchedRule,
        autoTranslateExcludedByRule,
        floatingBall,
        floatingBallMatchedRule,
        display,
        displayMatchedRule,
        informationHighlight,
        informationHighlightMatchedRule,
    };
}
