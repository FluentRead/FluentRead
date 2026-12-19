/**
 * @file tests/customScriptServiceEditor.test.ts
 * 文件职责：验证脚本翻译服务表单 view-model、目录/网站解析与八语 i18n 资源契约。
 * 主要内容：覆盖草稿创建、模板套用、超时秒数格式化与解析、敏感凭据剥离、已保存服务判定、安全 origin 跳转与八语言消息键一致性及占位符校验。
 * 模块边界：仅运行纯内存单元测试，不启动浏览器、不执行 QuickJS 沙箱或发起网络请求。
 */
import {describe, expect, it} from 'vitest';
import {Config} from '@/src/core/config/model';
import {
    DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
    MAX_CUSTOM_SCRIPT_LENGTH,
    MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH,
    validateCustomScriptProviderDraft,
    type CustomScriptProvider,
} from '@/src/core/config/customScriptProvider';
import {CUSTOM_SCRIPT_TEMPLATES} from '@/src/core/config/customScriptTemplates';
import {
    customScriptProviderChineseMessages,
    customScriptProviderMessages,
} from '@/src/core/i18n/messages/customScriptProvider';
import {
    applyCustomScriptTemplate,
    createCustomScriptProviderDraft,
    formatCustomScriptTimeoutSeconds,
    parseCustomScriptTimeoutSeconds,
    toCustomScriptProviderPatch,
} from '@/src/ui/view-model/customScriptServiceEditor';
import {getServiceWebsite} from '@/src/ui/view-model/serviceCatalog';
import {hasSavedServiceConfiguration} from '@/src/ui/view-model/serviceLibrary';

const sampleProvider: CustomScriptProvider = {
    id: 'custom-script:demo',
    name: 'Demo Script',
    endpoint: 'https://api.example.com/translate',
    buildRequestScript: 'return {url: input.endpoint};',
    parseResponseScript: 'return input.texts;',
    timeoutMs: 20_000,
};

describe('customScriptServiceEditor view-model', () => {
    it('创建默认与已有服务的表单草稿，并剥离 apiKey 生成公开补丁', () => {
        expect(createCustomScriptProviderDraft()).toEqual({
            name: '',
            endpoint: '',
            apiKey: '',
            buildRequestScript: '',
            parseResponseScript: '',
            timeoutMs: DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
        });

        const draft = createCustomScriptProviderDraft(sampleProvider, 'sk-secret');
        expect(draft).toEqual({
            name: 'Demo Script',
            endpoint: 'https://api.example.com/translate',
            apiKey: 'sk-secret',
            buildRequestScript: 'return {url: input.endpoint};',
            parseResponseScript: 'return input.texts;',
            timeoutMs: 20_000,
        });

        const patch = toCustomScriptProviderPatch({...draft, timeoutMs: 20_000});
        expect(patch).toEqual({
            name: 'Demo Script',
            endpoint: 'https://api.example.com/translate',
            buildRequestScript: 'return {url: input.endpoint};',
            parseResponseScript: 'return input.texts;',
            timeoutMs: 20_000,
        });
        expect('apiKey' in patch).toBe(false);
    });

    it('按模板 ID 返回端点与双脚本补丁，未知模板返回 undefined', () => {
        for (const template of CUSTOM_SCRIPT_TEMPLATES) {
            expect(applyCustomScriptTemplate(template.id)).toEqual({
                endpoint: template.endpoint,
                buildRequestScript: template.buildRequestScript,
                parseResponseScript: template.parseResponseScript,
            });
        }
        expect(applyCustomScriptTemplate('unknown-template')).toBeUndefined();
    });

    it('正确换算超时秒数与毫秒数', () => {
        expect(formatCustomScriptTimeoutSeconds(15_000)).toBe('15');
        expect(formatCustomScriptTimeoutSeconds(Number.NaN)).toBe('');
        expect(formatCustomScriptTimeoutSeconds('15000')).toBe('');

        expect(parseCustomScriptTimeoutSeconds('12')).toBe(12_000);
        expect(parseCustomScriptTimeoutSeconds('  ')).toBeNaN();
    });
});

describe('脚本服务目录配置识别与安全链接', () => {
    it('识别已保存脚本服务且对不存在 ID 返回 false', () => {
        const config = new Config();
        expect(hasSavedServiceConfiguration('custom-script:demo', config)).toBe(false);
        config.customScriptProviders = [sampleProvider];
        expect(hasSavedServiceConfiguration('custom-script:demo', config)).toBe(true);
        expect(hasSavedServiceConfiguration('custom-script:other', config)).toBe(false);
    });

    it('脚本服务网站只暴露 HTTPS origin，无效地址回退文档', () => {
        expect(getServiceWebsite('custom-script:demo', {endpoint: 'https://api.example.com/v1/translate?k=1'})).toEqual({
            url: 'https://api.example.com/',
            kind: 'website',
        });
        expect(getServiceWebsite('custom-script:demo', {endpoint: 'not-a-url'})?.kind).toBe('documentation');
    });
});

describe('customScriptProvider 八语言 i18n 契约', () => {
    it('八语言键集合一致、占位符匹配，并覆盖全部草稿校验错误键', () => {
        const locales = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const;
        const expectedKeys = Object.keys(customScriptProviderChineseMessages).sort();

        for (const locale of locales) {
            const catalog = customScriptProviderMessages[locale];
            expect(Object.keys(catalog).sort()).toEqual(expectedKeys);
            expect(catalog['settings.services.script.deleteConfirm']).toContain('{name}');
            for (const key of expectedKeys) {
                expect(catalog[key as keyof typeof catalog].trim().length).toBeGreaterThan(0);
            }
        }

        const emptyValidation = validateCustomScriptProviderDraft({
            name: '',
            endpoint: 'http://localhost',
            apiKey: '',
            buildRequestScript: '',
            parseResponseScript: '',
            timeoutMs: 0,
        });
        const tooLongValidation = validateCustomScriptProviderDraft({
            name: 'a'.repeat(MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH + 1),
            endpoint: 'https://api.example.com/translate',
            apiKey: '',
            buildRequestScript: 'x'.repeat(MAX_CUSTOM_SCRIPT_LENGTH + 1),
            parseResponseScript: 'y'.repeat(MAX_CUSTOM_SCRIPT_LENGTH + 1),
            timeoutMs: 15_000,
        });
        const errorKeys = new Set([
            ...Object.values(emptyValidation.errors),
            ...Object.values(tooLongValidation.errors),
        ]);
        for (const key of errorKeys) {
            expect(expectedKeys).toContain(key);
        }
    });
});
