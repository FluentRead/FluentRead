import {describe, expect, it} from 'vitest';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
import {translate} from '@/src/core/i18n';
import {modelUsageChineseMessages, modelUsageMessages} from '@/src/core/i18n/messages/modelUsage';
import type {UiLanguage} from '@/src/core/i18n/types';

registerAllUiLanguageBundles();

const locales: readonly Exclude<UiLanguage, 'zh-CN'>[] = [
    'zh-TW',
    'en-US',
    'ja-JP',
    'ko-KR',
    'fr-FR',
    'ru-RU',
    'es-ES',
];

function placeholders(value: string): string[] {
    return [...value.matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
}

describe('模型用量界面文案', () => {
    it('八种界面语言拥有完全一致的 key 与占位符，且全部合并进全局语言目录', () => {
        const keys = Object.keys(modelUsageChineseMessages).sort();
        expect(keys.length).toBeGreaterThan(80);
        expect(modelUsageMessages['zh-CN']).toBe(modelUsageChineseMessages);

        for (const language of locales) {
            const catalog = modelUsageMessages[language];
            expect(Object.keys(catalog).sort(), language).toEqual(keys);
            for (const key of keys) {
                const typedKey = key as keyof typeof modelUsageChineseMessages;
                const source = modelUsageChineseMessages[typedKey];
                const localized = catalog[typedKey];
                expect(placeholders(localized), `${language}: ${key}`).toEqual(placeholders(source));
                if (language !== 'ja-JP' && language !== 'zh-TW') {
                    if (/[\u3400-\u9fff]/u.test(source)) {
                        expect(localized, `${language}: ${key}`).not.toBe(source);
                    }
                    expect(localized, `${language}: ${key}`).not.toMatch(/[\u3400-\u9fff]/u);
                }
                expect(translate(key, language), `${language}: ${key}`).toBe(localized);
            }
        }

        expect(translate('modelUsage.card.tokens', 'zh-CN')).toBe('Token 总量');
        expect(translate('modelUsage.card.tokens', 'en-US')).toBe('Total tokens');
        expect(translate('modelUsage.log.page', 'en-US', {page: 2, pages: 4})).toBe('Page 2 of 4');
    });
});
