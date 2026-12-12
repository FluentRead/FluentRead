/**
 * @file tests/inputTranslationConfig.test.ts
 * 文件职责：验证输入框翻译配置的默认值、边界规范化、服务保留和提示词变量补齐规则。
 * 主要内容：覆盖 interval 的整数范围、无效服务回退、已配置自定义服务保留、用户提示词原文保留与执行变量补齐。
 * 模块边界：本文件只测试 core 配置纯函数，不访问浏览器、不调用翻译服务，也不验证设置界面渲染。
 */
import {describe, expect, it} from 'vitest';
import {services} from '@/src/core/config/catalog';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    DEFAULT_INPUT_BOX_TRANSLATION_DELIMITER,
    DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL,
    DEFAULT_INPUT_BOX_TRANSLATION_PROMPT,
    DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT,
    completeInputBoxTranslationPrompt,
    INPUT_BOX_TRANSLATION_INTERVAL_MAX,
    INPUT_BOX_TRANSLATION_INTERVAL_MIN,
    inputBoxTranslationHotkeyDisplayName,
    isSupportedCustomInputBoxTranslationHotkey,
    matchesCustomInputBoxTranslationHotkey,
    normalizeCustomInputBoxTranslationHotkey,
    normalizeInputBoxTranslationDelimiter,
    normalizeInputBoxTranslationDelimiterEnabled,
    normalizeInputBoxTranslationInterval,
    normalizeInputBoxTranslationModel,
    normalizeInputBoxTranslationOutputMode,
    normalizeInputBoxTranslationPrompt,
    normalizeInputBoxTranslationService,
    parseInputBoxPartialTranslation,
    supportsInputBoxTranslationPrompt,
} from '@/src/core/config/inputTranslation';

