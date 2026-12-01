/**
 * @file tests/smartRoutingConfig.test.ts
 * 文件职责：验证智能分级路由的纯配置默认值、归一化校验、防组合循环过滤、配置指纹、Config 集成、差异预览与冻结快照。
 * 主要内容：覆盖 normalizeSmartRoutingPreferences、getSmartRoutingConfigFingerprint、normalizeConfig、buildConfigDiff 与 createTranslationProviderConfigSnapshot 的全部合法与异常分支。
 * 模块边界：纯配置与快照单元测试，不发起网络请求也不挂载 Vue 组件。
 */

import {describe, expect, it} from 'vitest';
import {buildConfigDiff} from '@/src/core/config/diff';
import {
    buildDriveSyncDiff,
    driveSyncPayload,
    parseDriveSyncPayload,
    projectDriveSyncConfig,
    toDriveSyncConfig,
} from '@/src/core/config/driveSync';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    DEFAULT_SMART_ROUTING_PREFERENCES,
    MAX_SMART_ROUTING_COMPLEX_MIN_CHARS,
    MIN_SMART_ROUTING_SIMPLE_MAX_CHARS,
    getSmartRoutingConfigFingerprint,
    normalizeSmartRoutingPreferences,
} from '@/src/core/config/smartRouting';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';

