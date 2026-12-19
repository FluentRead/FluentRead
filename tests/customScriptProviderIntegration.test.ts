import {describe, expect, it} from 'vitest';

import {servicesType} from '@/src/core/config/catalog';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {isApiKeyRequired, getMissingCredentialMessage} from '@/src/core/config/validation';
import {dropCredentialsForChangedDestinations} from '@/src/core/config/credentialBinding';
import {extractConfigCredentials} from '@/src/core/config/credentials';
import {isConfigImportValid} from '@/src/core/config/transfer';
import {formatCustomScriptProviders} from '@/src/core/config/diffFormatters';
import {buildConfigDiff} from '@/src/core/config/diff';
import {parseDriveSyncPayload} from '@/src/core/config/driveSync';
import {normalizeInputBoxTranslationService} from '@/src/core/config/inputTranslation';
import type {CustomScriptProvider} from '@/src/core/config/customScriptProvider';

const scriptProvider = (overrides: Partial<CustomScriptProvider> = {}): CustomScriptProvider => ({
    id: 'custom-script:demo',
    name: '自定义脚本',
    endpoint: 'https://api.example.com/translate',
    buildRequestScript: 'return {url: input.endpoint};',
    parseResponseScript: 'return input.json.text;',
    timeoutMs: 15_000,
    ...overrides,
});

describe('脚本翻译服务配置与领域集成', () => {
    it('servicesType 与凭据预检将脚本服务归类为非 AI 可选密钥服务', () => {
        expect(servicesType.isCustomScript('custom-script:demo')).toBe(true);
        expect(servicesType.isCustomScript('custom:1')).toBe(false);
        expect(servicesType.isMachine('custom-script:demo')).toBe(true);
        expect(servicesType.isUseToken('custom-script:demo')).toBe(true);
        expect(servicesType.isAI('custom-script:demo')).toBe(false);

        const cfg = new Config();
        expect(isApiKeyRequired('custom-script:demo', cfg)).toBe(false);
        expect(getMissingCredentialMessage('custom-script:demo', cfg)).toBeNull();
    });

    it('normalizeConfig 保留已配置脚本服务与凭据，清理已删除脚本服务的孤儿条目与无效引用', () => {
        const active = scriptProvider();
        const normalized = normalizeConfig({
            service: active.id,
            inputBoxTranslationService: active.id,
            customScriptProviders: [active],
            token: {[active.id]: 'keep-key', 'custom-script:orphan': 'drop-key'},
            apiKeys: {[active.id]: ['keep-key'], 'custom-script:orphan': ['drop-key']},
            serviceRequestLimits: {
                [active.id]: {enabled: true, limits: {maxConcurrentTranslations: 2, translationRequestsPerSecond: 2, translationRequestsPerMinute: 0}},
                'custom-script:orphan': {enabled: true, limits: {maxConcurrentTranslations: 1, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0}},
            },
        });
        expect(normalized.service).toBe(active.id);
        expect(normalized.inputBoxTranslationService).toBe(active.id);
        expect(normalized.token[active.id]).toBe('keep-key');
        expect(normalized.token['custom-script:orphan']).toBeUndefined();
        expect(normalized.apiKeys['custom-script:orphan']).toBeUndefined();
        expect(normalized.serviceRequestLimits['custom-script:orphan']).toBeUndefined();

        const fallback = normalizeConfig({
            service: 'custom-script:missing',
            inputBoxTranslationService: 'custom-script:missing',
            customScriptProviders: [],
        });
        expect(fallback.service).not.toBe('custom-script:missing');
        expect(fallback.inputBoxTranslationService).toBe('');
        expect(normalizeInputBoxTranslationService('custom-script:demo', [], [], [active])).toBe(active.id);
        expect(normalizeInputBoxTranslationService('custom-script:missing', [], [], [active])).toBe('');
    });

    it('端点变化时解绑脚本服务凭据，端点未变时保留', () => {
        const before = normalizeConfig({
            customScriptProviders: [scriptProvider()],
            token: {'custom-script:demo': 'secret-token'},
        });
        const sameEndpoint = normalizeConfig({
            customScriptProviders: [scriptProvider({name: '改名不改地址'})],
        });
        const kept = dropCredentialsForChangedDestinations(extractConfigCredentials(before), before, sameEndpoint);
        expect(kept.token['custom-script:demo']).toBe('secret-token');

        const changedEndpoint = normalizeConfig({
            customScriptProviders: [scriptProvider({endpoint: 'https://other.example.com/translate'})],
        });
        const dropped = dropCredentialsForChangedDestinations(extractConfigCredentials(before), before, changedEndpoint);
        expect(dropped.token['custom-script:demo']).toBeUndefined();

        const removed = normalizeConfig({customScriptProviders: []});
        const droppedOnRemove = dropCredentialsForChangedDestinations(extractConfigCredentials(before), before, removed);
        expect(droppedOnRemove.token['custom-script:demo']).toBeUndefined();
    });

    it('导入校验验证 custom-script:* 是否已在 customScriptProviders 中配置', () => {
        const base = {on: true, display: 1, from: 'auto', to: 'zh-Hans', service: 'custom-script:demo'};
        expect(isConfigImportValid({...base, customScriptProviders: [scriptProvider()]})).toBe(true);
        expect(isConfigImportValid({...base, customScriptProviders: []})).toBe(false);
        expect(isConfigImportValid(base)).toBe(false);
    });

    it('配置差异格式化脚本服务摘要且不泄露源码', () => {
        expect(formatCustomScriptProviders(undefined)).toBe('无');
        expect(formatCustomScriptProviders([])).toBe('无');
        expect(formatCustomScriptProviders(['raw', {name: '', endpoint: 'https://api.example.com/t'}]))
            .toContain('未命名服务（端点：https://api.example.com/t；脚本 0 字符）');
        const summary = formatCustomScriptProviders([scriptProvider()]);
        expect(summary).toContain('自定义脚本（端点：https://api.example.com/translate；脚本 52 字符）');
        expect(summary).not.toContain('return');

        const before = new Config();
        const after = normalizeConfig({customScriptProviders: [scriptProvider()]});
        const diff = buildConfigDiff(before, after);
        expect(diff.groups.flatMap(group => group.changes).some(change => change.key === 'customScriptProviders')).toBe(true);
    });

    it('完整云同步快照拒绝引用不存在的脚本服务，接受已配置的脚本服务', () => {
        const completeConfig = {...new Config(), favoriteServices: ['custom-script:demo']};
        const invalidPayload = {
            format: 'fluentread-complete-config',
            version: 1,
            config: completeConfig,
        };
        expect(() => parseDriveSyncPayload(invalidPayload)).toThrow('不存在的脚本翻译服务');

        const validPayload = {
            format: 'fluentread-complete-config',
            version: 1,
            config: {...completeConfig, customScriptProviders: [scriptProvider()]},
        };
        expect(parseDriveSyncPayload(validPayload).customScriptProviders).toHaveLength(1);
    });
});
