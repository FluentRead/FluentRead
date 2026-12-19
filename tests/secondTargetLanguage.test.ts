import {describe, expect, it} from 'vitest';
import {
    readConfiguredSecondTargetLanguage,
    resolveAlternateTargetLanguage,
    resolveEffectiveTargetLanguage,
} from '@/src/core/language/secondTargetLanguage';
import {normalizeLanguageCode} from '@/src/core/language/codes';

describe('readConfiguredSecondTargetLanguage', () => {
    it('只接受合法语言代码并去除空白', () => {
        expect(readConfiguredSecondTargetLanguage({secondTargetLanguage: ' ja '})).toBe('ja');
        expect(readConfiguredSecondTargetLanguage({secondTargetLanguage: 'zh-Hant'})).toBe('zh-Hant');
        expect(readConfiguredSecondTargetLanguage({})).toBe('');
        expect(readConfiguredSecondTargetLanguage({secondTargetLanguage: 42})).toBe('');
        expect(readConfiguredSecondTargetLanguage({secondTargetLanguage: 'auto'})).toBe('');
        expect(readConfiguredSecondTargetLanguage({secondTargetLanguage: ''})).toBe('');
    });
});

describe('resolveAlternateTargetLanguage', () => {
    it('第二目标语言优先于主目标语言', () => {
        expect(resolveAlternateTargetLanguage('en', {secondTargetLanguage: 'ja', primaryTargetLanguage: 'zh-Hans'})).toBe('ja');
    });

    it('第二目标语言与当前目标同一阅读语言时（en-US 与 en）改用主目标语言', () => {
        expect(resolveAlternateTargetLanguage('en', {secondTargetLanguage: 'en-US', primaryTargetLanguage: 'zh-Hant'})).toBe('zh-Hant');
        expect(resolveAlternateTargetLanguage('en-GB', {secondTargetLanguage: 'en', primaryTargetLanguage: 'fr'})).toBe('fr');
    });

    it('简繁中文是不同的阅读语言：zh-CN 与 zh-Hans 相同，zh-TW 与 zh-Hans 不同', () => {
        expect(resolveAlternateTargetLanguage('zh-Hans', {secondTargetLanguage: 'zh-CN', primaryTargetLanguage: 'zh-TW'})).toBe('zh-TW');
        expect(resolveAlternateTargetLanguage('zh-Hans', {secondTargetLanguage: 'zh-TW'})).toBe('zh-TW');
        expect(resolveAlternateTargetLanguage('zh-Hant', {secondTargetLanguage: 'zh-TW'})).toBe('en');
    });

    it('没有可用配置时使用智能默认：中文与其他语言切到英文，英文切到简体中文', () => {
        expect(resolveAlternateTargetLanguage('zh-Hans')).toBe('en');
        expect(resolveAlternateTargetLanguage('zh-Hant', {})).toBe('en');
        expect(resolveAlternateTargetLanguage('fr', {primaryTargetLanguage: 'fr'})).toBe('en');
        expect(resolveAlternateTargetLanguage('en')).toBe('zh-Hans');
        expect(resolveAlternateTargetLanguage('en-US', {primaryTargetLanguage: 'en'})).toBe('zh-Hans');
    });

    it('忽略非字符串、auto 与非法候选，当前目标无法识别时给出安全默认', () => {
        expect(resolveAlternateTargetLanguage('en', {secondTargetLanguage: 7, primaryTargetLanguage: null})).toBe('zh-Hans');
        expect(resolveAlternateTargetLanguage('en', {secondTargetLanguage: 'auto', primaryTargetLanguage: '??'})).toBe('zh-Hans');
        expect(resolveAlternateTargetLanguage('', {secondTargetLanguage: 'de'})).toBe('de');
        expect(resolveAlternateTargetLanguage('auto')).toBe('en');
    });

    it('任何输入组合都不会回到当前阅读语言', () => {
        const languages = ['en', 'en-US', 'zh-Hans', 'zh-CN', 'zh-Hant', 'zh-TW', 'ja', 'fr', 'pt-BR', 'sr-Latn', 'sr', 'de', ''];
        for (const current of languages) {
            for (const second of [...languages, undefined]) {
                for (const primary of [...languages, undefined]) {
                    const next = resolveAlternateTargetLanguage(current, {secondTargetLanguage: second, primaryTargetLanguage: primary});
                    expect(normalizeLanguageCode(next)).not.toBe('');
                    expect(normalizeLanguageCode(next)).not.toBe(normalizeLanguageCode(current));
                }
            }
        }
    });
});

describe('resolveEffectiveTargetLanguage', () => {
    it('检测语言与目标语言相同（含地区差异）时解析第二目标语言', () => {
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'en-GB', targetLanguage: 'en', secondTargetLanguage: 'zh-Hant'})).toBe('zh-Hant');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'zh-Hans', targetLanguage: 'zh-CN'})).toBe('en');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'eng', targetLanguage: 'en-US'})).toBe('zh-Hans');
    });

    it('检测语言不同、简繁不同或书写体系未知的中文时保持当前目标语言', () => {
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'fr', targetLanguage: 'en', secondTargetLanguage: 'ja'})).toBe('en');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'zh-Hant', targetLanguage: 'zh-Hans'})).toBe('zh-Hans');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'zh', targetLanguage: 'zh-Hans'})).toBe('zh-Hans');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: undefined, targetLanguage: 'en'})).toBe('en');
    });

    it('当前目标本身无效时回退到备选目标语言而不是写回无效值', () => {
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'en', targetLanguage: '', primaryTargetLanguage: 'es'})).toBe('es');
        expect(resolveEffectiveTargetLanguage({detectedLanguage: 'en', targetLanguage: 'auto'})).toBe('en');
    });
});