describe('smart routing config normalization, diff, and snapshot', () => {
    it('provides opt-in disabled defaults and normalizes invalid/composite/out-of-bounds inputs safely', () => {
        expect(DEFAULT_SMART_ROUTING_PREFERENCES.enabled).toBe(false);
        expect(DEFAULT_SMART_ROUTING_PREFERENCES.mode).toBe('hybrid');
        expect(DEFAULT_SMART_ROUTING_PREFERENCES.thinkingByTier).toEqual({
            simple: 'off',
            standard: 'low',
            complex: 'high',
        });

        expect(normalizeSmartRoutingPreferences(null)).toEqual(DEFAULT_SMART_ROUTING_PREFERENCES);
        expect(normalizeSmartRoutingPreferences(['invalid'])).toEqual(DEFAULT_SMART_ROUTING_PREFERENCES);

        const normalized = normalizeSmartRoutingPreferences({
            enabled: true,
            mode: 'thinking-only',
            fastService: 'composite:cycle',
            deepService: '  openai  ',
            thinkingByTier: {
                simple: false,
                standard: true,
                complex: 'max',
            },
            fallbackToPrimary: false,
            simpleMaxChars: 5,
            complexMinChars: 10,
        }, {
            isSupportedService: (id) => id === 'openai',
        });

        expect(normalized).toEqual({
            enabled: true,
            mode: 'thinking-only',
            fastService: '',
            deepService: 'openai',
            thinkingByTier: {
                simple: 'off',
                standard: 'on',
                complex: 'max',
            },
            fallbackToPrimary: false,
            simpleMaxChars: MIN_SMART_ROUTING_SIMPLE_MAX_CHARS,
            complexMinChars: 80,
        });

        const unsupported = normalizeSmartRoutingPreferences({
            mode: 'tiered-service',
            fastService: 'unknown-service',
            deepService: 42,
            thinkingByTier: {simple: 'bogus', standard: 99, complex: null},
            simpleMaxChars: 500,
            complexMinChars: 505,
        }, {
            isSupportedService: () => false,
        });
        expect(unsupported.mode).toBe('tiered-service');
        expect(unsupported.fastService).toBe('');
        expect(unsupported.deepService).toBe('');
        expect(unsupported.thinkingByTier).toEqual(DEFAULT_SMART_ROUTING_PREFERENCES.thinkingByTier);
        expect(unsupported.complexMinChars).toBe(520);

        const maxClamped = normalizeSmartRoutingPreferences({
            simpleMaxChars: Number.NaN,
            complexMinChars: 999999,
        });
        expect(maxClamped.complexMinChars).toBe(MAX_SMART_ROUTING_COMPLEX_MIN_CHARS);

        const fpDefault = getSmartRoutingConfigFingerprint(DEFAULT_SMART_ROUTING_PREFERENCES);
        expect(fpDefault.startsWith('0|')).toBe(true);
        const fp1 = getSmartRoutingConfigFingerprint(normalized);
        const fp2 = getSmartRoutingConfigFingerprint({...normalized, fallbackToPrimary: true});
        expect(fp1).not.toBe(fp2);
        expect(fp1).toContain('1|thinking-only||openai|off/on/max|fb0');
    });

    it('integrates with Config, normalizeConfig, buildConfigDiff, and frozen provider snapshots', () => {
        const defaults = new Config();
        expect(defaults.smartRouting).toEqual(DEFAULT_SMART_ROUTING_PREFERENCES);

        const restored = normalizeConfig({
            smartRouting: {
                enabled: true,
                mode: 'hybrid',
                fastService: 'microsoft',
                deepService: 'composite:not-allowed',
                simpleMaxChars: 100,
                complexMinChars: 300,
            },
        });
        expect(restored.smartRouting.enabled).toBe(true);
        expect(restored.smartRouting.fastService).toBe('microsoft');
        expect(restored.smartRouting.deepService).toBe('');

        const diff = buildConfigDiff(defaults, {
            ...defaults,
            smartRouting: {
                ...defaults.smartRouting,
                enabled: true,
                mode: 'thinking-only',
                fastService: 'microsoft',
                deepService: '',
                fallbackToPrimary: false,
                simpleMaxChars: 140,
                complexMinChars: 420,
                thinkingByTier: {simple: 'off', standard: 'medium', complex: 'max'},
                unknownExtra: 'x',
            },
        });
        const servicesGroup = diff.groups.find(group => group.id === 'translationServices');
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.enabled')).toBe(true);
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.mode')).toBe(true);
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.fastService')).toBe(true);
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.simpleMaxChars' && change.after.includes('140'))).toBe(true);
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.thinkingByTier')).toBe(true);
        expect(servicesGroup?.changes.some(change => change.key === 'smartRouting.unknownExtra')).toBe(true);

        const clearedFast = buildConfigDiff(restored, defaults);
        expect(clearedFast.groups.some(g => g.changes.some(c => c.key === 'smartRouting.fastService' && c.after === '跟随当前服务'))).toBe(true);

        const snapshot = createTranslationProviderConfigSnapshot(restored);
        expect(Object.isFrozen(snapshot.smartRouting)).toBe(true);
        expect(Object.isFrozen(snapshot.smartRouting?.thinkingByTier)).toBe(true);
        expect(snapshot.smartRouting?.fastService).toBe('microsoft');

        // DriveSync treats smartRouting as a connection field and validates custom provider references
        const localDrive = toDriveSyncConfig(defaults);
        const remoteDrive = toDriveSyncConfig(restored);
        expect(Object.hasOwn(projectDriveSyncConfig(remoteDrive), 'smartRouting')).toBe(false);
        const driveDiff = buildDriveSyncDiff(localDrive, localDrive, remoteDrive);
        const connectionChange = driveDiff.changes.find(change => change.details?.includes('settings.cloud.changed.services'));
        expect(connectionChange).toBeDefined();

        const danglingFastPayload = driveSyncPayload({
            ...remoteDrive,
            smartRouting: {...restored.smartRouting, fastService: 'custom:missing-fast'},
        }, true);
        expect(() => parseDriveSyncPayload(danglingFastPayload)).toThrow('不存在的自定义服务');

        const danglingDeepPayload = driveSyncPayload({
            ...remoteDrive,
            smartRouting: {...restored.smartRouting, deepService: 'custom:missing-deep'},
        }, true);
        expect(() => parseDriveSyncPayload(danglingDeepPayload)).toThrow('不存在的自定义服务');

        const validCompletePayload = driveSyncPayload(remoteDrive, true);
        expect(parseDriveSyncPayload(validCompletePayload).smartRouting).toBeDefined();

        // Legacy v1 complete payload without smartRouting field parses cleanly
        const {smartRouting: _omittedSmartRouting, ...legacyCompleteDrive} = remoteDrive;
        expect(parseDriveSyncPayload(driveSyncPayload(legacyCompleteDrive, true))).toBeDefined();
    });
});
