import {describe, expect, it, vi} from 'vitest';
import {listSitePreferences, previewSitePreferences, updateSitePreference} from '@/src/features/settings/model/sitePreferences';
import {createSiteRuleText, siteRuleTextRows} from '@/src/core/i18n/messages/siteRules';
import {normalizeConfig} from '@/src/core/config/model';
import {prepareConfigForExport, prepareConfigForImport} from '@/src/core/config/transfer';

import {
    createSiteRuleMatcher,
    findBestSiteRuleMatch,
    getSiteBaseDomain,
    getSiteScopeOptions,
    isAlwaysTranslateSite,
    isExtensionDisabledOnSite,
    isFloatingBallDisabledOnSite,
    isSiteNeverAutoTranslated,
    isWildcardSitePattern,
    matchSiteRuleSpecificity,
    migrateLegacySiteDomains,
    normalizeAlwaysTranslateDomains,
    normalizeDisabledExtensionDomains,
    normalizeFloatingBallDisabledDomains,
    normalizeNeverAutoTranslateDomains,
    normalizeSiteHostname,
    normalizeSiteRulePattern,
    normalizeSiteRulePatterns,
    resolveSiteAutoTranslateState,
    resolveSiteRuleBooleanPair,
    resolveSiteTranslationDisplay,
    shouldAutoTranslatePage,
    shouldAutoTranslateSite,
} from '@/src/features/site-rules/domain';

const parserCalls = vi.hoisted(() => ({domain: 0, parse: 0}));
vi.mock('tldts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('tldts')>();
    return {
        ...actual,
        getDomain: (...args: Parameters<typeof actual.getDomain>) => { parserCalls.domain += 1; return actual.getDomain(...args); },
        parse: (...args: Parameters<typeof actual.parse>) => { parserCalls.parse += 1; return actual.parse(...args); },
    };
});

describe('页面私有网站规则索引', () => {
    const configuration = () => ({
        on: true,
        autoTranslate: false,
        alwaysTranslateDomains: ['*.example.com', '*.team.github.io', 'localhost:5173', 'exact.linux.do'],
        neverAutoTranslateDomains: ['cdk.example.com', 'docs.team.github.io'],
        disabledExtensionDomains: ['*.blocked.com', '192.168.1.10'],
    });

    it('与原规则保持一致，包括精确主机、通配子域、排除优先、私有后缀、非法输入和全局非网页语义', () => {
        for (const on of [true, false]) for (const autoTranslate of [true, false]) {
            const config = {...configuration(), on, autoTranslate};
            const matcher = createSiteRuleMatcher(config);
            for (const input of [
                'https://example.com/',
                'https://news.example.com/a',
                'https://cdk.example.com/a',
                'https://exact.linux.do/',
                'https://sub.exact.linux.do/',
                'https://blocked.com/a',
                'https://sub.blocked.com/a',
                'https://team.github.io/a',
                'https://docs.team.github.io/a',
                'https://notexample.com/',
                'http://localhost:5173/',
                'http://192.168.1.10/',
                'file:///tmp/a',
                'https://co.uk/',
                'invalid host',
                new URL('https://mail.example.com/'),
                42 as never,
            ]) {
                expect(matcher.isExtensionDisabled(input)).toBe(isExtensionDisabledOnSite(input, config.disabledExtensionDomains));
                expect(matcher.isSiteNeverAutoTranslated(input)).toBe(isSiteNeverAutoTranslated(input, config.neverAutoTranslateDomains));
                expect(matcher.shouldAutoTranslate(input)).toBe(shouldAutoTranslatePage(input, config));
                expect(matcher.resolveAutoTranslate(input)).toEqual(resolveSiteAutoTranslateState(input, config));
            }
        }
    });

    it('原地改写、追加、删除和同值新数组都按实际内容更新，不复用过期偏好', () => {
        const config = configuration();
        const matcher = createSiteRuleMatcher(config);
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(true);
        expect(matcher.shouldAutoTranslate('https://cdk.example.com/')).toBe(false);
        config.alwaysTranslateDomains[0] = 'other.com';
        config.disabledExtensionDomains[0] = 'other.com';
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(false);
        expect(matcher.shouldAutoTranslate('https://other.com/')).toBe(false);
        config.disabledExtensionDomains.splice(0, 1);
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://other.com/')).toBe(true);
        config.neverAutoTranslateDomains.push('other.com');
        matcher.update(config);
        expect(matcher.isSiteNeverAutoTranslated('https://other.com/')).toBe(true);
        expect(matcher.shouldAutoTranslate('https://other.com/')).toBe(false);
        config.neverAutoTranslateDomains.pop();
        config.disabledExtensionDomains.push('other.com');
        matcher.update(config);
        expect(matcher.isExtensionDisabled('https://other.com/')).toBe(true);
        matcher.update({...config, disabledExtensionDomains: [...config.disabledExtensionDomains]});
        expect(matcher.isExtensionDisabled('https://other.com/')).toBe(true);
        delete config.disabledExtensionDomains[1];
        matcher.update(config);
        expect(matcher.isExtensionDisabled('https://other.com/')).toBe(false);
        expect(matcher.shouldAutoTranslate('https://other.com/')).toBe(true);
        delete config.alwaysTranslateDomains[0];
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://other.com/')).toBe(false);
        expect(matcher.shouldAutoTranslate('https://blog.team.github.io/')).toBe(true);
        expect(matcher.shouldAutoTranslate('https://docs.team.github.io/')).toBe(false);
        config.alwaysTranslateDomains[0] = 'restored.com';
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://restored.com/')).toBe(true);
    });

    it('配置快照不会被外部数组修改暗中改变，URL 对象变更则按最新 href 重新判定', () => {
        const config = configuration();
        const matcher = createSiteRuleMatcher(config);
        config.disabledExtensionDomains.push('*.example.com');
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(true);
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(false);
        const url = new URL('https://blocked.com/a');
        expect(matcher.isExtensionDisabled(url)).toBe(true);
        url.hostname = 'unlisted.com';
        expect(matcher.isExtensionDisabled(url)).toBe(false);
    });

    it('空或非法名单不建立可命中条目，开关更新不会遗留旧的全局状态', () => {
        const matcher = createSiteRuleMatcher({on: true, autoTranslate: false, alwaysTranslateDomains: []});
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(false);
        expect(matcher.isExtensionDisabled('https://example.com/')).toBe(false);
        matcher.update({on: true, autoTranslate: true, alwaysTranslateDomains: undefined as never, disabledExtensionDomains: null as never});
        expect(matcher.shouldAutoTranslate('file:///tmp/a')).toBe(true);
        matcher.update({on: false, autoTranslate: true, alwaysTranslateDomains: ['com'], disabledExtensionDomains: ['*example.com']});
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(false);
        matcher.update({on: true, autoTranslate: false, alwaysTranslateDomains: ['com', '*.co.uk'], disabledExtensionDomains: []});
        expect(matcher.shouldAutoTranslate('https://example.com/')).toBe(false);
    });

    it('千条名单上的重复判定不重新解析名单，同值通知复用索引，新路由只解析当前域名', () => {
        const config = {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: Array.from({length: 500}, (_, index) => `always-${index}.com`),
            neverAutoTranslateDomains: Array.from({length: 100}, (_, index) => `never-${index}.com`),
            disabledExtensionDomains: Array.from({length: 500}, (_, index) => `blocked-${index}.com`),
        };
        const matcher = createSiteRuleMatcher(config);
        parserCalls.domain = 0;
        parserCalls.parse = 0;
        for (let index = 0; index < 100; index += 1) {
            matcher.update({
                ...config,
                alwaysTranslateDomains: [...config.alwaysTranslateDomains],
                neverAutoTranslateDomains: [...config.neverAutoTranslateDomains],
                disabledExtensionDomains: [...config.disabledExtensionDomains],
            });
            expect(matcher.isExtensionDisabled('https://always-499.com/a')).toBe(false);
            expect(matcher.shouldAutoTranslate('https://always-499.com/a')).toBe(true);
        }
        expect(parserCalls.domain).toBe(1);
        expect(parserCalls.parse).toBe(0);
        parserCalls.domain = 0;
        for (let index = 0; index < 100; index += 1) {
            const href = `https://always-499.com/article/${index}`;
            expect(matcher.isExtensionDisabled(href)).toBe(false);
            expect(matcher.shouldAutoTranslate(href)).toBe(true);
        }
        // 同主机的连续路由变更复用有界域名解析缓存，无需重复调用 tldts。
        expect(parserCalls.domain).toBe(0);
        // 超过有界缓存上限后仍能安全清理并保持精确域名判定。
        for (let index = 0; index < 270; index += 1) {
            expect(getSiteBaseDomain(`https://cache-probe-${index}.example.org/page`)).toBe('example.org');
        }
        config.alwaysTranslateDomains[499] = 'replacement.com';
        matcher.update(config);
        expect(matcher.shouldAutoTranslate('https://always-499.com/article/99')).toBe(false);
        expect(matcher.shouldAutoTranslate('https://replacement.com/article/99')).toBe(true);
    });
});

