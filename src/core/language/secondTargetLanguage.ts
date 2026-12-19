/**
 * @file src/core/language/secondTargetLanguage.ts
 *
 * 文件职责：当页面语言已与目标语言相同、继续翻译只会原样返回时，为一键“切换目标语言”确定性地解析第二目标语言，并保证绝不回到同一种阅读语言。
 * 主要内容：导出 readConfiguredSecondTargetLanguage、resolveAlternateTargetLanguage 与 resolveEffectiveTargetLanguage；比较一律走 codes.ts 的规范代码（en-US 与 en 相同、zh-Hans 与 zh-Hant 不同、非默认脚本保留），候选顺序为用户配置的 secondTargetLanguage、界面推荐的主目标语言、智能默认（中文↔英文，其他语言→英文，英文且无主目标→简体中文），返回值保留候选原写法以便直接写回配置。
 * 模块边界：纯函数，不读取配置存储、不识别文本语言、不触碰 DOM 或通知；调用方传入当前目标、界面推荐目标与可选的第二目标。
 */

import {isLanguageCodeMatch, normalizeLanguageCode} from './codes';

export interface AlternateTargetLanguageOptions {
    /** 用户的主阅读语言（通常取界面语言推荐的目标语言）。 */
    primaryTargetLanguage?: unknown;
    /** 用户配置的第二目标语言；非法、auto 或与当前目标相同时忽略。 */
    secondTargetLanguage?: unknown;
}

export interface EffectiveTargetLanguageInput extends AlternateTargetLanguageOptions {
    /** 页面或段落的检测语言。 */
    detectedLanguage: unknown;
    /** 当前配置的目标语言。 */
    targetLanguage: string;
}

const DEFAULT_ALTERNATE_FOR_ENGLISH = 'zh-Hans';
const DEFAULT_ALTERNATE = 'en';

/** 读取配置对象上的 secondTargetLanguage；缺失或不是合法语言代码时返回空字符串。 */
export function readConfiguredSecondTargetLanguage(source: object): string {
    const value = (source as {secondTargetLanguage?: unknown}).secondTargetLanguage;
    return typeof value === 'string' && normalizeLanguageCode(value) ? value.trim() : '';
}

function usableCandidate(candidate: unknown, currentCode: string): string | undefined {
    if (typeof candidate !== 'string') return undefined;
    const code = normalizeLanguageCode(candidate);
    return code && code !== currentCode ? candidate.trim() : undefined;
}

/**
 * 解析与当前目标语言不同的备选目标语言：优先用户配置的第二目标语言，其次主目标语言，
 * 最后按智能默认（中文或其他语言→英文，英文→简体中文）。当前目标无法识别时同样给出安全默认。
 */
export function resolveAlternateTargetLanguage(
    currentTargetLanguage: string,
    options: AlternateTargetLanguageOptions = {},
): string {
    const current = normalizeLanguageCode(currentTargetLanguage);
    return usableCandidate(options.secondTargetLanguage, current)
        ?? usableCandidate(options.primaryTargetLanguage, current)
        ?? (current === 'en' ? DEFAULT_ALTERNATE_FOR_ENGLISH : DEFAULT_ALTERNATE);
}

/**
 * 解析实际应使用的目标语言：检测语言与当前目标相同（简繁、非默认脚本必须一致，地区差异视为相同）时
 * 换成备选目标语言，否则保持当前目标语言；当前目标本身非法或为 auto 时同样回退到备选，避免写回无效值。
 */
export function resolveEffectiveTargetLanguage(input: EffectiveTargetLanguageInput): string {
    const unusableTarget = !normalizeLanguageCode(input.targetLanguage);
    return unusableTarget || isLanguageCodeMatch(input.detectedLanguage, input.targetLanguage)
        ? resolveAlternateTargetLanguage(input.targetLanguage, input)
        : input.targetLanguage;
}
