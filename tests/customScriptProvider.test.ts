import {afterEach, describe, expect, it, vi} from 'vitest';

import {
    CUSTOM_SCRIPT_PROVIDER_ID_PREFIX,
    CUSTOM_SCRIPT_PROVIDER_REGISTRY_KEY,
    CUSTOM_SCRIPT_TIMEOUT_MAX_MS,
    CUSTOM_SCRIPT_TIMEOUT_MIN_MS,
    DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
    MAX_CUSTOM_SCRIPT_LENGTH,
    MAX_CUSTOM_SCRIPT_PROVIDERS,
    MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH,
    MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH,
    createNextCustomScriptProviderId,
    getCustomScriptProvider,
    getCustomScriptProviderIdentity,
    getCustomScriptProviderLabel,
    getCustomScriptRegistryKey,
    getCustomScriptServiceOptions,
    isConfiguredCustomScriptProvider,
    isCustomScriptProviderId,
    isValidCustomScriptEndpoint,
    normalizeCustomScriptProviders,
    normalizeCustomScriptTimeoutMs,
    removeCustomScriptProvider,
    updateCustomScriptProvider,
    validateCustomScriptProviderDraft,
    withCustomScriptServiceOptions,
    type CustomScriptProvider,
    type CustomScriptProviderDraft,
} from '@/src/core/config/customScriptProvider';
import {CUSTOM_SCRIPT_TEMPLATES, getCustomScriptTemplate} from '@/src/core/config/customScriptTemplates';
import {withCustomOpenAIServiceOptions} from '@/src/core/config/customOpenAI';

const provider = (overrides: Partial<CustomScriptProvider> = {}): CustomScriptProvider => ({
    id: 'custom-script:one',
    name: '我的脚本',
    endpoint: 'https://api.example.com/translate',
    buildRequestScript: 'return {url: input.endpoint};',
    parseResponseScript: 'return input.json.text;',
    timeoutMs: 15_000,
    ...overrides,
});

