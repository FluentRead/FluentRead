/**
 * @file tests/learningCenterI18n.test.ts
 * 文件职责：验证学习中心八语言模块化文案目录的键完整性、占位符一致性与格式化函数全分支覆盖。
 * 主要内容：核对八种语言 JSON 拥有完全相同的键集合与非空文本、一致的模板占位符，并覆盖语言归一化、未知语言回退简体中文以及参数插值与未知占位符保留行为。
 * 模块边界：仅测试纯静态 i18n 模块 src/core/i18n/messages/learningCenter.ts，不触及 DOM、Vue 或存储层。
 */
import {describe, expect, it} from 'vitest';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';
import {
    getLearningCenterMessage,
    getLearningCenterMessages,
    learningCenterChineseMessages,
    learningCenterMessages,
    type LearningCenterMessageKey,
} from '@/src/core/i18n/messages/learningCenter';

function placeholders(template: string): string[] {
    return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)].map(match => match[1]).sort();
}

describe('learningCenter modular i18n messages', () => {
    it('keeps identical non-empty keys and placeholders across all 8 supported locales', () => {
        const expectedLocales = UI_LANGUAGE_OPTIONS.map(option => option.value).sort();
        expect(Object.keys(learningCenterMessages).sort()).toEqual(expectedLocales);

        const baseKeys = Object.keys(learningCenterChineseMessages).sort() as LearningCenterMessageKey[];
        expect(baseKeys.length).toBeGreaterThan(100);

        for (const locale of expectedLocales) {
            const catalog = learningCenterMessages[locale];
            expect(Object.keys(catalog).sort(), `locale ${locale} key mismatch`).toEqual(baseKeys);
            for (const key of baseKeys) {
                const value = catalog[key];
                expect(typeof value, `${locale}.${key}`).toBe('string');
                expect(value.trim().length, `${locale}.${key} empty`).toBeGreaterThan(0);
                expect(placeholders(value), `${locale}.${key} placeholders`).toEqual(
                    placeholders(learningCenterChineseMessages[key]),
                );
            }
        }
    });

    it('resolves normalized locales and falls back to zh-CN for unknown inputs', () => {
        expect(getLearningCenterMessages('en-US')['tabs.saved']).toBe('Saved & Review');
        expect(getLearningCenterMessages('ja-JP')['tabs.materials']).toBe('学習資料');
        expect(getLearningCenterMessages('zh-TW')['tabs.memory']).toBe('學習筆記');
        expect(getLearningCenterMessages('ko-KR')['tabs.history']).toBe('읽기 기록');
        expect(getLearningCenterMessages('fr-FR')['tabs.materials']).toBe('Supports');
        expect(getLearningCenterMessages('ru-RU')['tabs.memory']).toBe('Учебные заметки');
        expect(getLearningCenterMessages('es-ES')['tabs.history']).toBe('Historial');
        expect(getLearningCenterMessages('unknown-locale')).toBe(learningCenterChineseMessages);
        expect(getLearningCenterMessages(undefined)).toBe(learningCenterChineseMessages);
    });

    it('formats templates with parameter interpolation and preserves unprovided placeholders', () => {
        expect(getLearningCenterMessage('en-US', 'tabs.saved')).toBe('Saved & Review');
        expect(getLearningCenterMessage('en-US', 'saved.reviewBtn', {count: 12})).toBe('Review 12');
        expect(getLearningCenterMessage('zh-CN', 'saved.pageInfo', {page: 2, total: 5, count: 96})).toBe(
            '第 2 / 5 页 · 共 96 条',
        );
        expect(getLearningCenterMessage('en-US', 'saved.pageInfo', {page: 1})).toBe(
            'Page 1 / {total} · {count} items',
        );
    });
});