describe('输入框翻译配置', () => {
    it.each([NaN, Infinity, -Infinity, '700', null])('非有限或非数字间隔 %s 使用默认值，不产生零延迟连击', value => {
        expect(normalizeInputBoxTranslationInterval(value)).toBe(DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL);
    });

    it('双语追加显式保存，旧配置和非法值继续替换原文', () => {
        expect(normalizeConfig({inputBoxTranslationOutputMode: 'prepend'}).inputBoxTranslationOutputMode).toBe('prepend');
        expect(new Config().inputBoxTranslationOutputMode).toBe('replace');
        expect(normalizeConfig({}).inputBoxTranslationOutputMode).toBe('replace');
        expect(normalizeConfig({inputBoxTranslationOutputMode: 'append'}).inputBoxTranslationOutputMode).toBe('append');
        for (const value of [undefined, null, true, 'unknown', 'replace']) {
            expect(normalizeInputBoxTranslationOutputMode(value)).toBe('replace');
        }
    });
    it('保留默认服务、空模型与独立默认提示词，并规范化 interval', () => {
        const config = normalizeConfig({});
        expect(config.inputBoxTranslationInterval).toBe(DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL);
        expect(config.inputBoxTranslationService).toBe('');
        expect(config.inputBoxTranslationModel).toBe('');
        expect(config.inputBoxTranslationPrompt).toBe('');
        expect(config.inputBoxTranslationSystemPrompt).toBe('');
        expect(DEFAULT_INPUT_BOX_TRANSLATION_PROMPT).toContain('{{origin}}');
        expect(DEFAULT_INPUT_BOX_TRANSLATION_PROMPT).toContain('{{to}}');
        expect(DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT).toContain('translation');

        expect(normalizeConfig({inputBoxTranslationInterval: 199}).inputBoxTranslationInterval)
            .toBe(INPUT_BOX_TRANSLATION_INTERVAL_MIN);
        expect(normalizeConfig({inputBoxTranslationInterval: 2001.8}).inputBoxTranslationInterval)
            .toBe(INPUT_BOX_TRANSLATION_INTERVAL_MAX);
        expect(normalizeConfig({inputBoxTranslationInterval: 801.9}).inputBoxTranslationInterval).toBe(801);
    });

    it('无效服务回退跟随默认，合法配置服务和用户文本保留', () => {
        const customOpenAIProviders = [{
            id: 'custom:input',
            name: '输入服务',
            endpoint: 'https://example.test/v1',
            models: ['input-model'],
        }];
        const config = normalizeConfig({
            inputBoxTranslationService: 'custom:input',
            customOpenAIProviders,
            inputBoxTranslationModel: '  input-model  ',
            inputBoxTranslationPrompt: '  语气自然  \n',
            inputBoxTranslationSystemPrompt: '  只输出译文  \n',
        });
        expect(config.inputBoxTranslationService).toBe('custom:input');
        expect(config.inputBoxTranslationModel).toBe('input-model');
        expect(config.inputBoxTranslationPrompt).toBe('  语气自然  \n');
        expect(config.inputBoxTranslationSystemPrompt).toBe('  只输出译文  \n');
        expect(normalizeConfig({inputBoxTranslationService: 'unknown'}).inputBoxTranslationService)
            .toBe('');
    });

    it('执行 prompt 只补齐缺失变量，并保留用户原始指令', () => {
        const prompt = '语气自然，不要解释';
        const completed = completeInputBoxTranslationPrompt(prompt);
        expect(completed).toContain(prompt);
        expect(completed).toContain('{{to}}');
        expect(completed).toContain('{{origin}}');
        expect(completeInputBoxTranslationPrompt('已有 {{to}}\n原文 {{origin}}')).toBe('已有 {{to}}\n原文 {{origin}}');
        expect(completeInputBoxTranslationPrompt('')).toBe(DEFAULT_INPUT_BOX_TRANSLATION_PROMPT);
        expect(new Config().inputBoxTranslationPrompt).toBe('');
    });

    it('覆盖服务、模型、提示词和 interval 规范化的异常与能力分支', () => {
        expect(normalizeInputBoxTranslationInterval('bad')).toBe(DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL);
        expect(normalizeInputBoxTranslationInterval(200.9)).toBe(200);
        expect(normalizeInputBoxTranslationModel(12)).toBe('');
        expect(normalizeInputBoxTranslationPrompt(12)).toBe('');
        expect(normalizeInputBoxTranslationService(null)).toBe('');
        expect(normalizeInputBoxTranslationService('custom:missing')).toBe('');
        expect(normalizeInputBoxTranslationService(services.microsoft)).toBe(services.microsoft);
        expect(normalizeInputBoxTranslationService(services.deepseek)).toBe(services.deepseek);
        expect(supportsInputBoxTranslationPrompt(services.deepseek, 'deepseek-chat')).toBe(true);
        expect(supportsInputBoxTranslationPrompt(services.tongyi, 'qwen-mt-plus')).toBe(false);
        expect(supportsInputBoxTranslationPrompt(services.microsoft)).toBe(false);
    });

    it('自定义快捷键只接受修饰键组合或功能键，规范化并参与快捷方案冲突保留', () => {
        expect(new Config().customInputBoxTranslationHotkey).toBe('');
        expect(isSupportedCustomInputBoxTranslationHotkey('Option+Enter')).toBe(true);
        expect(isSupportedCustomInputBoxTranslationHotkey('Ctrl+Shift+T')).toBe(true);
        expect(isSupportedCustomInputBoxTranslationHotkey('f9')).toBe(true);
        expect(isSupportedCustomInputBoxTranslationHotkey('Space')).toBe(false);
        expect(isSupportedCustomInputBoxTranslationHotkey('Enter')).toBe(false);
        expect(isSupportedCustomInputBoxTranslationHotkey('1')).toBe(false);
        expect(isSupportedCustomInputBoxTranslationHotkey('a')).toBe(false);
        expect(isSupportedCustomInputBoxTranslationHotkey('Meta+Enter')).toBe(false);
        expect(isSupportedCustomInputBoxTranslationHotkey(null)).toBe(false);

        expect(normalizeCustomInputBoxTranslationHotkey('Option+Enter')).toBe('Alt+Enter');
        expect(normalizeCustomInputBoxTranslationHotkey('f9')).toBe('F9');
        expect(normalizeCustomInputBoxTranslationHotkey('Space')).toBe('');
        expect(normalizeCustomInputBoxTranslationHotkey(undefined)).toBe('');

        expect(inputBoxTranslationHotkeyDisplayName('Alt+Enter')).toMatch(/^(Alt|Option)\+Enter$/u);
        expect(inputBoxTranslationHotkeyDisplayName('')).toBe('');

        expect(matchesCustomInputBoxTranslationHotkey({
            key: 'Enter', code: 'Enter', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false,
        } as KeyboardEvent, 'Alt+Enter')).toBe(true);
        expect(matchesCustomInputBoxTranslationHotkey({
            key: 'Enter', code: 'Enter', altKey: false, ctrlKey: false, shiftKey: false, metaKey: false,
        } as KeyboardEvent, 'Alt+Enter')).toBe(false);
        expect(matchesCustomInputBoxTranslationHotkey({
            key: 'Enter', code: 'Enter', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false,
        } as KeyboardEvent, '')).toBe(false);

        const valid = normalizeConfig({
            inputBoxTranslationTrigger: 'custom',
            customInputBoxTranslationHotkey: 'Option+Enter',
            quickTranslationProfiles: [{
                id: 'quick-1', enabled: true, action: 'full-page', hotkey: 'Alt+Enter',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            }],
        });
        expect(valid.inputBoxTranslationTrigger).toBe('custom');
        expect(valid.customInputBoxTranslationHotkey).toBe('Alt+Enter');
        expect(valid.quickTranslationProfiles[0]?.enabled).toBe(false);

        const fallback = normalizeConfig({
            inputBoxTranslationTrigger: 'custom',
            customInputBoxTranslationHotkey: 'Space',
        });
        expect(fallback.inputBoxTranslationTrigger).toBe('disabled');
        expect(fallback.customInputBoxTranslationHotkey).toBe('');
    });

    it('部分翻译分隔符规范化：限制 1–8 非空白字符并避开与三连等号/短横线冲突', () => {
        expect(new Config().inputBoxTranslationDelimiterEnabled).toBe(false);
        expect(new Config().inputBoxTranslationDelimiter).toBe(DEFAULT_INPUT_BOX_TRANSLATION_DELIMITER);

        expect(normalizeInputBoxTranslationDelimiterEnabled(true)).toBe(true);
        expect(normalizeInputBoxTranslationDelimiterEnabled(false)).toBe(false);
        expect(normalizeInputBoxTranslationDelimiterEnabled('true')).toBe(false);

        expect(normalizeInputBoxTranslationDelimiter(undefined)).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('   ')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('/ /')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('123456789')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter(' @@ ')).toBe('@@');
        expect(normalizeInputBoxTranslationDelimiter('==', 'triple_equal')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('---', 'triple_dash')).toBe('//');
        expect(normalizeInputBoxTranslationDelimiter('--', 'triple_space')).toBe('--');

        const normalized = normalizeConfig({
            inputBoxTranslationTrigger: 'triple_dash',
            inputBoxTranslationDelimiterEnabled: true,
            inputBoxTranslationDelimiter: '--',
        });
        expect(normalized.inputBoxTranslationDelimiterEnabled).toBe(true);
        expect(normalized.inputBoxTranslationDelimiter).toBe('//');
    });

    it('parseInputBoxPartialTranslation 精准解析边界分隔符与语言指令，严格避开 URL 与文件路径', () => {
        // 未启用或空文本均不匹配
        expect(parseInputBoxPartialTranslation('Hello // 你好')).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('Hello // 你好', {enabled: false})).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('', {enabled: true})).toEqual({matched: false});

        // 严格避开 URL 与文件路径
        expect(parseInputBoxPartialTranslation('Check https://example.com/ja for details', {enabled: true})).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('See http://localhost:3000/en/docs', {enabled: true})).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('Run /usr/bin/env or /ja/index.html', {enabled: true})).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('Unknown /zz hello world', {enabled: true})).toEqual({matched: false});
        expect(parseInputBoxPartialTranslation('No space after /ja', {enabled: true})).toEqual({matched: false});

        // 含 URL 后再跟合法 // 分隔符：跳过 URL，命中末尾 //
        expect(parseInputBoxPartialTranslation('Check https://a.com/ja for details // 顺便问一下', {enabled: true})).toEqual({
            matched: true,
            prefix: 'Check https://a.com/ja for details ',
            delimiterRaw: '// ',
            segmentStart: 35,
            segmentEnd: 43,
            sourceText: '顺便问一下',
        });

        // 字符串起始与换行后均合法；无尾部空格也支持
        expect(parseInputBoxPartialTranslation('//你好世界', {enabled: true})).toEqual({
            matched: true,
            prefix: '',
            delimiterRaw: '//',
            segmentStart: 0,
            segmentEnd: 6,
            sourceText: '你好世界',
        });
        expect(parseInputBoxPartialTranslation('Line 1\n// 第二行', {enabled: true})).toEqual({
            matched: true,
            prefix: 'Line 1\n',
            delimiterRaw: '// ',
            segmentStart: 7,
            segmentEnd: 13,
            sourceText: '第二行',
        });

        // 分隔符后仅空白返回空 sourceText（调用方温和提示空内容而不误翻前半段）
        expect(parseInputBoxPartialTranslation('Keep prefix //   ', {enabled: true})).toEqual({
            matched: true,
            prefix: 'Keep prefix ',
            delimiterRaw: '//   ',
            segmentStart: 12,
            segmentEnd: 17,
            sourceText: '',
        });

        // 语言指令 /ja、/cn、/zh-Hant 覆盖目标语言，并取最后一个合法分隔点
        expect(parseInputBoxPartialTranslation('First // old /ja 明天再确认一下', {enabled: true})).toEqual({
            matched: true,
            prefix: 'First // old ',
            delimiterRaw: '/ja ',
            segmentStart: 13,
            segmentEnd: 24,
            sourceText: '明天再确认一下',
            targetLanguageOverride: 'ja',
        });
        expect(parseInputBoxPartialTranslation('/cn Hello there', {enabled: true})).toMatchObject({
            matched: true,
            prefix: '',
            delimiterRaw: '/cn ',
            sourceText: 'Hello there',
            targetLanguageOverride: 'zh-Hans',
        });
        expect(parseInputBoxPartialTranslation('Note /zh-Hant 简体转繁体', {enabled: true})).toMatchObject({
            matched: true,
            targetLanguageOverride: 'zh-Hant',
            sourceText: '简体转繁体',
        });

        // 自定义分隔符 @@ 与 / 共存语言指令
        expect(parseInputBoxPartialTranslation('Prefix @@ 待翻译', {enabled: true, delimiter: '@@'})).toMatchObject({
            matched: true,
            prefix: 'Prefix ',
            delimiterRaw: '@@ ',
            sourceText: '待翻译',
        });
        expect(parseInputBoxPartialTranslation('/ja 你好', {enabled: true, delimiter: '/'})).toMatchObject({
            matched: true,
            targetLanguageOverride: 'ja',
            sourceText: '你好',
        });
        expect(parseInputBoxPartialTranslation('/ 你好', {enabled: true, delimiter: '/'})).toEqual({
            matched: true,
            prefix: '',
            delimiterRaw: '/ ',
            segmentStart: 0,
            segmentEnd: 4,
            sourceText: '你好',
        });
    });
});