describe('网站规则工作区文案', () => {
    it('为全部六种非中文界面提供独立、无重复且非空的完整文案', () => {
        const sources = siteRuleTextRows.map((row) => row[0]);
        expect(new Set(sources).size).toBe(sources.length);
        for (const locale of ['en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const) {
            const translated = createSiteRuleText(locale);
            expect(Object.keys(translated)).toEqual(sources);
            for (const source of sources) {
                expect(translated[source]?.trim()).toBeTruthy();
                expect(translated[source]).not.toBe(source);
            }
        }
    });
});

describe('精确主机、通配子域与特异性优先级（方案 A）', () => {
    it('规范化精确主机与 *.子域通配模式，拒绝粘连通配、裸公共后缀与 IP/单标签通配', () => {
        expect(normalizeSiteHostname('https://LINUX.DO/')).toBe('linux.do');
        expect(normalizeSiteHostname('https://cdk.linux.do:8443/t/1?a=1#top')).toBe('cdk.linux.do');
        expect(normalizeSiteHostname('http://localhost:3000/app')).toBe('localhost');
        expect(normalizeSiteHostname('http://127.0.0.1:8080/')).toBe('127.0.0.1');
        expect(normalizeSiteHostname('https://[::1]:8443/')).toBe('[::1]');
        expect(normalizeSiteHostname('https://www.例子.中国/')).toBe('www.xn--fsqu00a.xn--fiqs8s');
        expect(normalizeSiteHostname('co.uk')).toBe('');
        expect(normalizeSiteHostname('github.io')).toBe('');
        expect(normalizeSiteHostname('file:///tmp/a.html')).toBe('');

        expect(normalizeSiteRulePattern('https://linux.do/')).toBe('linux.do');
        expect(normalizeSiteRulePattern('https://cdk.linux.do/topic/1')).toBe('cdk.linux.do');
        expect(normalizeSiteRulePattern('*.linux.do')).toBe('*.linux.do');
        expect(normalizeSiteRulePattern('https://*.LINUX.DO:443/path?x=1')).toBe('*.linux.do');
        expect(normalizeSiteRulePattern('*.sub.linux.do')).toBe('*.sub.linux.do');
        expect(normalizeSiteRulePattern('*.team.github.io')).toBe('*.team.github.io');
        expect(normalizeSiteRulePattern('localhost:3000')).toBe('localhost');
        expect(normalizeSiteRulePattern('127.0.0.1:8080')).toBe('127.0.0.1');
        expect(normalizeSiteRulePattern('http://[::1]:8080/')).toBe('[::1]');

        // 非法通配与公共后缀必须拒绝
        for (const invalid of [
            '',
            '   ',
            '*',
            '*.*',
            '*linux.do',
            'a*.linux.do',
            'linux.*.do',
            '*.*.linux.do',
            'https://*linux.do/',
            'co.uk',
            '*.co.uk',
            'com',
            '*.com',
            'github.io',
            '*.github.io',
            '*.localhost',
            '*.127.0.0.1',
            '*.[::1]',
            'file:///tmp/a.html',
            'chrome://settings',
            'ftp://linux.do/',
            42 as never,
        ]) {
            expect(normalizeSiteRulePattern(invalid), String(invalid)).toBe('');
        }

        expect(normalizeSiteRulePattern(new URL('https://cdk.linux.do/a'))).toBe('cdk.linux.do');
        expect(normalizeSiteRulePattern('https:///path')).toBe('');
        expect(normalizeSiteRulePattern('/only-path')).toBe('');
        expect(isWildcardSitePattern('*.linux.do')).toBe(true);
        expect(isWildcardSitePattern('*.LINUX.DO')).toBe(true);
        expect(isWildcardSitePattern('linux.do')).toBe(false);
        expect(isWildcardSitePattern('*.co.uk')).toBe(false);
        expect(isWildcardSitePattern(42 as never)).toBe(false);
    });

    it('生成作用域选项（精确主机 + 可选主域通配）并兼容私有公共后缀、IP 与单标签主机', () => {
        expect(getSiteScopeOptions('https://cdk.linux.do/foo')).toEqual({exact: 'cdk.linux.do', wildcard: '*.linux.do'});
        expect(getSiteScopeOptions('https://linux.do/')).toEqual({exact: 'linux.do', wildcard: '*.linux.do'});
        expect(getSiteScopeOptions('https://a.b.linux.do/')).toEqual({exact: 'a.b.linux.do', wildcard: '*.linux.do'});
        expect(getSiteScopeOptions('https://a.github.io/')).toEqual({exact: 'a.github.io', wildcard: '*.a.github.io'});
        expect(getSiteScopeOptions('https://docs.a.github.io/')).toEqual({exact: 'docs.a.github.io', wildcard: '*.a.github.io'});
        expect(getSiteScopeOptions('http://localhost:3000')).toEqual({exact: 'localhost', wildcard: null});
        expect(getSiteScopeOptions('http://127.0.0.1:8080')).toEqual({exact: '127.0.0.1', wildcard: null});
        expect(getSiteScopeOptions('https://[::1]:8443/')).toEqual({exact: '[::1]', wildcard: null});
        expect(getSiteScopeOptions('chrome://settings')).toEqual({exact: '', wildcard: null});
    });

    it('精确主机仅匹配自身，*.domain 匹配主域与各级子域，且按特异性与拒绝优先解决冲突', () => {
        expect(matchSiteRuleSpecificity('https://linux.do/', 'linux.do')).toBeGreaterThan(
            matchSiteRuleSpecificity('https://linux.do/', '*.linux.do'),
        );
        expect(matchSiteRuleSpecificity('https://cdk.linux.do/', 'linux.do')).toBe(0);
        expect(matchSiteRuleSpecificity('https://www.linux.do/', 'linux.do')).toBe(0);
        expect(matchSiteRuleSpecificity('https://linux.do/', '*.linux.do')).toBe(2);
        expect(matchSiteRuleSpecificity('https://cdk.linux.do/', '*.linux.do')).toBe(2);
        expect(matchSiteRuleSpecificity('https://a.b.linux.do/', '*.linux.do')).toBe(2);
        expect(matchSiteRuleSpecificity('https://a.b.linux.do/', '*.b.linux.do')).toBe(3);
        expect(matchSiteRuleSpecificity('https://a.b.linux.do/', 'a.b.linux.do')).toBe(1004);
        expect(matchSiteRuleSpecificity('https://notlinux.do/', '*.linux.do')).toBe(0);
        expect(matchSiteRuleSpecificity('chrome://settings', 'linux.do')).toBe(0);
        expect(matchSiteRuleSpecificity('https://linux.do/', '*bad')).toBe(0);

        expect(findBestSiteRuleMatch('https://a.b.linux.do/', ['*.linux.do', '*.b.linux.do', 'a.b.linux.do']))
            .toEqual({pattern: 'a.b.linux.do', specificity: 1004});
        expect(findBestSiteRuleMatch('https://a.b.linux.do/', ['*.linux.do', '*.b.linux.do']))
            .toEqual({pattern: '*.b.linux.do', specificity: 3});

        // 场景 1：仅设置 linux.do 始终翻译 -> cdk.linux.do 不会自动翻译
        const exactOnlyConfig = {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['linux.do'],
            neverAutoTranslateDomains: [],
        };
        expect(shouldAutoTranslateSite('https://linux.do/t/1', exactOnlyConfig)).toBe(true);
        expect(shouldAutoTranslateSite('https://cdk.linux.do/', exactOnlyConfig)).toBe(false);
        expect(shouldAutoTranslateSite('https://www.linux.do/', exactOnlyConfig)).toBe(false);

        // 场景 2：*.linux.do 始终翻译 + cdk.linux.do 排除自动翻译 -> cdk 不自动翻译但扩展仍可用
        const wildcardWithSubdomainExclusion = {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['*.linux.do'],
            neverAutoTranslateDomains: ['cdk.linux.do'],
        };
        expect(resolveSiteAutoTranslateState('https://linux.do/', wildcardWithSubdomainExclusion)).toEqual({
            shouldAutoTranslate: true,
            reason: 'matched-by-rule',
            matchedPattern: '*.linux.do',
            matchedRuleType: 'enabled',
            disabledPattern: null,
        });
        expect(resolveSiteAutoTranslateState('https://www.linux.do/', wildcardWithSubdomainExclusion)).toMatchObject({
            shouldAutoTranslate: true,
            reason: 'matched-by-rule',
            matchedPattern: '*.linux.do',
        });
        expect(resolveSiteAutoTranslateState('https://cdk.linux.do/', wildcardWithSubdomainExclusion)).toEqual({
            shouldAutoTranslate: false,
            reason: 'excluded-by-rule',
            matchedPattern: 'cdk.linux.do',
            matchedRuleType: 'disabled',
            disabledPattern: null,
        });
        expect(isExtensionDisabledOnSite('https://cdk.linux.do/', [])).toBe(false);

        // 场景 3：更具体的允许规则（docs.linux.do）覆盖更宽泛的排除规则（*.linux.do）
        expect(resolveSiteRuleBooleanPair('https://docs.linux.do/', ['docs.linux.do'], ['*.linux.do'])).toEqual({
            state: 'enabled',
            matchedPattern: 'docs.linux.do',
            matchedRuleType: 'enabled',
        });
        expect(resolveSiteRuleBooleanPair('https://cdk.linux.do/', ['docs.linux.do'], ['*.linux.do'])).toEqual({
            state: 'disabled',
            matchedPattern: '*.linux.do',
            matchedRuleType: 'disabled',
        });

        // 场景 4：同特异性冲突时拒绝优先（deny-wins）
        expect(resolveSiteRuleBooleanPair('https://linux.do/', ['linux.do'], ['linux.do'])).toEqual({
            state: 'disabled',
            matchedPattern: 'linux.do',
            matchedRuleType: 'disabled',
        });
        expect(resolveSiteRuleBooleanPair('https://cdk.linux.do/', ['*.linux.do'], ['*.linux.do'])).toEqual({
            state: 'disabled',
            matchedPattern: '*.linux.do',
            matchedRuleType: 'disabled',
        });

        // 场景 5：全局自动翻译开启时，neverAutoTranslateDomains 仍可精准排除单个子域
        const globalWithExclusion = {
            on: true,
            autoTranslate: true,
            alwaysTranslateDomains: [],
            neverAutoTranslateDomains: ['cdk.linux.do'],
        };
        expect(resolveSiteAutoTranslateState('https://cdk.linux.do/', globalWithExclusion)).toEqual({
            shouldAutoTranslate: false,
            reason: 'excluded-by-rule',
            matchedPattern: 'cdk.linux.do',
            matchedRuleType: 'disabled',
            disabledPattern: null,
        });
        expect(resolveSiteAutoTranslateState('https://linux.do/', globalWithExclusion)).toMatchObject({
            shouldAutoTranslate: true,
            reason: 'global',
        });
        expect(shouldAutoTranslateSite('file:///tmp/a.html', globalWithExclusion)).toBe(true);
    });

    it('幂等迁移旧版裸域名名单为 *.eTLD+1，保留已有通配、localhost 与 IP', () => {
        const migrated = migrateLegacySiteDomains([
            'linux.do',
            'https://docs.example.com/a',
            'example.com',
            '*.already.org',
            'team.github.io',
            'localhost:3000',
            '127.0.0.1',
            'https://[::1]:8443/',
            'co.uk',
            '   ',
            'invalid host',
            42,
        ]);
        expect(migrated).toEqual([
            '*.linux.do',
            '*.example.com',
            '*.already.org',
            '*.team.github.io',
            'localhost',
            '127.0.0.1',
            '[::1]',
        ]);
        expect(migrateLegacySiteDomains(migrated)).toEqual(migrated);
    });
});

describe('始终翻译网站规则', () => {
    it('使用 Public Suffix List 统一为可注册域名，并覆盖私有后缀', () => {
        expect(getSiteBaseDomain('https://news.bbc.co.uk/world')).toBe('bbc.co.uk');
        expect(getSiteBaseDomain('WWW.Example.COM./article')).toBe('example.com');
        expect(getSiteBaseDomain('https://docs.team.github.io/guide')).toBe('team.github.io');
        expect(getSiteBaseDomain('https://www.例子.中国/')).toBe('xn--fsqu00a.xn--fiqs8s');
    });

    it('为 localhost、单标签主机和 IP 保留精确 hostname', () => {
        expect(getSiteBaseDomain('localhost:5173/path')).toBe('localhost');
        expect(getSiteBaseDomain('http://printer/queue')).toBe('printer');
        expect(getSiteBaseDomain('http://192.168.1.10:8080/')).toBe('192.168.1.10');
        expect(getSiteBaseDomain('https://[::1]:8443/')).toBe('[::1]');
    });

    it('拒绝 public suffix、非法主机及非网页协议', () => {
        expect(getSiteBaseDomain(new URL('https://docs.example.com/page'))).toBe('example.com');
        expect(getSiteBaseDomain(new URL('ftp://example.com/file'))).toBeNull();
        expect(getSiteBaseDomain(42 as never)).toBeNull();
        expect(getSiteBaseDomain('http://example.com/page')).toBe('example.com');
        expect(getSiteBaseDomain('https://example.com/page')).toBe('example.com');
        expect(getSiteBaseDomain('com')).toBeNull();
        expect(getSiteBaseDomain('https://co.uk/')).toBeNull();
        expect(getSiteBaseDomain('github.io')).toBeNull();
        expect(getSiteBaseDomain('*.example.com')).toBeNull();
        expect(getSiteBaseDomain('http://[::1')).toBeNull();
        expect(getSiteBaseDomain('foo:123')).toBeNull();
        expect(getSiteBaseDomain(`${'a'.repeat(64)}.example.com`)).toBeNull();
        expect(getSiteBaseDomain(`${'a'.repeat(250)}.example.com`)).toBeNull();
        expect(getSiteBaseDomain('https://foo..com/')).toBeNull();
        expect(getSiteBaseDomain('file:///tmp/article.html')).toBeNull();
        expect(getSiteBaseDomain('chrome://settings')).toBeNull();
        expect(getSiteBaseDomain('mailto:user@example.com')).toBeNull();
        expect(getSiteBaseDomain('')).toBeNull();
        expect(getSiteBaseDomain(new URL('https://.../'))).toBeNull();
        expect(getSiteBaseDomain(new URL('https://*.example.com/'))).toBeNull();
    });

    it('规范化导入列表时保持顺序、保留子域与通配并去重，忽略非法项', () => {
        expect(normalizeAlwaysTranslateDomains([
            'https://news.bbc.co.uk/world',
            'NEWS.BBC.CO.UK',
            '*.bbc.co.uk',
            'https://docs.team.github.io/guide',
            'blog.team.github.io',
            'localhost:3000',
            'co.uk',
            '*.co.uk',
            '*bbc.co.uk',
            42,
            '',
        ])).toEqual(['news.bbc.co.uk', '*.bbc.co.uk', 'docs.team.github.io', 'blog.team.github.io', 'localhost']);
        expect(normalizeAlwaysTranslateDomains('example.com')).toEqual([]);
        expect(normalizeNeverAutoTranslateDomains(['https://cdk.linux.do/', 'CDK.LINUX.DO', '*.sub.linux.do', '*bad.do']))
            .toEqual(['cdk.linux.do', '*.sub.linux.do']);
        expect(normalizeSiteRulePatterns(['linux.do', '*.linux.do'])).toEqual(['linux.do', '*.linux.do']);
    });

    it('复用相同规则模式规范化禁用扩展名单', () => {
        expect(normalizeDisabledExtensionDomains([
            'https://docs.example.com/guide',
            'EXAMPLE.COM',
            '*.example.com',
            'https://notexample.com',
            '*invalid.example',
        ])).toEqual(['docs.example.com', 'example.com', '*.example.com', 'notexample.com']);
    });

    it('严格区分精确主机与 *.通配匹配，不产生字符串后缀误判', () => {
        const exactDomains = ['https://www.example.com/path', 'team.github.io'];
        expect(isAlwaysTranslateSite('https://www.example.com/inbox', exactDomains)).toBe(true);
        expect(isAlwaysTranslateSite('https://mail.example.com/inbox', exactDomains)).toBe(false);
        expect(isAlwaysTranslateSite('https://team.github.io/', exactDomains)).toBe(true);
        expect(isAlwaysTranslateSite('https://docs.team.github.io/', exactDomains)).toBe(false);

        const wildcardDomains = ['*.example.com', '*.team.github.io'];
        expect(isAlwaysTranslateSite('https://mail.example.com/inbox', wildcardDomains)).toBe(true);
        expect(isAlwaysTranslateSite('https://example.com/', wildcardDomains)).toBe(true);
        expect(isAlwaysTranslateSite('https://docs.team.github.io/', wildcardDomains)).toBe(true);
        expect(isAlwaysTranslateSite('https://notexample.com/', wildcardDomains)).toBe(false);
        expect(isAlwaysTranslateSite('edge://settings', wildcardDomains)).toBe(false);
    });

    it('禁用扩展支持精确与通配匹配，并优先于自动翻译规则', () => {
        const disabledDomains = ['*.example.com'];
        expect(isExtensionDisabledOnSite('https://news.example.com/article', disabledDomains)).toBe(true);
        expect(isExtensionDisabledOnSite('https://notexample.com/article', disabledDomains)).toBe(false);
        expect(shouldAutoTranslatePage('https://news.example.com/article', {
            on: true,
            autoTranslate: true,
            alwaysTranslateDomains: [],
            disabledExtensionDomains: disabledDomains,
        })).toBe(false);
        expect(isExtensionDisabledOnSite('https://news.example.com/article', ['example.com'])).toBe(false);
    });

    it('同时保留旧全局自动翻译开关，并只对网站名单限制网页协议', () => {
        expect(shouldAutoTranslatePage('https://unlisted.example/', {
            on: true,
            autoTranslate: true,
            alwaysTranslateDomains: [],
        })).toBe(true);
        expect(shouldAutoTranslatePage('https://news.example.com/', {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['*.example.com'],
        })).toBe(true);
        expect(shouldAutoTranslatePage('https://news.example.com/', {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['example.com'],
        })).toBe(false);
        expect(shouldAutoTranslatePage('https://news.example.com/', {
            on: false,
            autoTranslate: true,
            alwaysTranslateDomains: ['*.example.com'],
        })).toBe(false);
        expect(shouldAutoTranslatePage('file:///tmp/article.html', {
            on: true,
            autoTranslate: true,
            alwaysTranslateDomains: [],
        })).toBe(true);
        expect(shouldAutoTranslatePage('file:///tmp/article.html', {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['*.example.com'],
        })).toBe(false);
    });
});

describe('悬浮球禁用网站规则', () => {
    it('按精确主机与通配子域匹配，并忽略非法或非数组输入', () => {
        expect(normalizeFloatingBallDisabledDomains([
            'https://mail.example.com/inbox',
            'mail.example.com',
            '*.example.com',
            'invalid host',
        ])).toEqual(['mail.example.com', '*.example.com']);
        expect(normalizeFloatingBallDisabledDomains('example.com')).toEqual([]);
        expect(isFloatingBallDisabledOnSite('https://mail.example.com/inbox', ['mail.example.com'])).toBe(true);
        expect(isFloatingBallDisabledOnSite('https://news.example.com/inbox', ['mail.example.com'])).toBe(false);
        expect(isFloatingBallDisabledOnSite('https://mail.example.com/inbox', ['*.example.com'])).toBe(true);
        expect(isFloatingBallDisabledOnSite('https://example.org/', ['*.example.com'])).toBe(false);
        expect(isFloatingBallDisabledOnSite('file:///tmp/article.html', ['*.example.com'])).toBe(false);
    });

    it('只影响悬浮球，不改变扩展禁用与自动翻译判定', () => {
        expect(isExtensionDisabledOnSite('https://mail.example.com/', ['*.example.com'])).toBe(true);
        expect(shouldAutoTranslatePage('https://news.example.com/', {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: ['*.example.com'],
        })).toBe(true);
        expect(isAlwaysTranslateSite('https://news.example.com/', ['*.example.com'])).toBe(true);
    });
});

describe('统一网站偏好与生效解释', () => {
    const config = () => ({
        on: true,
        autoTranslate: false,
        disableFloatingBall: false,
        alwaysTranslateDomains: ['*.example.com', 'docs.example.com'],
        neverAutoTranslateDomains: ['cdk.example.com'],
        disabledExtensionDomains: ['*.example.com'],
        floatingBallDisabledDomains: ['*.example.com', 'other.test'],
    });

    it('按站点规则模式去重展示，保留精确主机、通配与排除自动翻译偏好', () => {
        const source = config();
        const rows = listSitePreferences(source);
        expect(rows).toEqual([
            {domain: '*.example.com', alwaysTranslate: true, neverAutoTranslate: false, extensionDisabled: true, floatingBallHidden: true, translationOnly: false, informationHighlight: 'default'},
            {domain: 'cdk.example.com', alwaysTranslate: false, neverAutoTranslate: true, extensionDisabled: false, floatingBallHidden: false, translationOnly: false, informationHighlight: 'default'},
            {domain: 'docs.example.com', alwaysTranslate: true, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: false, translationOnly: false, informationHighlight: 'default'},
            {domain: 'other.test', alwaysTranslate: false, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: true, translationOnly: false, informationHighlight: 'default'},
        ]);
        expect(source.alwaysTranslateDomains).toHaveLength(2);
    });

    it('编辑与删除只影响目标规则，不突变源名单，撤销可完整补回且缺省 neverAutoTranslate 不误删', () => {
        const source = config();
        const snapshot = structuredClone(source);
        const wildcardRow = listSitePreferences(source)[0]!;
        const removed = updateSitePreference(source, '*.example.com', null)!;
        expect(removed).toEqual({
            alwaysTranslateDomains: ['docs.example.com'],
            neverAutoTranslateDomains: ['cdk.example.com'],
            disabledExtensionDomains: [],
            floatingBallDisabledDomains: ['other.test'],
            translationOnlyDomains: [],
            informationHighlightEnabledDomains: [],
            informationHighlightDisabledDomains: [],
        });
        expect(updateSitePreference(removed, wildcardRow.domain, wildcardRow)).toEqual({
            alwaysTranslateDomains: ['docs.example.com', '*.example.com'],
            neverAutoTranslateDomains: ['cdk.example.com'],
            disabledExtensionDomains: ['*.example.com'],
            floatingBallDisabledDomains: ['other.test', '*.example.com'],
            translationOnlyDomains: [],
            informationHighlightEnabledDomains: [],
            informationHighlightDisabledDomains: [],
        });
        // 未传入 neverAutoTranslate 时保留既有排除状态
        expect(updateSitePreference(source, 'cdk.example.com', {
            alwaysTranslate: false,
            extensionDisabled: false,
            floatingBallHidden: true,
            translationOnly: false,
        })?.neverAutoTranslateDomains).toEqual(['cdk.example.com']);
        // 显式传入 neverAutoTranslate: false 时移除排除状态
        expect(updateSitePreference(source, 'cdk.example.com', {
            alwaysTranslate: false,
            neverAutoTranslate: false,
            extensionDisabled: false,
            floatingBallHidden: false,
            translationOnly: false,
        })?.neverAutoTranslateDomains).toEqual([]);
        expect(updateSitePreference(source, 'co.uk', wildcardRow)).toBeNull();
        expect(source).toEqual(snapshot);
        expect(updateSitePreference(source, wildcardRow.domain, {...wildcardRow, extensionDisabled: false})?.disabledExtensionDomains).toEqual([]);
    });

    it.each([
        ['暂停', {on: false, autoTranslate: true}, 'paused', 'paused'],
        ['网站禁用', {autoTranslate: true}, 'disabled', 'disabled'],
        ['全局自动', {disabledExtensionDomains: [], alwaysTranslateDomains: [], autoTranslate: true}, 'global', 'hidden-site'],
        ['网站自动', {disabledExtensionDomains: []}, 'site', 'hidden-site'],
        ['全局隐藏', {disabledExtensionDomains: [], disableFloatingBall: true}, 'site', 'hidden-global'],
        ['手动翻译', {disabledExtensionDomains: [], alwaysTranslateDomains: [], floatingBallDisabledDomains: []}, 'manual', 'visible'],
    ])('解释%s并与运行时自动翻译判定保持一致', (_, patch, translation, ball) => {
        const source = {...config(), ...patch};
        const preview = previewSitePreferences('https://news.example.com/a', source)!;
        expect(preview.translation).toBe(translation);
        expect(preview.floatingBall).toBe(ball);
        expect(preview.domain).toBe('example.com');
        expect(preview.hostname).toBe('news.example.com');
        expect(shouldAutoTranslatePage(preview.url, source)).toBe(['global', 'site'].includes(translation));
    });

    it('生效预览准确报告命中规则与子域排除原因', () => {
        const source = {
            on: true,
            autoTranslate: false,
            disableFloatingBall: false,
            alwaysTranslateDomains: ['*.linux.do'],
            neverAutoTranslateDomains: ['cdk.linux.do'],
            disabledExtensionDomains: [],
            floatingBallDisabledDomains: [],
        };
        const rootPreview = previewSitePreferences('https://linux.do/t/1', source)!;
        expect(rootPreview).toMatchObject({
            domain: 'linux.do',
            hostname: 'linux.do',
            extension: 'enabled',
            translation: 'site',
            neverAutoTranslate: false,
            autoTranslateMatchedRule: '*.linux.do',
            autoTranslateExcludedByRule: null,
        });
        const excludedPreview = previewSitePreferences('https://cdk.linux.do/', source)!;
        expect(excludedPreview).toMatchObject({
            domain: 'linux.do',
            hostname: 'cdk.linux.do',
            extension: 'enabled',
            translation: 'manual',
            neverAutoTranslate: true,
            autoTranslateMatchedRule: null,
            autoTranslateExcludedByRule: 'cdk.linux.do',
        });
    });

    it('拒绝不完整网址及非网页协议，支持无注册域与 IP 的全局行为', () => {
        expect(previewSitePreferences('not a URL', config())).toBeNull();
        expect(previewSitePreferences('example.com', config())).toBeNull();
        expect(previewSitePreferences('file:///private/tmp/a.html', config())).toBeNull();
        expect(previewSitePreferences('https://co.uk/', {...config(), autoTranslate: true})).toMatchObject({domain: null, hostname: null, translation: 'global'});
        expect(previewSitePreferences('http://127.0.0.1/a', config())).toMatchObject({domain: '127.0.0.1', hostname: '127.0.0.1', translation: 'manual'});
    });
});

describe('按网站关闭双语对照', () => {
    it('按精确主机与 *.通配匹配仅译文，其他网站沿用全局模式，不改变源配置', () => {
        const config = {display: 1, translationOnlyDomains: ['docs.example.com', '*.team.github.io']};
        const before = structuredClone(config);
        expect(resolveSiteTranslationDisplay(config, 'https://docs.example.com/')).toBe(0);
        expect(resolveSiteTranslationDisplay(config, 'https://news.example.com/')).toBe(1);
        expect(resolveSiteTranslationDisplay(config, 'https://team.github.io/')).toBe(0);
        expect(resolveSiteTranslationDisplay(config, 'https://docs.team.github.io/a')).toBe(0);
        for (const url of ['https://example.com.evil.test/', 'https://other.github.io/', 'file:///example.com', 'bad url']) {
            expect(resolveSiteTranslationDisplay(config, url)).toBe(1);
        }
        expect(resolveSiteTranslationDisplay({display: 0, translationOnlyDomains: ['example.com']}, 'https://other.test')).toBe(0);
        for (const translationOnlyDomains of [undefined, []]) {
            parserCalls.domain = 0;
            expect(resolveSiteTranslationDisplay({display: 1, translationOnlyDomains}, 'https://example.com')).toBe(1);
            expect(parserCalls.domain).toBe(0);
        }
        expect(config).toEqual(before);
    });

    it('单独添加仅译文偏好可预览、删除和撤销，且不会开启自动翻译或禁用其他能力', () => {
        const config = normalizeConfig({display: 1, autoTranslate: false, disableFloatingBall: false});
        const row = {alwaysTranslate: false, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: false, translationOnly: true};
        const patch = updateSitePreference(config, 'https://docs.example.com/a', row)!;
        expect(listSitePreferences(patch)).toEqual([{domain: 'docs.example.com', ...row, informationHighlight: 'default'}]);
        const next = {...config, ...patch};
        expect(previewSitePreferences('https://docs.example.com/a', next)).toMatchObject({
            display: 'single',
            displayMatchedRule: 'docs.example.com',
            translation: 'manual',
            extension: 'enabled',
            floatingBall: 'visible',
        });
        expect(previewSitePreferences('https://example.com/a', next)).toMatchObject({display: 'bilingual', translation: 'manual'});
        expect(previewSitePreferences('https://another.test/a', {...next, display: 0})).toMatchObject({display: 'single'});
        expect(previewSitePreferences('https://another.test/a', {...next, display: undefined})).toMatchObject({display: 'bilingual'});
        expect(updateSitePreference(next, 'docs.example.com', null)?.translationOnlyDomains).toEqual([]);
        expect(next.display).toBe(1);
        expect(config.translationOnlyDomains).toEqual([]);
    });

    it('旧配置迁移与新版精确配置完整备份往返均保留站点偏好及全局显示', () => {
        expect(normalizeConfig({}).translationOnlyDomains).toEqual([]);
        // 旧配置（无 sitePreferencesSchemaVersion）自动迁移为 *.example.com
        const migrated = normalizeConfig({display: 1, translationOnlyDomains: ['https://docs.example.com/a', 'example.com', 'co.uk', 2]});
        expect(migrated.translationOnlyDomains).toEqual(['*.example.com']);
        expect(migrated.sitePreferencesSchemaVersion).toBe(1);
        const restored = prepareConfigForImport(JSON.parse(JSON.stringify(prepareConfigForExport(migrated))), normalizeConfig({}));
        expect(restored.translationOnlyDomains).toEqual(['*.example.com']);
        expect(restored.display).toBe(1);

        // 新版配置（sitePreferencesSchemaVersion: 1）保留精确子域
        const v1 = normalizeConfig({sitePreferencesSchemaVersion: 1, display: 1, translationOnlyDomains: ['https://docs.example.com/a', 'co.uk']});
        expect(v1.translationOnlyDomains).toEqual(['docs.example.com']);
        const restoredV1 = prepareConfigForImport(JSON.parse(JSON.stringify(prepareConfigForExport(v1))), normalizeConfig({}));
        expect(restoredV1.translationOnlyDomains).toEqual(['docs.example.com']);
    });
});

describe('按网站自动开启或关闭智能高亮', () => {
    it('按 扩展关闭/站点禁用扩展 > 站点特异性（同级关闭优先） > 全局开关 顺序判定', async () => {
        const {resolveSiteInformationHighlightAutoEnabled, createSiteRuleMatcher} = await import('@/src/core/site-rules/domain');
        const base = {
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: [] as string[],
            disabledExtensionDomains: ['blocked.test'],
            informationHighlightEnabledDomains: ['*.example.com', 'conflict.test'],
            informationHighlightDisabledDomains: ['mail.example.com', 'mail.example.org', 'conflict.test'],
            informationHighlight: {enabled: false},
        };
        expect(resolveSiteInformationHighlightAutoEnabled('https://docs.example.com/a', base)).toBe(true);
        // 子域精确关闭覆盖父域通配开启
        expect(resolveSiteInformationHighlightAutoEnabled('https://mail.example.com/a', base)).toBe(false);
        expect(resolveSiteInformationHighlightAutoEnabled('https://conflict.test/a', base)).toBe(false);
        expect(resolveSiteInformationHighlightAutoEnabled('https://blocked.test/a', {...base, informationHighlightEnabledDomains: ['blocked.test']})).toBe(false);
        expect(resolveSiteInformationHighlightAutoEnabled('https://docs.example.com/a', {...base, on: false})).toBe(false);
        expect(resolveSiteInformationHighlightAutoEnabled('https://other.test/a', base)).toBe(false);
        expect(resolveSiteInformationHighlightAutoEnabled('https://other.test/a', {...base, informationHighlight: {enabled: true}})).toBe(true);
        expect(resolveSiteInformationHighlightAutoEnabled('https://mail.example.org/inbox', {...base, informationHighlight: {enabled: true}})).toBe(false);

        const matcher = createSiteRuleMatcher(base);
        expect(matcher.shouldAutoEnableInformationHighlight('https://docs.example.com/a')).toBe(true);
        expect(matcher.shouldAutoEnableInformationHighlight('https://mail.example.com/a')).toBe(false);
        expect(matcher.shouldAutoEnableInformationHighlight('https://conflict.test/a')).toBe(false);
        expect(matcher.shouldAutoEnableInformationHighlight('https://blocked.test/a')).toBe(false);
        expect(matcher.shouldAutoEnableInformationHighlight('https://other.test/a')).toBe(false);
        matcher.update({...base, informationHighlight: {enabled: true}});
        expect(matcher.shouldAutoEnableInformationHighlight('https://other.test/a')).toBe(true);
        expect(matcher.shouldAutoEnableInformationHighlight('https://mail.example.org/inbox')).toBe(false);
        matcher.update({...base, on: false});
        expect(matcher.shouldAutoEnableInformationHighlight('https://docs.example.com/a')).toBe(false);
        matcher.update({
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: [],
            neverAutoTranslateDomains: [],
            disabledExtensionDomains: [],
            informationHighlight: {enabled: true},
            informationHighlightEnabledDomains: [],
            informationHighlightDisabledDomains: ['mail.example.com'],
        });
        expect(matcher.isSiteNeverAutoTranslated('https://docs.example.com/a')).toBe(false);
        expect(matcher.shouldAutoEnableInformationHighlight('https://mail.example.com/a')).toBe(false);
        expect(matcher.shouldAutoEnableInformationHighlight('https://docs.example.com/a')).toBe(true);
        matcher.update({
            on: true,
            autoTranslate: false,
            alwaysTranslateDomains: [],
            neverAutoTranslateDomains: [],
            disabledExtensionDomains: [],
            informationHighlight: {enabled: false},
            informationHighlightEnabledDomains: [],
            informationHighlightDisabledDomains: [],
        });
        expect(matcher.shouldAutoEnableInformationHighlight('https://docs.example.com/a')).toBe(false);
    });

    it('网站偏好列表、编辑、预览与配置归一化保留智能高亮三态偏好（支持精确子域）', () => {
        const config = normalizeConfig({
            sitePreferencesSchemaVersion: 1,
            informationHighlight: {enabled: true},
            informationHighlightEnabledDomains: ['https://blog.example.com/p', 'conflict.test', 'co.uk'],
            informationHighlightDisabledDomains: ['mail.google.com', 'conflict.test'],
        });
        expect(config.informationHighlightEnabledDomains).toEqual(['blog.example.com', 'conflict.test']);
        expect(config.informationHighlightDisabledDomains).toEqual(['mail.google.com', 'conflict.test']);
        expect(listSitePreferences(config)).toEqual([
            {domain: 'blog.example.com', alwaysTranslate: false, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: false, translationOnly: false, informationHighlight: 'enabled'},
            {domain: 'conflict.test', alwaysTranslate: false, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: false, translationOnly: false, informationHighlight: 'disabled'},
            {domain: 'mail.google.com', alwaysTranslate: false, neverAutoTranslate: false, extensionDisabled: false, floatingBallHidden: false, translationOnly: false, informationHighlight: 'disabled'},
        ]);
        expect(previewSitePreferences('https://blog.example.com/a', config)?.informationHighlight).toBe('site-enabled');
        expect(previewSitePreferences('https://mail.google.com/a', config)?.informationHighlight).toBe('site-disabled');
        expect(previewSitePreferences('https://other.test/a', config)?.informationHighlight).toBe('global');
        expect(previewSitePreferences('https://other.test/a', {...config, informationHighlight: {enabled: false}})?.informationHighlight).toBe('manual');
        expect(previewSitePreferences('https://blog.example.com/a', {...config, disabledExtensionDomains: ['blog.example.com']})?.informationHighlight).toBe('disabled');
        expect(previewSitePreferences('https://blog.example.com/a', {...config, on: false})?.informationHighlight).toBe('paused');

        const switched = updateSitePreference(config, 'blog.example.com', {
            alwaysTranslate: false,
            extensionDisabled: false,
            floatingBallHidden: false,
            translationOnly: false,
            informationHighlight: 'disabled',
        })!;
        expect(switched.informationHighlightEnabledDomains).toEqual(['conflict.test']);
        expect(switched.informationHighlightDisabledDomains).toEqual(['mail.google.com', 'conflict.test', 'blog.example.com']);
    });
});