const draft = (overrides: Partial<CustomScriptProviderDraft> = {}): CustomScriptProviderDraft => ({
    name: '  我的脚本  ',
    endpoint: ' https://api.example.com/translate ',
    apiKey: '  secret  ',
    buildRequestScript: 'return {url: input.endpoint};',
    parseResponseScript: 'return input.json.text;',
    timeoutMs: 15_000,
    ...overrides,
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('脚本翻译服务 ID 与端点', () => {
    it('只接受 custom-script: 前缀加合法稳定后缀', () => {
        expect(isCustomScriptProviderId('custom-script:abc_DEF-2')).toBe(true);
        expect(isCustomScriptProviderId(42)).toBe(false);
        expect(isCustomScriptProviderId('custom:abc')).toBe(false);
        expect(isCustomScriptProviderId(CUSTOM_SCRIPT_PROVIDER_ID_PREFIX)).toBe(false);
        expect(isCustomScriptProviderId('custom-script:bad value')).toBe(false);
        expect(getCustomScriptRegistryKey('custom-script:abc')).toBe(CUSTOM_SCRIPT_PROVIDER_REGISTRY_KEY);
        expect(getCustomScriptRegistryKey('custom:abc')).toBeUndefined();
    });

    it('端点必须是不含凭据与哈希的公网 HTTPS', () => {
        expect(isValidCustomScriptEndpoint('https://api.example.com/v1/translate?x=1')).toBe(true);
        expect(isValidCustomScriptEndpoint(12)).toBe(false);
        expect(isValidCustomScriptEndpoint('   ')).toBe(false);
        expect(isValidCustomScriptEndpoint(`https://example.com/${'a'.repeat(MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH)}`)).toBe(false);
        expect(isValidCustomScriptEndpoint('not a url')).toBe(false);
        expect(isValidCustomScriptEndpoint('http://api.example.com/')).toBe(false);
        expect(isValidCustomScriptEndpoint('https://user@api.example.com/')).toBe(false);
        expect(isValidCustomScriptEndpoint('https://user:pw@api.example.com/')).toBe(false);
        expect(isValidCustomScriptEndpoint('https://api.example.com/#frag')).toBe(false);
        expect(isValidCustomScriptEndpoint('https://127.0.0.1/translate')).toBe(false);
        expect(isValidCustomScriptEndpoint('https://localhost/translate')).toBe(false);
    });

    it('超时预算被限制在 1–60 秒，非法值回到默认', () => {
        expect(normalizeCustomScriptTimeoutMs(5_000.9)).toBe(5_000);
        expect(normalizeCustomScriptTimeoutMs(' 7000 ')).toBe(7_000);
        expect(normalizeCustomScriptTimeoutMs(1)).toBe(CUSTOM_SCRIPT_TIMEOUT_MIN_MS);
        expect(normalizeCustomScriptTimeoutMs(10 ** 9)).toBe(CUSTOM_SCRIPT_TIMEOUT_MAX_MS);
        expect(normalizeCustomScriptTimeoutMs('')).toBe(DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS);
        expect(normalizeCustomScriptTimeoutMs('abc')).toBe(DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS);
        expect(normalizeCustomScriptTimeoutMs(Number.NaN)).toBe(DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS);
        expect(normalizeCustomScriptTimeoutMs(undefined)).toBe(DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS);
    });
});

describe('脚本翻译服务列表规范化', () => {
    it('非数组、非对象、非法 ID、重复 ID 与缺失/超长脚本都会被忽略', () => {
        expect(normalizeCustomScriptProviders(undefined)).toEqual([]);
        const result = normalizeCustomScriptProviders([
            null,
            'text',
            provider({id: 'custom:wrong'}),
            provider({id: 42 as unknown as string}),
            provider({id: 'custom-script:nobuild', buildRequestScript: '   '}),
            provider({id: 'custom-script:noparse', parseResponseScript: 7 as unknown as string}),
            provider({id: 'custom-script:long', parseResponseScript: 'x'.repeat(MAX_CUSTOM_SCRIPT_LENGTH + 1)}),
            provider({id: ' custom-script:ok ', name: 'First'}),
            provider({id: 'custom-script:ok', name: 'Duplicate'}),
        ]);
        expect(result.map(item => [item.id, item.name])).toEqual([['custom-script:ok', 'First']]);
    });

    it('补齐名称、收敛无效端点并限制超时，不继承原型字段', () => {
        const inherited = Object.create({name: 'inherited'}) as Record<string, unknown>;
        Object.assign(inherited, {id: 'custom-script:proto', buildRequestScript: 'a', parseResponseScript: 'b'});
        const [fallback, local, named] = normalizeCustomScriptProviders([
            inherited,
            provider({id: 'custom-script:local', name: '', endpoint: 'https://127.0.0.1/x', timeoutMs: 1}),
            provider({id: 'custom-script:named', name: ` ${'n'.repeat(MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH + 10)} `, timeoutMs: undefined as unknown as number}),
        ]);
        expect(fallback).toMatchObject({name: '脚本翻译 1', endpoint: '', timeoutMs: DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS});
        expect(local).toMatchObject({name: '脚本翻译 2', endpoint: '', timeoutMs: CUSTOM_SCRIPT_TIMEOUT_MIN_MS});
        expect(named!.name).toHaveLength(MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH);
        expect(named!.endpoint).toBe('https://api.example.com/translate');
    });

    it('最多保留固定数量的服务', () => {
        const many = Array.from({length: MAX_CUSTOM_SCRIPT_PROVIDERS + 5}, (_, index) => provider({id: `custom-script:p${index}`}));
        expect(normalizeCustomScriptProviders(many)).toHaveLength(MAX_CUSTOM_SCRIPT_PROVIDERS);
    });
});

describe('设置表单草稿校验', () => {
    it('有效草稿返回 trim 后的规范值与空错误', () => {
        const result = validateCustomScriptProviderDraft(draft({timeoutMs: '20000'}));
        expect(result.valid).toBe(true);
        expect(result.errors).toEqual({});
        expect(result.value).toMatchObject({
            name: '我的脚本', endpoint: 'https://api.example.com/translate', apiKey: 'secret', timeoutMs: 20_000,
        });
    });

    it('逐项给出 i18n 错误键', () => {
        const result = validateCustomScriptProviderDraft(draft({
            name: ' ', endpoint: 'http://x.example.com', buildRequestScript: ' ', parseResponseScript: '', timeoutMs: 100,
        }));
        expect(result.valid).toBe(false);
        expect(result.errors).toEqual({
            name: 'settings.services.script.error.nameRequired',
            endpoint: 'settings.services.script.error.endpointInvalid',
            buildRequestScript: 'settings.services.script.error.scriptRequired',
            parseResponseScript: 'settings.services.script.error.scriptRequired',
            timeoutMs: 'settings.services.script.error.timeoutInvalid',
        });

        const tooLong = validateCustomScriptProviderDraft(draft({
            name: 'n'.repeat(MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH + 1),
            buildRequestScript: 'x'.repeat(MAX_CUSTOM_SCRIPT_LENGTH + 1),
            parseResponseScript: 'x'.repeat(MAX_CUSTOM_SCRIPT_LENGTH + 1),
            timeoutMs: CUSTOM_SCRIPT_TIMEOUT_MAX_MS + 1,
        }));
        expect(tooLong.errors).toEqual({
            name: 'settings.services.script.error.nameTooLong',
            buildRequestScript: 'settings.services.script.error.scriptTooLong',
            parseResponseScript: 'settings.services.script.error.scriptTooLong',
            timeoutMs: 'settings.services.script.error.timeoutInvalid',
        });
    });

    it('超时必须是整数，空字符串与非数字被拒绝', () => {
        expect(validateCustomScriptProviderDraft(draft({timeoutMs: 1500.5})).errors.timeoutMs).toBeDefined();
        expect(validateCustomScriptProviderDraft(draft({timeoutMs: ''})).errors.timeoutMs).toBeDefined();
        expect(validateCustomScriptProviderDraft(draft({timeoutMs: ' abc '})).errors.timeoutMs).toBeDefined();
        expect(validateCustomScriptProviderDraft(draft({timeoutMs: ' 3000 '})).errors.timeoutMs).toBeUndefined();
    });
});

describe('脚本翻译服务查找、选项与不可变更新', () => {
    it('查找、标签与目录选项', () => {
        const providers = [provider(), provider({id: 'custom-script:two', name: 'Two', endpoint: ''})];
        expect(getCustomScriptProvider(undefined, 'custom-script:one')).toBeUndefined();
        expect(getCustomScriptProvider(providers, 'custom-script:one')).toBe(providers[0]);
        expect(isConfiguredCustomScriptProvider(providers, 'custom-script:two')).toBe(true);
        expect(isConfiguredCustomScriptProvider(providers, 'custom-script:none')).toBe(false);
        expect(getCustomScriptProviderLabel(providers, 'custom-script:two')).toBe('Two');
        expect(getCustomScriptProviderLabel(providers, 'custom-script:none')).toBe('custom-script:none');
        expect(getCustomScriptServiceOptions(undefined)).toEqual([]);
        expect(getCustomScriptServiceOptions(providers)).toEqual([
            {value: 'custom-script:one', label: '我的脚本', description: 'https://api.example.com/translate'},
            {value: 'custom-script:two', label: 'Two', description: '脚本翻译服务'},
        ]);
    });

    it('追加到目录并剔除陈旧的脚本项；openai 选项函数透传第三参数', () => {
        const base = [{value: 'google', label: 'Google'}, {value: 'custom-script:stale', label: 'Stale'}];
        expect(withCustomScriptServiceOptions(base, [provider()]).map(item => item.value)).toEqual(['google', 'custom-script:one']);
        expect(withCustomOpenAIServiceOptions([{value: 'google', label: 'Google'}], [], [provider()]).map(item => item.value))
            .toEqual(['google', 'custom-script:one']);
        expect(withCustomOpenAIServiceOptions([{value: 'google', label: 'Google'}], []).map(item => item.value)).toEqual(['google']);
    });

    it('移除与更新返回新数组，更新结果重新规范化', () => {
        const providers = [provider(), provider({id: 'custom-script:two', name: 'Two'})];
        const removed = removeCustomScriptProvider(providers, 'custom-script:one');
        expect(removed.map(item => item.id)).toEqual(['custom-script:two']);
        expect(removed[0]).not.toBe(providers[1]);
        expect(removeCustomScriptProvider(undefined, 'x')).toEqual([]);

        const updated = updateCustomScriptProvider(providers, 'custom-script:two', {name: 'Renamed', timeoutMs: 99});
        expect(updated[1]).toMatchObject({name: 'Renamed', timeoutMs: CUSTOM_SCRIPT_TIMEOUT_MIN_MS});
        expect(updated[0]).toEqual(providers[0]);
        expect(updateCustomScriptProvider(undefined, 'x', {name: 'n'})).toEqual([]);
        expect(updateCustomScriptProvider(providers, 'custom-script:none', {name: 'n'})).toEqual(providers);
    });

    it('缓存身份随端点、脚本与超时变化且不包含脚本原文', () => {
        const providers = [provider()];
        const identity = getCustomScriptProviderIdentity(providers, 'custom-script:one');
        expect(identity).toMatch(/^script:https:\/\/api\.example\.com\/translate#[0-9a-f]{16}$/u);
        expect(identity).not.toContain('return');
        expect(getCustomScriptProviderIdentity([provider({buildRequestScript: 'return 1;'})], 'custom-script:one')).not.toBe(identity);
        expect(getCustomScriptProviderIdentity([provider({parseResponseScript: 'return 1;'})], 'custom-script:one')).not.toBe(identity);
        expect(getCustomScriptProviderIdentity([provider({timeoutMs: 20_000})], 'custom-script:one')).not.toBe(identity);
        expect(getCustomScriptProviderIdentity(providers, 'custom-script:none')).toBe('');
        expect(getCustomScriptProviderIdentity(undefined, 'custom-script:one')).toBe('');
    });
});

describe('脚本翻译服务 ID 生成', () => {
    it('默认使用 randomUUID，并避开已占用 ID', () => {
        const id = createNextCustomScriptProviderId([]);
        expect(isCustomScriptProviderId(id)).toBe(true);
        const suffixes = ['taken', 'fresh'];
        expect(createNextCustomScriptProviderId([provider({id: 'custom-script:taken'})], () => suffixes.shift()!))
            .toBe('custom-script:fresh');
        expect(createNextCustomScriptProviderId(undefined, () => ' padded ')).toBe('custom-script:padded');
    });

    it('缺少 randomUUID 时仍生成合法身份，候选持续无效时明确失败', () => {
        vi.stubGlobal('crypto', {});
        const first = createNextCustomScriptProviderId([]);
        const second = createNextCustomScriptProviderId([]);
        expect(isCustomScriptProviderId(first)).toBe(true);
        expect(first).not.toBe(second);
        expect(() => createNextCustomScriptProviderId([], () => 'bad value')).toThrow('无法生成唯一的脚本服务 ID');
        expect(() => createNextCustomScriptProviderId([], () => 5 as unknown as string)).toThrow('无法生成唯一的脚本服务 ID');
    });
});

describe('内置起步模板', () => {
    it('每个模板都能通过草稿校验并可按 ID 查找', () => {
        expect(CUSTOM_SCRIPT_TEMPLATES.map(item => item.id)).toEqual(['generic-json', 'deepl', 'libretranslate']);
        for (const template of CUSTOM_SCRIPT_TEMPLATES) {
            const result = validateCustomScriptProviderDraft({
                name: template.label,
                endpoint: template.endpoint,
                apiKey: '',
                buildRequestScript: template.buildRequestScript,
                parseResponseScript: template.parseResponseScript,
                timeoutMs: DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
            });
            expect(result.errors).toEqual({});
            expect(getCustomScriptTemplate(template.id)).toBe(template);
        }
        expect(getCustomScriptTemplate('missing')).toBeUndefined();
    });
});
