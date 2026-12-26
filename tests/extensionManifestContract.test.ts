import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import JSZip from 'jszip';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it, vi} from 'vitest';
import ts from 'typescript';
import {defineUnlistedScript} from 'wxt/utils/define-unlisted-script';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {FREE_PROVIDER_ORIGINS} from '@/src/core/config/freeProviderOrigins';
import {
    GOOGLE_DRIVE_DEFAULT_CLIENT_ID,
    GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID,
    GOOGLE_DRIVE_EXTENSION_ID,
    GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY,
    GOOGLE_DRIVE_SCOPES,
    GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH,
} from '@/src/platform/google-drive/constants';
import {createDriveAuth, type DriveAuthPorts} from '@/src/platform/google-drive/auth';
import type {Entrypoint, EntrypointGroup, UserManifest} from 'wxt';
import {remoteConfigStorageBuildPlugin, createExtensionManifest, extendRemoteConfigBuildConfig, subframePageContextBuildPlugin, extendSubframePageContextBuildConfig, pruneEntrypointVitePlugins, attachRolldownTransformFilters, groupModuleWorkers, finalizeExtensionZip, createSafariBackgroundPage, configureSafariBackgroundPage, configureStableContentUiResources, configureExtensionUiChunks} from '@/wxt.config';
import type {InlineConfig} from 'vite';

const PROJECT_ROOT = resolve(__dirname, '..');

describe('native translation sidepanel artifact contract', () => {
    it('registers the assignable translation window shortcut and minimum_chrome_version only on supported builds', () => {
        for (const browser of ['chrome', 'edge', 'firefox'] as const) {
            const manifest = createExtensionManifest({browser, manifestVersion: browser === 'firefox' ? 2 : 3});
            expect(manifest.commands?.['open-translation-window']).toEqual({description: '__MSG_commandOpenTranslationWindow__'});
            expect(manifest.commands?.['cycle-favorite-translation-services'])
                .toEqual({description: '__MSG_commandCycleFavoriteTranslationServices__'});
            const suggestedKeyCount = Object.values(manifest.commands ?? {}).filter(cmd => Boolean(cmd.suggested_key)).length;
            expect(suggestedKeyCount).toBeLessThanOrEqual(4);
            expect(manifest.minimum_chrome_version).toBe(browser === 'firefox' ? undefined : '137');
        }
        const safari = createExtensionManifest({browser: 'safari', manifestVersion: 2});
        expect(safari.commands?.['open-translation-window']).toBeUndefined();
        expect(safari.commands?.['cycle-favorite-translation-services']).toBeUndefined();
        expect(safari.commands).toEqual({
            _execute_browser_action: {description: '__MSG_commandOpenPopup__'},
            'toggle-page-translation': {description: '__MSG_commandTogglePageTranslation__'},
        });
        expect(safari.permissions).toContain('activeTab');
        expect(safari.host_permissions).toEqual(['<all_urls>']);
        expect(safari.minimum_chrome_version).toBeUndefined();
    });
    it.each(['Chrome', 'Firefox'])('%s validates its own final native panel declaration', async browser => {
        const {verifyTranslationSidepanelManifest} = await import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
        const manifest = browser === 'Chrome' ? {permissions: ['sidePanel']}
            : {sidebar_action: {default_panel: 'sidepanel.html', open_at_install: false}, permissions: []};
        expect(() => verifyTranslationSidepanelManifest(manifest, ['sidepanel.html'], browser)).not.toThrow();
        expect(() => verifyTranslationSidepanelManifest(manifest, [], browser)).toThrow('缺少');
        const wrongPermission = {...manifest, permissions: browser === 'Chrome' ? ['sidePanel', 'sidePanel'] : ['sidePanel']};
        expect(() => verifyTranslationSidepanelManifest(wrongPermission, ['sidepanel.html'], browser)).toThrow('权限');
        for (const web_accessible_resources of [['sidepanel.html'], [{resources: ['sidepanel.html'], matches: ['<all_urls>']}]]) {
            expect(() => verifyTranslationSidepanelManifest({...manifest, web_accessible_resources}, ['sidepanel.html'], browser)).toThrow('不得向网页公开');
        }
    });
    it('rejects a Chrome global default panel and Firefox installation-time opening', async () => {
        const {verifyTranslationSidepanelManifest} = await import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
        expect(() => verifyTranslationSidepanelManifest({permissions: ['sidePanel'], side_panel: {default_path: 'sidepanel.html'}}, ['sidepanel.html'], 'Chrome')).toThrow('全局默认面板');
        expect(() => verifyTranslationSidepanelManifest({sidebar_action: {default_panel: 'sidepanel.html', open_at_install: true}}, ['sidepanel.html'], 'Firefox')).toThrow('安装');
    });
});

describe('stable public content UI resources', () => {
    const uiFiles = [
        'icon/32.png', 'icon/48.png', 'icon/128.png',
        'content-scripts/content.css', 'content-scripts/neteaseMailFrame.css', 'content-scripts/supportedFrame.css',
    ];
    const generatedRules = () => [
        {resources: [...uiFiles.slice(0, 3), 'i18n/*.json'], matches: ['<all_urls>'], use_dynamic_url: true},
        {resources: [uiFiles[3]], matches: ['<all_urls>'], use_dynamic_url: true},
        {resources: [uiFiles[4]], matches: ['https://*.mail.163.com/*'], use_dynamic_url: true},
        {resources: [uiFiles[5]], matches: ['https://mail.qq.com/*', 'https://courses.edx.org/*'], use_dynamic_url: true},
        {resources: ['content-scripts/unrelated.css', 'private.js'], extension_ids: ['other-extension'], use_dynamic_url: true},
    ];

    it.each(['chrome', 'edge'])('%s 使用稳定 UI 地址，同时完整保留文件、站点、权限和其他资源规则', browser => {
        const env = {browser, manifestVersion: 3 as const};
        const manifest = {...createExtensionManifest(env), web_accessible_resources: generatedRules()};
        const before = structuredClone(manifest);
        configureStableContentUiResources(env, manifest);
        const rules = manifest.web_accessible_resources;
        for (const resource of uiFiles) {
            const rule = rules.find(rule => rule.resources.includes(resource))!;
            expect(rule.use_dynamic_url).toBe(false);
            const stylesScope = resource === uiFiles[5] ? ['https://courses.edx.org/*']
                : before.web_accessible_resources.find(rule => rule.resources.includes(resource))!.matches;
            expect(rule.matches).toEqual(stylesScope);
        }
        expect(rules.find(rule => rule.resources.includes('i18n/*.json'))).toEqual({
            resources: ['i18n/*.json'], matches: ['<all_urls>'], use_dynamic_url: true,
        });
        expect(rules.at(-1)).toEqual(before.web_accessible_resources.at(-1));
        expect(rules.flatMap(rule => rule.resources).sort()).toEqual(before.web_accessible_resources.flatMap(rule => rule.resources).sort());
        expect(manifest.permissions).toEqual(before.permissions);
        expect(manifest.host_permissions).toEqual(before.host_permissions);
        expect(manifest.content_security_policy).toEqual(before.content_security_policy);
        const once = structuredClone(rules);
        configureStableContentUiResources(env, manifest);
        expect(manifest.web_accessible_resources).toEqual(once);
    });

    it.each([
        {browser: 'firefox', manifestVersion: 2 as const},
        {browser: 'firefox', manifestVersion: 3 as const},
        {browser: 'safari', manifestVersion: 2 as const},
        {browser: 'chrome', manifestVersion: 2 as const},
    ])('保留其他目标 $browser MV$manifestVersion 的原资源规则', env => {
        const manifest = {web_accessible_resources: generatedRules()};
        const before = structuredClone(manifest);
        configureStableContentUiResources(env, manifest);
        expect(manifest).toEqual(before);
    });

    it('无资源及旧版字符串规则交由原清单验证器处理，不丢失或添加资源', () => {
        const missing: Pick<UserManifest, 'web_accessible_resources'> = {};
        configureStableContentUiResources({browser: 'chrome', manifestVersion: 3}, missing);
        expect(missing).toEqual({});
        const legacy = {web_accessible_resources: [...uiFiles]};
        configureStableContentUiResources({browser: 'chrome', manifestVersion: 3}, legacy);
        expect(legacy.web_accessible_resources).toEqual(uiFiles);
    });

    it('拆分包含 UI 资产的混组时保留 extension_ids，不把扩展专用访问改为网页访问', () => {
        const extensionIds = ['a'.repeat(32)];
        const manifest = {web_accessible_resources: [{
            resources: ['icon/128.png', 'i18n/*.json'], extension_ids: extensionIds, use_dynamic_url: true,
        }]};
        configureStableContentUiResources({browser: 'chrome', manifestVersion: 3}, manifest);
        expect(manifest.web_accessible_resources).toHaveLength(2);
        for (const rule of manifest.web_accessible_resources) {
            expect(rule.extension_ids).toEqual(extensionIds);
            expect(rule).not.toHaveProperty('matches');
        }
        expect(manifest.web_accessible_resources.map(rule => [rule.resources, rule.use_dynamic_url])).toEqual([
            [['icon/128.png'], false], [['i18n/*.json'], true],
        ]);
    });
    it('不把缺少 edX 匹配的共用 frame 样式扩大到 edX 网页', () => {
        const manifest = {web_accessible_resources: [{
            resources: [uiFiles[5], 'other.js'], matches: ['https://mail.qq.com/*'], use_dynamic_url: true,
        }]};
        configureStableContentUiResources({browser: 'chrome', manifestVersion: 3}, manifest);
        expect(manifest.web_accessible_resources).toEqual([
            {resources: ['other.js'], matches: ['https://mail.qq.com/*'], use_dynamic_url: true},
        ]);
    });
});

describe('frame UI CSS artifact contract', () => {
    type FrameFixture = {
        manifest: {
            manifest_version: 2 | 3;
            content_scripts: {matches: string[]; js: string[]; run_at: string; all_frames?: boolean;
                match_about_blank?: boolean; match_origin_as_fallback?: boolean; css?: string[]}[];
            web_accessible_resources: (string | {resources: string[]; matches?: string[];
                use_dynamic_url?: boolean; extension_ids?: string[]})[];
        };
        files: string[];
        scripts: Record<string, string>;
    };
    const neteaseMatches = ['https://*.mail.126.com/*', 'https://*.mail.163.com/*', 'https://*.mail.yeah.net/*'];
    const sharedMatches = ['https://*.hf.space/*', 'https://courses.edx.org/*', 'https://disqus.com/embed/comments/*',
        'https://mail.qq.com/cgi-bin/readmail*', 'https://www.kaggleusercontent.com/kf/*/__results__.html*',
        'https://www.youtube.com/live_chat*', 'https://www.youtube.com/live_chat_replay*'];
    const jsFile = (name: string) => `content-scripts/${name}.js`;
    const cssFile = (name: string) => `content-scripts/${name}.css`;

    async function verifier() {
        return import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
    }

    function fixture(version: 2 | 3 = 3): FrameFixture {
        const ui = ['content', 'neteaseMailFrame'];
        const esmEntries = ['content', 'supportedFrame', 'neteaseMailFrame', 'videoSubtitleFrame']
            .map(name => `content-scripts/chunks/${name}.esm.js`);
        const script = (name: string) => `/* WXT Shadow Root Reset */ async function a(){const z=q.runtime.getURL("/${cssFile(name)}");try{return await (await fetch(z)).text()}catch(e){console.warn(\`Failed to load styles @ \${z}\`,e);return ""}}`;
        return {
            manifest: {
                manifest_version: version,
                content_scripts: [
                    {matches: ['<all_urls>'], js: [jsFile('content')], run_at: 'document_start'},
                    {matches: [...neteaseMatches], js: [jsFile('neteaseMailFrame')], all_frames: true,
                        match_about_blank: true, run_at: 'document_end'},
                    {matches: [...sharedMatches], js: [jsFile('supportedFrame')], all_frames: true, run_at: 'document_end'},
                ],
                web_accessible_resources: version === 2
                    ? [...ui.map(cssFile), 'content-scripts/chunks/*.js', cssFile('supportedFrame')]
                    : [
                        ...ui.map(name => ({
                            resources: [cssFile(name)], matches: name === 'content' ? ['<all_urls>'] : [...neteaseMatches], use_dynamic_url: false,
                        })),
                        {resources: ['content-scripts/chunks/*.js'], matches: ['<all_urls>'], use_dynamic_url: false},
                        {resources: [cssFile('supportedFrame')], matches: ['https://courses.edx.org/*'], use_dynamic_url: false},
                    ],
            },
            files: [...ui.flatMap(name => [jsFile(name), cssFile(name)]), jsFile('supportedFrame'), cssFile('supportedFrame'), ...esmEntries],
            scripts: {
                ...Object.fromEntries(ui.map(name => [jsFile(name), script(name)])),
                [jsFile('supportedFrame')]: '(()=>{void import(browser.runtime.getURL("content-scripts/chunks/supportedFrame.esm.js"));})();',
                'content-scripts/chunks/content.esm.js': 'export async function __fluentReadBoot(){}',
                'content-scripts/chunks/neteaseMailFrame.esm.js': 'export async function __fluentReadBoot(){}',
                'content-scripts/chunks/videoSubtitleFrame.esm.js': 'export async function __fluentReadBoot(){}',
                'content-scripts/chunks/supportedFrame.esm.js': 'export async function __fluentReadBoot(){browser.runtime.getURL("icon/32.png");browser.runtime.getURL("content-scripts/supportedFrame.css");}',
            },
        };
    }

    it.each([['Chrome', 3], ['Edge', 3], ['Firefox', 2]] as const)('%s MV%s 保留顶层、网易邮箱和 edX 按需消费的 CSS', async (browser, version) => {
        const {verifyFrameUiStyles} = await verifier();
        const {manifest, files, scripts} = fixture(version);
        expect(() => verifyFrameUiStyles(manifest, files, scripts, browser)).not.toThrow();
    });

    it('零请求懒加载 CSS 模式校验分块自注册完整性并拒绝空键、重复键、空样式或残留静态资产', async () => {
        const {verifyFrameUiStyles} = await verifier();
        const makeLazyFixture = (version: 2 | 3 = 3): FrameFixture => {
            const base = fixture(version);
            base.files = base.files.filter(file => file !== cssFile('content') && file !== cssFile('neteaseMailFrame'));
            base.manifest.web_accessible_resources = base.manifest.web_accessible_resources.filter(rule =>
                typeof rule === 'string'
                    ? rule !== cssFile('content') && rule !== cssFile('neteaseMailFrame')
                    : !rule.resources?.includes(cssFile('content')) && !rule.resources?.includes(cssFile('neteaseMailFrame')),
            );
            const lazyLoader = '(()=>{/* WXT Shadow Root Reset */(globalThis.__FLUENTREAD_CONTENT_UI_CSS__??={}).x={reset:"/* WXT Shadow Root Reset */",loadCss:()=>Promise.resolve("")};})();';
            base.scripts[jsFile('content')] = lazyLoader;
            base.scripts[jsFile('neteaseMailFrame')] = lazyLoader;
            base.scripts['content-scripts/chunks/FloatingBall.js'] = 'export const a=1;\n;(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()).set("FloatingBall-abc.css",".fr-ball{color:red}");\n';
            return base;
        };

        const okChrome = makeLazyFixture(3);
        expect(() => verifyFrameUiStyles(okChrome.manifest, okChrome.files, okChrome.scripts, 'Chrome')).not.toThrow();
        const okFirefox = makeLazyFixture(2);
        expect(() => verifyFrameUiStyles(okFirefox.manifest, okFirefox.files, okFirefox.scripts, 'Firefox')).not.toThrow();

        const badCases: Array<(f: FrameFixture) => void> = [
            f => { f.files.push(cssFile('content')); },
            f => { f.manifest.web_accessible_resources.push({resources: [cssFile('content')], matches: ['<all_urls>'], use_dynamic_url: false}); },
            f => { f.scripts[jsFile('content')] += ';q.runtime.getURL("/content-scripts/content.css");'; },
            f => { f.scripts['content-scripts/chunks/FloatingBall.js'] = 'export const a=1;'; },
            f => { f.scripts['content-scripts/chunks/FloatingBall.js'] = ';(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()).set("",".fr-ball{color:red}");'; },
            f => { f.scripts['content-scripts/chunks/FloatingBall.js'] = ';(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()).set("FloatingBall-abc.css","   ");'; },
            f => { f.scripts['content-scripts/chunks/Other.js'] = ';(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()).set("FloatingBall-abc.css",".other{color:blue}");'; },
            f => { f.scripts['content-scripts/chunks/FloatingBall.js'] += ';const f="assets/cs-foo.css";'; },
            f => { f.scripts['content-scripts/chunks/FloatingBall.js'] = ';(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map()).set(bad,1);'; },
        ];
        for (const mutate of badCases) {
            const bad = makeLazyFixture(3);
            mutate(bad);
            expect(() => verifyFrameUiStyles(bad.manifest, bad.files, bad.scripts, 'Edge')).toThrow();
        }
    });

    it('不依赖压缩变量、引号或声明顺序，MV3 资源 scope 按集合比较', async () => {
        const {verifyFrameUiStyles} = await verifier();
        const {manifest, files, scripts} = fixture();
        manifest.content_scripts.reverse();
        for (const rule of manifest.web_accessible_resources) if (typeof rule !== 'string') rule.matches?.reverse();
        scripts[jsFile('content')] = scripts[jsFile('content')].replace('q.runtime.getURL("/content-scripts/content.css")',
            "anotherName.runtime.getURL ( 'content-scripts/content.css' )");
        scripts[jsFile('neteaseMailFrame')] = scripts[jsFile('neteaseMailFrame')].replace('q.runtime.getURL("/content-scripts/neteaseMailFrame.css")',
            'b.runtime.getURL(`/content-scripts/neteaseMailFrame.css`)');
        expect(() => verifyFrameUiStyles(manifest, files, scripts, 'Chrome')).not.toThrow();
    });

    it.each(['content', 'neteaseMailFrame'] as const)('%s 缺失 CSS、脚本或 JS 源码时拒绝', async name => {
        const {verifyFrameUiStyles} = await verifier();
        for (const absent of [cssFile(name), jsFile(name), 'source']) {
            const {manifest, files, scripts} = fixture();
            if (absent === 'source') delete scripts[jsFile(name)];
            else files.splice(files.indexOf(absent), 1);
            expect(() => verifyFrameUiStyles(manifest, files, scripts, 'Chrome')).toThrow();
        }
    });

    it.each(['content', 'neteaseMailFrame'] as const)('%s 不接受错误 URL、仅保留字符串或丢失 WXT 加载器', async name => {
        const {verifyFrameUiStyles} = await verifier();
        for (const edit of [
            (source: string) => source.replace(cssFile(name), cssFile('other-entry')),
            (source: string) => source.replace(`q.runtime.getURL("/${cssFile(name)}")`, `"/${cssFile(name)}"`),
            (source: string) => source.replace('WXT Shadow Root Reset', 'removed reset'),
            (source: string) => source.replace('Failed to load styles @', 'removed loader'),
            (source: string) => `${source};q.runtime.getURL("/content-scripts/extra.css")`,
        ]) {
            const {manifest, files, scripts} = fixture();
            scripts[jsFile(name)] = edit(scripts[jsFile(name)]);
            expect(() => verifyFrameUiStyles(manifest, files, scripts, 'Chrome')).toThrow(/加载器|CSS URL/u);
        }
    });

    it.each(['content', 'neteaseMailFrame'] as const)('%s 必须有唯一、稳定且精确 scope 的 MV3 WAR', async name => {
        const {verifyFrameUiStyles} = await verifier();
        const edits: ((rules: FrameFixture['manifest']['web_accessible_resources'], index: number) => void)[] = [
            (rules, index) => {rules.splice(index, 1);},
            (rules, index) => {rules.push(structuredClone(rules[index]));},
            (rules, index) => {const rule = rules[index]; if (typeof rule !== 'string') rule.use_dynamic_url = true;},
            (rules, index) => {const rule = rules[index]; if (typeof rule !== 'string') delete rule.use_dynamic_url;},
            (rules, index) => {const rule = rules[index]; if (typeof rule !== 'string') rule.matches = ['https://wrong.example/*'];},
            (rules, index) => {const rule = rules[index]; if (typeof rule !== 'string') rule.matches?.push('https://extra.example/*');},
            (rules, index) => {const rule = rules[index]; if (typeof rule !== 'string') rule.extension_ids = ['*'];},
            (rules, index) => {rules[index] = cssFile(name);},
        ];
        for (const edit of edits) {
            const {manifest, files, scripts} = fixture();
            edit(manifest.web_accessible_resources, name === 'content' ? 0 : 1);
            expect(() => verifyFrameUiStyles(manifest, files, scripts, 'Chrome')).toThrow(/公开一次|范围变化|稳定 URL/u);
        }
    });

    it('MV2 精确路径不能被缺失、重复、对象或通配符资源替代', async () => {
        const {verifyFrameUiStyles} = await verifier();
        for (const rules of [
            [cssFile('content'), 'content-scripts/chunks/*.js'],
            [cssFile('content'), cssFile('neteaseMailFrame'), cssFile('neteaseMailFrame'), 'content-scripts/chunks/*.js'],
            [cssFile('content'), {resources: [cssFile('neteaseMailFrame')]}, 'content-scripts/chunks/*.js'],
            [cssFile('content'), 'content-scripts/netease*.css', 'content-scripts/chunks/*.js'],
        ]) {
            const {manifest, files, scripts} = fixture(2);
            manifest.web_accessible_resources = rules;
            expect(() => verifyFrameUiStyles(manifest, files, scripts, 'Firefox')).toThrow();
        }
    });

    it('supported frame 只保留 edX 消费的样式，拒绝缺失资源、过宽的 WAR 或通用 Shadow CSS 加载器', async () => {
        const {verifyFrameUiStyles} = await verifier();
        const supportedEsm = 'content-scripts/chunks/supportedFrame.esm.js';
        const edits: ((value: FrameFixture) => void)[] = [
            value => {value.files.splice(value.files.indexOf(cssFile('supportedFrame')), 1);},
            value => {value.manifest.web_accessible_resources.pop();},
            value => {value.manifest.web_accessible_resources[value.manifest.web_accessible_resources.length - 1] = {resources: [cssFile('supportedFrame')], matches: [...sharedMatches], use_dynamic_url: false};},
            value => {value.manifest.web_accessible_resources.push({resources: [cssFile('supportedFrame')], matches: [...sharedMatches]});},
            value => {value.manifest.web_accessible_resources.push({resources: ['content-scripts/supported*.css'], matches: [...sharedMatches]});},
            value => {value.scripts[supportedEsm] = 'export async function __fluentReadBoot(){browser.runtime.getURL("icon/32.png");}';},
            value => {value.scripts[supportedEsm] += ';q.runtime.getURL("/content-scripts/other.css")';},
            value => {value.scripts[jsFile('supportedFrame')] += ';globalThis.__FLUENTREAD_SUPPORTED_FRAME_CSS_URL__="x";';},
            ...['WXT Shadow Root Reset', 'wxt-shadow-root-document-styles', 'Failed to load styles @'].map(marker =>
                (value: FrameFixture) => {value.scripts[supportedEsm] += JSON.stringify(marker);}),
            value => {delete value.scripts[jsFile('supportedFrame')];},
        ];
        for (const edit of edits) {
            const value = fixture(); edit(value);
            expect(() => verifyFrameUiStyles(value.manifest, value.files, value.scripts, 'Chrome')).toThrow(/共用子 frame/u);
        }
        const value = fixture(2);
        value.manifest.web_accessible_resources.push(cssFile('supportedFrame'));
        expect(() => verifyFrameUiStyles(value.manifest, value.files, value.scripts, 'Firefox')).toThrow(/共用子 frame/u);

        const dynamicChunk = 'content-scripts/chunks/courseCaptionFrame-0a7TUe5U.js';
        const dynamicOk = fixture();
        dynamicOk.files.push(dynamicChunk);
        dynamicOk.scripts[supportedEsm] = 'export async function __fluentReadBoot(){return import(`./courseCaptionFrame-0a7TUe5U.js`);}';
        dynamicOk.scripts[dynamicChunk] = 'export function startCourseCaptionFrameApp(){return browser.runtime.getURL(`content-scripts/supportedFrame.css`);}';
        expect(() => verifyFrameUiStyles(dynamicOk.manifest, dynamicOk.files, dynamicOk.scripts, 'Chrome')).not.toThrow();

        const dynamicEdits: ((entry: FrameFixture) => void)[] = [
            entry => {entry.files.splice(entry.files.indexOf(dynamicChunk), 1); delete entry.scripts[dynamicChunk];},
            entry => {entry.scripts[dynamicChunk] = 'export function startCourseCaptionFrameApp(){return browser.runtime.getURL(`icon/128.png`);}';},
            entry => {entry.scripts[dynamicChunk] += ';browser.runtime.getURL(`/content-scripts/other.css`);';},
            entry => {entry.scripts[dynamicChunk] += ';"Failed to load styles @";';},
        ];
        for (const edit of dynamicEdits) {
            const invalid = fixture();
            invalid.files.push(dynamicChunk);
            invalid.scripts[supportedEsm] = 'export async function __fluentReadBoot(){return import(`./courseCaptionFrame-0a7TUe5U.js`);}';
            invalid.scripts[dynamicChunk] = 'export function startCourseCaptionFrameApp(){return browser.runtime.getURL(`content-scripts/supportedFrame.css`);}';
            edit(invalid);
            expect(() => verifyFrameUiStyles(invalid.manifest, invalid.files, invalid.scripts, 'Chrome')).toThrow(/共用子 frame/u);
        }
    });

    it('共享内容脚本 chunks 必须声明稳定 WAR、保留 4 个 ESM 入口且不得包含 :html:wxt:', async () => {
        const {verifySharedContentScriptChunks} = await verifier();
        const edits: ((value: FrameFixture) => void)[] = [
            value => {value.manifest.web_accessible_resources.splice(2, 1);},
            value => {
                const rule = value.manifest.web_accessible_resources[2];
                if (typeof rule !== 'string') rule.use_dynamic_url = true;
            },
            value => {value.files.splice(value.files.indexOf('content-scripts/chunks/videoSubtitleFrame.esm.js'), 1);},
            value => {value.scripts['content-scripts/chunks/content.esm.js'] += 'const bad = "ext:html:wxt:content-script-started";';},
        ];
        for (const edit of edits) {
            const value = fixture(3); edit(value);
            expect(() => verifySharedContentScriptChunks(value.manifest, value.files, value.scripts, 'Chrome')).toThrow();
        }
        const mv2Missing = fixture(2);
        mv2Missing.manifest.web_accessible_resources = mv2Missing.manifest.web_accessible_resources.filter(r => r !== 'content-scripts/chunks/*.js');
        expect(() => verifySharedContentScriptChunks(mv2Missing.manifest, mv2Missing.files, mv2Missing.scripts, 'Firefox')).toThrow(/content-scripts\/chunks\/\*\.js/u);
    });

    it('保留旧入口范围门禁并拒绝 UI CSS 自动注入与来源回退', async () => {
        const {verifyFrameUiStyles} = await verifier();
        const edits: ((value: FrameFixture) => void)[] = [
            value => {value.manifest.content_scripts.push(structuredClone(value.manifest.content_scripts[2]));},
            value => {value.manifest.content_scripts[2].matches.push('https://extra.example/*');},
            value => {value.manifest.content_scripts[2].all_frames = false;},
            value => {value.manifest.content_scripts[2].match_about_blank = true;},
            value => {value.manifest.content_scripts[2].run_at = 'document_start';},
            value => {value.files.push('content-scripts/qqMailFrame.js');},
            value => {value.files.push('content-scripts/embeddedArticleFrame.css');},
            value => {value.manifest.content_scripts[1].match_about_blank = false;},
            value => {value.manifest.content_scripts[1].matches = ['<all_urls>'];},
            value => {value.manifest.content_scripts[1].run_at = 'document_start';},
            value => {value.manifest.content_scripts[0].all_frames = true;},
            ...[0, 1, 2].flatMap(index => [
                (value: FrameFixture) => {value.manifest.content_scripts[index].css = [cssFile('content')];},
                (value: FrameFixture) => {value.manifest.content_scripts[index].match_origin_as_fallback = true;},
            ]),
        ];
        for (const edit of edits) {
            const value = fixture(); edit(value);
            expect(() => verifyFrameUiStyles(value.manifest, value.files, value.scripts, 'Chrome')).toThrow();
        }
    });
});

describe('Safari unsigned delivery contract', () => {
    async function safariTools() {
        return import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/safari/package.mjs')).href);
    }

    function safariFixture() {
        const source = createExtensionManifest({browser: 'safari', manifestVersion: 2});
        return {...source, manifest_version: 2, version: '0.0.38',
            permissions: [...source.permissions!, ...source.host_permissions!],
            background: {page: 'safari-background.html', persistent: false},
            browser_action: {default_popup: 'popup.html'},
            content_scripts: [{matches: ['<all_urls>'], js: ['content.js']}],
        };
    }

    const backgroundPage = () => createSafariBackgroundPage({browser: 'safari', manifestVersion: 2})[0];
    const domPage = '<!doctype html><html><body><script type="module" src="/dom-runtime.js"></script></body></html>';
    function writeDomRuntime(directory: string) {
        writeFileSync(resolve(directory, 'offscreen.html'), domPage);
        writeFileSync(resolve(directory, 'dom-runtime.js'), 'sharedDomRuntime();');
        mkdirSync(resolve(directory, 'content-scripts/chunks'), {recursive: true});
        writeFileSync(resolve(directory, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){}');
        writeFileSync(resolve(directory, 'content-scripts/chunks/supportedFrame.esm.js'), 'export async function __fluentReadBoot(){browser.runtime.getURL("content-scripts/supportedFrame.css");}');
        writeFileSync(resolve(directory, 'content-scripts/chunks/neteaseMailFrame.esm.js'), 'export async function __fluentReadBoot(){}');
        writeFileSync(resolve(directory, 'content-scripts/chunks/videoSubtitleFrame.esm.js'), 'export async function __fluentReadBoot(){}');
    }

    type SafariTargetIdentity = {
        id: string;
        productType: string;
        configurationListId: string;
        configurations: {name: string; bundleId: string; sdk: string}[];
    };

    // Apple 工程的实际多行对象结构：target 顺序/名称不用于猜测配置身份。
    function bundleProject(platform: 'both' | 'ios' | 'macos') {
        let sequence = 0;
        const id = () => (++sequence).toString(16).toUpperCase().padStart(24, '0');
        const object = (key: string, type: string, body: string) => `\t\t${key} /* ${type} */ = {\n\t\t\tisa = ${type};\n${body}\t\t};`;
        const section = (type: string, entries: string[]) => `/* Begin ${type} section */\n${entries.join('\n')}\n/* End ${type} section */`;
        const configs: string[] = [], lists: string[] = [], targets: string[] = [], targetIds: string[] = [];
        const configurations = (sdk: string, bundleId: string) => {
            const listId = id();
            const ids = ['Debug', 'Release'].map(name => {
                const configId = id();
                configs.push(object(configId, 'XCBuildConfiguration', `\t\t\tbuildSettings = {\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${bundleId};\n\t\t\t\tSDKROOT = ${sdk};\n\t\t\t};\n\t\t\tname = ${name};\n`));
                return `\t\t\t\t${configId} /* ${name} */,`;
            });
            lists.push(object(listId, 'XCConfigurationList', `\t\t\tbuildConfigurations = (\n${ids.join('\n')}\n\t\t\t);\n`));
            return listId;
        };
        const projectId = id(), projectList = configurations(platform === 'macos' ? 'macosx' : 'iphoneos', 'org.example.FluentRead');
        for (const sdk of platform === 'both' ? ['macosx', 'iphoneos'] : [platform === 'ios' ? 'iphoneos' : 'macosx']) {
            for (const kind of ['app-extension', 'application']) {
                const targetId = id(), listId = configurations(sdk, `org.example.FluentRead${kind === 'app-extension' ? 'Development.Extension' : ''}`);
                targetIds.push(targetId);
                targets.push(object(targetId, 'PBXNativeTarget', `\t\t\tbuildConfigurationList = ${listId} /* configurations */;\n\t\t\tname = "${kind === 'application' ? 'Misleading Extension' : 'Misleading App'} ${sdk}";\n\t\t\tproductType = "com.apple.product-type.${kind}";\n`));
            }
        }
        const project = object(projectId, 'PBXProject', `\t\t\tbuildConfigurationList = ${projectList} /* configurations */;\n\t\t\ttargets = (\n${targetIds.map(key => `\t\t\t\t${key} /* target */,`).join('\n')}\n\t\t\t);\n`);
        return [section('PBXNativeTarget', targets), section('PBXProject', [project]), section('XCBuildConfiguration', configs), section('XCConfigurationList', lists)].join('\n\n');
    }

    function deploymentProject(platform: 'both' | 'ios' | 'macos') {
        return bundleProject(platform).replaceAll(/^(\t{4}SDKROOT = [^;]+;)$/gmu,
            '$1\n\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 26.0;\n\t\t\t\tMACOSX_DEPLOYMENT_TARGET = 14.0;');
    }

    function editDeploymentConfiguration(project: string, index: number, edit: (config: string) => string) {
        let current = 0;
        return project.replace(/^\t\t[A-F0-9]{24} \/\* XCBuildConfiguration \*\/ = \{\n[\s\S]*?^\t\t\};$/gmu,
            config => current++ === index ? edit(config) : config);
    }

    it.each(['both', 'ios', 'macos'] as const)('从 %s 最终 target 配置报告实际部署要求，单平台不虚报另一平台', async platform => {
        const {applyDeploymentTargets, applySafariBundleIdentifiers, verifySafariBundleIdentifiers, readSafariDeploymentRequirements} = await safariTools();
        const original = deploymentProject(platform).replaceAll('IPHONEOS_DEPLOYMENT_TARGET = 26.0;', 'IPHONEOS_DEPLOYMENT_TARGET = 15.0;')
            .replaceAll('MACOSX_DEPLOYMENT_TARGET = 14.0;', 'MACOSX_DEPLOYMENT_TARGET = 10.14;');
        const finalProject = applySafariBundleIdentifiers(applyDeploymentTargets(original, platform), 'org.test.Reader', platform);
        const report = readSafariDeploymentRequirements(finalProject, platform);
        expect(report.minimumOS).toEqual(platform === 'both' ? {ios: '26.0', macos: '14.0'} : platform === 'ios' ? {ios: '26.0'} : {macos: '14.0'});
        expect(report.targets).toHaveLength(platform === 'both' ? 4 : 2);
        for (const target of report.targets) {
            expect(target.configurations.map((config: {name: string}) => config.name)).toEqual(['Debug', 'Release']);
            for (const config of target.configurations) {
                expect(config.version).toBe(config.sdk === 'iphoneos' ? '26.0' : '14.0');
                expect(config.setting).toBe(config.sdk === 'iphoneos' ? 'IPHONEOS_DEPLOYMENT_TARGET' : 'MACOSX_DEPLOYMENT_TARGET');
                expect(config.source).toBe('target');
                expect(config.sourceConfigurationId).toBe(config.id);
            }
        }
        const identities: SafariTargetIdentity[] = verifySafariBundleIdentifiers(finalProject, 'org.test.Reader', platform);
        expect(identities.flatMap(target => target.configurations).every(config =>
            Object.keys(config).sort().join(',') === 'bundleId,id,name,sdk')).toBe(true);
    });

    it('较高版本及 minor/patch 按数字比较；每个平台聚合所有目标的 Debug/Release 实际值', async () => {
        const {applyDeploymentTargets, readSafariDeploymentRequirements} = await safariTools();
        let project = deploymentProject('both').replaceAll('IPHONEOS_DEPLOYMENT_TARGET = 26.0;', 'IPHONEOS_DEPLOYMENT_TARGET = 26.9.9;')
            .replaceAll('MACOSX_DEPLOYMENT_TARGET = 14.0;', 'MACOSX_DEPLOYMENT_TARGET = 15.2.3;');
        project = editDeploymentConfiguration(project, 9, config => config.replace('26.9.9;', '26.10.1;'));
        project = editDeploymentConfiguration(project, 2, config => config.replace('15.2.3;', '15.3.0;'));
        expect(applyDeploymentTargets(project, 'both')).toBe(project);
        const report = readSafariDeploymentRequirements(project, 'both');
        expect(report.minimumOS).toEqual({ios: '26.10.1', macos: '15.3.0'});
        expect(report.targets.flatMap((target: {configurations: {version: string}[]}) => target.configurations).map((config: {version: string}) => config.version))
            .toEqual(['15.3.0', '15.2.3', '15.2.3', '15.2.3', '26.9.9', '26.9.9', '26.9.9', '26.10.1']);
        expect(readSafariDeploymentRequirements(deploymentProject('ios').replaceAll('26.0;', '27.0.2;'), 'ios').minimumOS).toEqual({ios: '27.0.2'});
    });

    it('target 覆盖优先，缺省继承同名项目配置，不把项目较高值错误归给显式 target', async () => {
        const {readSafariDeploymentRequirements} = await safariTools();
        let project = editDeploymentConfiguration(deploymentProject('ios'), 0, config => config.replace('26.0;', '27.3;'));
        project = editDeploymentConfiguration(project, 1, config => config.replace('26.0;', '27.4;'));
        expect(readSafariDeploymentRequirements(project, 'ios').minimumOS).toEqual({ios: '26.0'});
        project = editDeploymentConfiguration(project, 2, config => config.replace('\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 26.0;\n', ''));
        project = editDeploymentConfiguration(project, 5, config => config.replace('26.0;', '28.1.2;'));
        const report = readSafariDeploymentRequirements(project, 'ios');
        expect(report.minimumOS).toEqual({ios: '28.1.2'});
        const inherited = report.targets[0].configurations[0];
        const projectDebugId = [...project.matchAll(/^\t\t([A-F0-9]{24}) \/\* XCBuildConfiguration \*\/ =/gmu)][0][1];
        expect(inherited).toMatchObject({name: 'Debug', sdk: 'iphoneos', version: '27.3', source: 'project', sourceConfigurationId: projectDebugId});
        expect(report.targets[0].configurations[1]).toMatchObject({name: 'Release', version: '26.0', source: 'target'});
        const sdkInherited = editDeploymentConfiguration(project, 2, config => config.replace('\t\t\t\tSDKROOT = iphoneos;\n', ''));
        expect(readSafariDeploymentRequirements(sdkInherited, 'ios')).toEqual(report);
    });

    it('部署要求缺失、重复、条件/外部覆盖、宏值或未知格式均停止，不猜政策 floor', async () => {
        const {readSafariDeploymentRequirements} = await safariTools();
        const source = deploymentProject('ios');
        const line = 'IPHONEOS_DEPLOYMENT_TARGET = 26.0;';
        const invalid = [
            source.replaceAll('\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 26.0;\n', ''),
            editDeploymentConfiguration(source, 2, config => config.replace(line, `${line}\n\t\t\t\t${line}`)),
            editDeploymentConfiguration(source, 0, config => config.replace(line, `${line}\n\t\t\t\t${line}`)),
            ...['"IPHONEOS_DEPLOYMENT_TARGET[sdk=iphoneos*]" = 27.0;', 'IPHONEOS_DEPLOYMENT_TARGET[sdk=iphoneos*] = 27.0;',
                '"IPHONEOS_DEPLOYMENT_TARGET" = 27.0;', 'IPHONEOS_DEPLOYMENT_TARGET = $(inherited);',
                'IPHONEOS_DEPLOYMENT_TARGET = "27.0";', 'IPHONEOS_DEPLOYMENT_TARGET = 26..1;',
                'IPHONEOS_DEPLOYMENT_TARGET = 26.0.1.2;', 'IPHONEOS_DEPLOYMENT_TARGET = 9007199254740992;']
                .map(value => editDeploymentConfiguration(source, 2, config => config.replace(line, value))),
            editDeploymentConfiguration(source, 0, config => config.replace(line, '"IPHONEOS_DEPLOYMENT_TARGET[sdk=iphoneos*]" = 29.0;')),
            editDeploymentConfiguration(source, 2, config => config.replace(line, `${line}\n\t\t\t\t"SDKROOT[sdk=iphoneos*]" = iphoneos;`)),
            ...['INFOPLIST_KEY_MinimumOSVersion', 'INFOPLIST_KEY_LSMinimumSystemVersion'].map(key =>
                editDeploymentConfiguration(source, 2, config => config.replace(line, `${line}\n\t\t\t\t${key} = 29.0;`))),
            source.replace('isa = XCBuildConfiguration;', 'isa = XCBuildConfiguration;\n\t\t\tbaseConfigurationReference = FFFFFFFFFFFFFFFFFFFFFFFF;'),
        ];
        for (const project of invalid) expect(() => readSafariDeploymentRequirements(project, 'ios')).toThrow();
    });

    it.each(['both', 'ios', 'macos'] as const)('按真实 target 配置关联修正 %s 的 App/Extension 身份，不全局替换并可重复校验', async platform => {
        const {applySafariBundleIdentifiers, verifySafariBundleIdentifiers} = await safariTools();
        const original = bundleProject(platform), requested = 'org.example.FluentReadDevelopment';
        expect(() => verifySafariBundleIdentifiers(original, requested, platform)).toThrow('实际 bundle identifier');
        const updated = applySafariBundleIdentifiers(original, requested, platform);
        const actual: SafariTargetIdentity[] = verifySafariBundleIdentifiers(updated, requested, platform);
        expect(actual).toHaveLength(platform === 'both' ? 4 : 2);
        expect(actual.flatMap(target => target.configurations)).toHaveLength(platform === 'both' ? 8 : 4);
        for (const target of actual) {
            expect(target.id).toMatch(/^[A-F0-9]{24}$/u);
            expect(target.configurationListId).toMatch(/^[A-F0-9]{24}$/u);
            const expected = `${requested}${target.productType.endsWith('app-extension') ? '.Extension' : ''}`;
            expect(target.configurations.map(config => config.name)).toEqual(['Debug', 'Release']);
            expect(target.configurations.every(config => config.bundleId === expected)).toBe(true);
            expect(target.configurations.every(config => !('start' in config) && !('length' in config))).toBe(true);
        }
        // 项目层两处同名默认值仍在；已正确的 Extension 配置不改，只有 App 的值改变。
        expect(updated.match(/PRODUCT_BUNDLE_IDENTIFIER = org\.example\.FluentRead;/gu)).toHaveLength(2);
        expect(updated.replaceAll(`${requested};`, 'org.example.FluentRead;')).toBe(original);
        expect(applySafariBundleIdentifiers(updated, requested, platform)).toBe(updated);
        expect(() => verifySafariBundleIdentifiers(updated.replace(`${requested};`, 'org.example.Other;'), requested, platform)).toThrow('实际 bundle identifier');
    });

    it('单平台继承项目 SDK，支持字面值引号；错平台和无效请求身份在写入前失败', async () => {
        const {applySafariBundleIdentifiers, verifySafariBundleIdentifiers} = await safariTools();
        const original = bundleProject('ios');
        const configs = [...original.matchAll(/^\t{4}SDKROOT = iphoneos;\n/gmu)];
        let inherited = original;
        for (const match of configs.slice(2).reverse()) inherited = inherited.slice(0, match.index) + inherited.slice(match.index! + match[0].length);
        inherited = inherited.replaceAll('PRODUCT_BUNDLE_IDENTIFIER = org.example.FluentRead;', 'PRODUCT_BUNDLE_IDENTIFIER = "org.example.FluentRead";');
        const updated = applySafariBundleIdentifiers(inherited, 'org.test.Reader', 'ios');
        const actual: SafariTargetIdentity[] = verifySafariBundleIdentifiers(updated, 'org.test.Reader', 'ios');
        expect(actual.every(target => target.configurations.every(config => config.sdk === 'iphoneos'))).toBe(true);
        for (const platform of ['both', 'macos', 'unknown']) expect(() => applySafariBundleIdentifiers(original, 'org.test.Reader', platform)).toThrow();
        for (const bundleId of ['', 'org.bad;VALUE', '$(PRODUCT_NAME)', undefined]) expect(() => applySafariBundleIdentifiers(original, bundleId, 'ios')).toThrow('bundle-id');
    });

    it('拒绝未知、缺失、重复、共享及混淆的 native target/config 结构，不在部分图上写身份', async () => {
        const {applySafariBundleIdentifiers} = await safariTools();
        const source = bundleProject('ios');
        const targetIds = [...source.matchAll(/^\t\t([A-F0-9]{24}) \/\* PBXNativeTarget \*\/ =/gmu)].map(match => match[1]);
        const targetLists = [...source.matchAll(/^\t{3}buildConfigurationList = ([A-F0-9]{24}) \/\* configurations \*\/;/gmu)].slice(0, 2).map(match => match[1]);
        const configIds = [...source.matchAll(/^\t\t([A-F0-9]{24}) \/\* XCBuildConfiguration \*\/ =/gmu)].map(match => match[1]);
        const appBundleLine = 'PRODUCT_BUNDLE_IDENTIFIER = org.example.FluentRead;';
        const appOffset = source.lastIndexOf(appBundleLine);
        const editApp = (replacement: string) => source.slice(0, appOffset) + replacement + source.slice(appOffset + appBundleLine.length);
        const invalid = [
            source.replace('/* Begin PBXNativeTarget section */', '/* Unknown section */'),
            `${source}\n/* Begin XCBuildConfiguration section */`,
            source.replace('com.apple.product-type.application', 'com.apple.product-type.framework'),
            source.replace(targetLists[0], 'FFFFFFFFFFFFFFFFFFFFFFFF'),
            source.replaceAll(targetLists[1], targetLists[0]),
            source.replace(`${targetIds[1]} /* target */,`, `${targetIds[0]} /* target */,`),
            source.replace(`${targetIds[0]} /* target */,`, 'FFFFFFFFFFFFFFFFFFFFFFFF /* target */,'),
            source.replace(`${configIds[2]} /* Debug */,`, `${configIds[0]} /* Debug */,`),
            source.replace(`${configIds[2]} /* Debug */,`, 'FFFFFFFFFFFFFFFFFFFFFFFF /* Debug */,'),
            source.replace(`${configIds[2]} /* Debug */,`, `${configIds[3]} /* Release */,`),
            source.replace('name = Release;', 'name = Unknown;'),
            source.replace(/\n\t{2}[A-F0-9]{24} \/\* PBXNativeTarget \*\/ = \{[\s\S]*?\n\t{2}\};/u, ''),
            editApp(''),
            editApp(`${appBundleLine}\n\t\t\t\t${appBundleLine}`),
            editApp('PRODUCT_BUNDLE_IDENTIFIER = "$(inherited)";'),
            editApp(`${appBundleLine}\n\t\t\t\t"PRODUCT_BUNDLE_IDENTIFIER[sdk=iphoneos*]" = org.bad.Override;`),
            editApp(`${appBundleLine}\n\t\t\t\tINFOPLIST_KEY_CFBundleIdentifier = org.bad.Override;`),
            source.replace('isa = XCBuildConfiguration;', 'isa = XCBuildConfiguration;\n\t\t\tbaseConfigurationReference = FFFFFFFFFFFFFFFFFFFFFFFF;'),
            source.replaceAll('SDKROOT = iphoneos;', 'SDKROOT = macosx;'),
            source.replace('/* PBXNativeTarget */ = {', '/* PBXNativeTarget */ = {\n\t\t\tname = Duplicate;'),
        ];
        for (const project of invalid) expect(() => applySafariBundleIdentifiers(project, 'org.test.Reader', 'ios')).toThrow();
    });

    it('只在 Safari MV2 的 WXT 后处理生成显式 UTF-8 页，保持原脚本及非持久生命周期', () => {
        const manifest: Parameters<typeof configureSafariBackgroundPage>[1] = {background: {scripts: ['background.js'], persistent: false}};
        configureSafariBackgroundPage({browser: 'safari', manifestVersion: 2}, manifest);
        expect(manifest.background).toEqual({page: 'safari-background.html', persistent: false});
        expect(backgroundPage()).toEqual({relativeDest: 'safari-background.html', contents: expect.stringMatching(/^<!doctype html>\n<html>\n<head><meta charset="utf-8">/u)});
        for (const env of [{browser: 'chrome', manifestVersion: 3}, {browser: 'firefox', manifestVersion: 2}, {browser: 'safari', manifestVersion: 3}] as const) {
            const untouched = {background: {scripts: ['original.js'], persistent: true}};
            configureSafariBackgroundPage(env, untouched);
            expect(untouched.background).toEqual({scripts: ['original.js'], persistent: true});
            expect(createSafariBackgroundPage(env)).toEqual([]);
        }
        for (const background of [undefined, {}, {scripts: ['renamed.js'], persistent: false}, {scripts: ['background.js', 'extra.js'], persistent: false},
            {scripts: ['background.js'], persistent: true}, {scripts: ['background.js'], persistent: false, page: 'other.html'},
            {scripts: ['background.js'], persistent: false, service_worker: 'worker.js'}]) {
            expect(() => configureSafariBackgroundPage({browser: 'safari', manifestVersion: 2}, {background})).toThrow('入口已变化');
        }
    });

    it('Safari 使用独立版本门槛及能力权限，保留共享网页业务入口', async () => {
        const {verifySafariManifest} = await safariTools();
        const manifest = safariFixture();
        expect(verifySafariManifest(manifest)).toBe(manifest);
        expect(manifest.browser_specific_settings).toEqual({safari: {strict_min_version: '26.0'}});
        expect(manifest.web_accessible_resources).toEqual(expect.arrayContaining([
            expect.objectContaining({resources: ['popup.html']}),
        ]));
        expect(JSON.stringify(manifest.web_accessible_resources)).not.toContain('use_dynamic_url');
        for (const invalid of [
            {...manifest, manifest_version: 3},
            {...manifest, background: {scripts: ['background.js'], persistent: true}},
            {...manifest, background: {scripts: ['background.js'], persistent: false}},
            {...manifest, background: {page: '../safari-background.html', persistent: false}},
            {...manifest, background: {page: 'safari-background.html', scripts: ['background.js'], persistent: false}},
            {...manifest, background: {page: 'safari-background.html', service_worker: 'background.js', persistent: false}},
            {...manifest, permissions: [...manifest.permissions, 'offscreen']},
            {...manifest, permissions: [...manifest.permissions, 'identity']},
            {...manifest, permissions: ['storage']},
            {...manifest, browser_specific_settings: {safari: {strict_min_version: '15.0'}}},
            {...manifest, key: 'chromium-id'},
            {...manifest, content_scripts: []},
            {...manifest, web_accessible_resources: ['popup.html']},
            {...manifest, browser_action: undefined},
        ]) expect(() => verifySafariManifest(invalid)).toThrow();
        expect(readFileSync(resolve(PROJECT_ROOT, 'entrypoints/background.ts'), 'utf8')).toContain('safari: false');
    });

    it('只在 Safari MV2 声明免费池单一目录的十八个精确 optional permissions，required 网页权限不扩大', async () => {
        const {verifySafariManifest} = await safariTools();
        const source = createExtensionManifest({browser: 'safari', manifestVersion: 2});
        const expected = Object.values(FREE_PROVIDER_ORIGINS).flat();
        expect(source.optional_permissions).toEqual(expected);
        expect(expected).toHaveLength(26); expect(new Set(expected).size).toBe(26);
        expect(expected.every(origin => /^https:\/\/[a-z0-9.-]+\/\*$/u.test(origin))).toBe(true);
        expect(source.optional_host_permissions).toBeUndefined();
        expect(verifySafariManifest({...safariFixture(), optional_permissions: [...expected].reverse()})).toBeTruthy();
        for (const env of [{browser: 'chrome', manifestVersion: 3}, {browser: 'chrome', manifestVersion: 2},
            {browser: 'edge', manifestVersion: 3}, {browser: 'firefox', manifestVersion: 2}, {browser: 'firefox', manifestVersion: 3},
            {browser: 'safari', manifestVersion: 3}] as const) {
            const manifest = createExtensionManifest(env);
            expect(manifest.optional_permissions).toEqual(env.browser === 'firefox' ? ['downloads'] : undefined);
            expect(manifest.permissions).not.toContain('downloads'); expect(manifest.optional_host_permissions).toBeUndefined();
            expect(manifest.host_permissions).toEqual(['<all_urls>']);
        }
        expect(source.host_permissions).toEqual(['<all_urls>']);
        expect(source.host_permissions!.some(host => expected.includes(host))).toBe(false);
    });

    it('Safari verifier 拒绝缺域、额外宽域、重复项和 MV3 optional_host_permissions 错字段', async () => {
        const {verifySafariManifest} = await safariTools();
        const manifest = safariFixture(); const exact = [...manifest.optional_permissions!];
        for (const optional_permissions of [undefined, [], 'https://edge.microsoft.com/*', exact.slice(1),
            ['<all_urls>'], ['https://*/*'], [...exact, '<all_urls>'], [...exact, 'https://*.google.com/*'],
            [...exact.slice(1), exact[1]], [...exact.slice(1), 'http://edge.microsoft.com/*'],
            [...exact.slice(1), 'https://unrelated.example/*']]) {
            expect(() => verifySafariManifest({...manifest, optional_permissions})).toThrow('精确域集合');
        }
        for (const optional_host_permissions of [[], exact]) {
            expect(() => verifySafariManifest({...manifest, optional_host_permissions})).toThrow('optional_host_permissions');
        }
    });

    it('打包新旧工具回退可用，生成参数始终复制资源且不打开、覆盖或签名', async () => {
        const {findPackager, packagingArguments, applyDeploymentTargets} = await safariTools();
        const probe = vi.fn((_command, args) => args[1] === 'safari-web-extension-packager'
            ? {status: 1, stdout: ''} : {status: 0, stdout: '/Xcode/safari-web-extension-converter\n'});
        expect(findPackager(probe, {})).toEqual({name: 'safari-web-extension-converter', executable: '/Xcode/safari-web-extension-converter'});
        expect(probe).toHaveBeenCalledTimes(2);
        expect(() => findPackager(() => ({status: 1}), {})).toThrow('Xcode');
        const config = {extension: '/build/safari-mv2', projectLocation: '/output/FluentRead', bundleId: 'org.example.FluentRead', platform: 'both'};
        const args = packagingArguments(config);
        expect(args).toEqual([config.extension, '--project-location', config.projectLocation, '--app-name', 'FluentRead', '--bundle-identifier', config.bundleId,
            '--swift', '--copy-resources', '--no-open', '--no-prompt']);
        expect(packagingArguments({...config, platform: 'ios'})).toContain('--ios-only');
        expect(packagingArguments({...config, platform: 'macos'})).toContain('--macos-only');
        expect(() => packagingArguments({...config, bundleId: ''})).toThrow('bundle-id');
        expect(() => packagingArguments({...config, platform: 'windows'})).toThrow('platform');
        expect(applyDeploymentTargets('IPHONEOS_DEPLOYMENT_TARGET = 15.0;\nMACOSX_DEPLOYMENT_TARGET = 10.14;', 'both'))
            .toBe('IPHONEOS_DEPLOYMENT_TARGET = 26.0;\nMACOSX_DEPLOYMENT_TARGET = 14.0;');
        expect(applyDeploymentTargets('IPHONEOS_DEPLOYMENT_TARGET = 27.0;', 'ios')).toContain('27.0');
        expect(applyDeploymentTargets('MACOSX_DEPLOYMENT_TARGET = 15.0;', 'macos')).toContain('15.0');
        expect(() => applyDeploymentTargets('unknown template', 'both')).toThrow('deployment target');
    });

    it('CLI 目录预检拒绝双向嵌套、相同路径与已有输出；相邻目录不误判且不修改输入', async () => {
        const {validatePackagingDirectories} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-preflight-'));
        const source = resolve(directory, 'source');
        mkdirSync(source); writeFileSync(resolve(source, 'sentinel.txt'), 'input stays unchanged');
        const existing = resolve(directory, 'existing'); mkdirSync(existing);
        const target = resolve(directory, 'output'), sibling = resolve(directory, 'source-copy');
        try {
            for (const output of [source, resolve(source, 'new-wrapper'), directory,
                resolve(source, 'nested/../normalized-wrapper')]) {
                expect(() => validatePackagingDirectories(source, output)).toThrow('不能相同或互相包含');
            }
            expect(() => validatePackagingDirectories(source, existing)).toThrow('目标已存在');
            expect(() => validatePackagingDirectories(source, target)).not.toThrow();
            expect(() => validatePackagingDirectories(source, sibling)).not.toThrow();
            expect(existsSync(target)).toBe(false); expect(existsSync(sibling)).toBe(false);
            expect(readdirSync(source)).toEqual(['sentinel.txt']);
            expect(readFileSync(resolve(source, 'sentinel.txt'), 'utf8')).toBe('input stays unchanged');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('CLI 目录预检解析源与输出祖先的真实路径，拒绝符号链接嵌套及不可解析路径', async () => {
        const {validatePackagingDirectories} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-physical-path-'));
        const source = resolve(directory, 'source'), sourceAlias = resolve(directory, 'source-alias');
        const parentAlias = resolve(directory, 'parent-alias'), dangling = resolve(directory, 'dangling');
        mkdirSync(source);writeFileSync(resolve(source, 'sentinel.txt'), 'input stays unchanged');
        symlinkSync(source, sourceAlias, 'dir');symlinkSync(directory, parentAlias, 'dir');
        symlinkSync(resolve(directory, 'missing'), dangling, 'dir');
        try {
            for (const [input, output] of [
                [sourceAlias, resolve(source, 'new/wrapper')],
                [source, resolve(sourceAlias, 'new/wrapper')],
                [source, resolve(parentAlias, 'source/new/wrapper')],
                [sourceAlias, parentAlias],
                [source, sourceAlias],
            ]) expect(() => validatePackagingDirectories(input, output)).toThrow('不能相同或互相包含');
            for (const [input, output] of [
                [dangling, resolve(directory, 'output')],
                [source, dangling],
                [source, resolve(dangling, 'new/wrapper')],
                [source, resolve(source, 'sentinel.txt/wrapper')],
            ]) expect(() => validatePackagingDirectories(input, output)).toThrow();
            const allowed = resolve(parentAlias, 'source-copy/new/wrapper');
            expect(() => validatePackagingDirectories(sourceAlias, allowed)).not.toThrow();
            expect(existsSync(allowed)).toBe(false);
            expect(readdirSync(source)).toEqual(['sentinel.txt']);
            expect(readFileSync(resolve(source, 'sentinel.txt'), 'utf8')).toBe('input stays unchanged');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('CLI 目录预检按真实对象拒绝双向大小写别名嵌套，大小写敏感卷仍允许独立相邻目录', async () => {
        const {validatePackagingDirectories} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-case-identity-'));
        const source = resolve(directory, 'source'), caseAlias = resolve(directory, 'SOURCE');
        const identity = (file: string) => {
            const info = statSync(file, {bigint: true});
            return {dev: info.dev, ino: info.ino};
        };
        mkdirSync(resolve(source, 'nested'), {recursive: true});
        writeFileSync(resolve(source, 'sentinel.txt'), 'input stays unchanged');
        try {
            if (existsSync(caseAlias)) {
                // 在实际大小写不敏感卷上验证别名身份，不用平台名推断文件系统行为。
                expect(identity(caseAlias)).toEqual(identity(source));
                for (const [input, output] of [
                    [source, resolve(caseAlias, 'new/wrapper')],
                    [caseAlias, resolve(source, 'new/wrapper')],
                    [resolve(source, 'nested'), caseAlias],
                    [resolve(caseAlias, 'nested'), source],
                    [source, caseAlias],
                    [caseAlias, source],
                ]) expect(() => validatePackagingDirectories(input, output)).toThrow('不能相同或互相包含');
            } else {
                // 大小写敏感卷实际执行不同目录的允许断言，不跳过测试或强制转小写。
                expect(() => statSync(caseAlias)).toThrow(expect.objectContaining({code: 'ENOENT'}));
                expect(() => validatePackagingDirectories(source, resolve(caseAlias, 'new/wrapper'))).not.toThrow();
                expect(existsSync(caseAlias)).toBe(false);
                mkdirSync(caseAlias);
                expect(identity(caseAlias)).not.toEqual(identity(source));
                expect(() => validatePackagingDirectories(source, resolve(caseAlias, 'new/wrapper'))).not.toThrow();
                expect(() => validatePackagingDirectories(caseAlias, resolve(source, 'new/wrapper'))).not.toThrow();
                expect(readdirSync(caseAlias)).toEqual([]);
            }
            const sibling = resolve(directory, 'source-copy/new/wrapper');
            expect(() => validatePackagingDirectories(source, sibling)).not.toThrow();
            expect(existsSync(sibling)).toBe(false);
            expect(readdirSync(source).sort()).toEqual(['nested', 'sentinel.txt']);
            expect(readFileSync(resolve(source, 'sentinel.txt'), 'utf8')).toBe('input stays unchanged');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('检查最终文件，要求 Safari 后台 DOM 页面及其包内模块，拒绝错放的浏览器后台和缺失引用', async () => {
        const {verifySafariBuild} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-contract-'));
        try {
            writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(safariFixture()));
            writeFileSync(resolve(directory, backgroundPage().relativeDest), backgroundPage().contents);
            writeFileSync(resolve(directory, 'background.js'), '__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__');
            writeFileSync(resolve(directory, 'popup.html'), '<html></html>');
            writeFileSync(resolve(directory, 'content.js'), 'sharedContent();');
            writeDomRuntime(directory);
            const verified = await verifySafariBuild(directory);
            expect(verified).toEqual(expect.objectContaining({extension: directory, version: '0.0.38', checkedReferences: 10, artifactCount: 11}));
            writeFileSync(resolve(directory, 'content-scripts/chunks/content.esm.js'), 'const stripped=true;');
            await expect(verifySafariBuild(directory)).rejects.toThrow('__fluentReadBoot');
            writeFileSync(resolve(directory, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){return ":html:wxt:content-script-started";}');
            await expect(verifySafariBuild(directory)).rejects.toThrow(':html:wxt:');
            writeDomRuntime(directory);
            writeFileSync(resolve(directory, 'content-scripts/chunks/supportedFrame.esm.js'), 'export async function __fluentReadBoot(){}');
            await expect(verifySafariBuild(directory)).rejects.toThrow('supportedFrame.css');
            const safariDynamicChunk = resolve(directory, 'content-scripts/chunks/courseCaptionFrame-0a7TUe5U.js');
            writeFileSync(resolve(directory, 'content-scripts/chunks/supportedFrame.esm.js'), 'export async function __fluentReadBoot(){return import(`./courseCaptionFrame-0a7TUe5U.js`);}');
            writeFileSync(safariDynamicChunk, 'export function startCourseCaptionFrameApp(){return browser.runtime.getURL(`content-scripts/supportedFrame.css`);}');
            await expect(verifySafariBuild(directory)).resolves.toEqual(expect.objectContaining({extension: directory, version: '0.0.38'}));
            writeFileSync(safariDynamicChunk, 'export function startCourseCaptionFrameApp(){}');
            await expect(verifySafariBuild(directory)).rejects.toThrow('supportedFrame.css');
            rmSync(safariDynamicChunk);
            writeDomRuntime(directory);
            rmSync(resolve(directory, 'content-scripts/chunks/videoSubtitleFrame.esm.js'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
            writeDomRuntime(directory);
            writeFileSync(resolve(directory, 'content.js'), 'changedSharedContent();');
            const changed = await verifySafariBuild(directory);
            expect(changed.manifestSha256).toBe(verified.manifestSha256);
            expect(changed.buildSha256).not.toBe(verified.buildSha256);
            writeFileSync(resolve(directory, 'background.js'), '__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:chrome:mv3__');
            await expect(verifySafariBuild(directory)).rejects.toThrow('能力标记');
            writeFileSync(resolve(directory, 'background.js'), '__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__');
            rmSync(resolve(directory, 'offscreen.html'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
            writeDomRuntime(directory);
            rmSync(resolve(directory, 'dom-runtime.js'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
            writeDomRuntime(directory);
            for (const invalid of [
                domPage.replace('type="module"', ''),
                domPage.replace('</script>', 'inlineRuntime();</script>'),
                domPage.replace('</body>', '<script type="module" src="/dom-runtime.js"></script></body>'),
                domPage.replace('src="/dom-runtime.js"', ''),
            ]) {
                writeFileSync(resolve(directory, 'offscreen.html'), invalid);
                await expect(verifySafariBuild(directory)).rejects.toThrow('DOM 页面');
            }
            for (const source of ['https://example.invalid/dom-runtime.js', '../dom-runtime.js', '//example.invalid/dom-runtime.js']) {
                writeFileSync(resolve(directory, 'offscreen.html'), domPage.replace('/dom-runtime.js', source));
                await expect(verifySafariBuild(directory)).rejects.toThrow('包内相对路径');
            }
            writeDomRuntime(directory);
            rmSync(resolve(directory, 'content.js'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('拒绝后台页编码漂移、内联或远程脚本、缺失脚本及包内引用逃逸', async () => {
        const {verifySafariBuild} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-utf8-'));
        const page = backgroundPage();
        const reset = () => {
            writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(safariFixture()));
            writeFileSync(resolve(directory, page.relativeDest), page.contents);
            writeFileSync(resolve(directory, 'background.js'), '__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:safari:mv2__');
            writeFileSync(resolve(directory, 'popup.html'), '<html></html>');
            writeFileSync(resolve(directory, 'content.js'), 'sharedContent();');
            writeDomRuntime(directory);
        };
        try {
            reset();
            for (const invalid of [
                page.contents.replace('<meta charset="utf-8">', ''),
                page.contents.replace('utf-8', 'gb18030'),
                page.contents.replace('./background.js', 'https://example.invalid/background.js'),
                page.contents.replace('./background.js', '../background.js'),
                page.contents.replace('./background.js', './%2e%2e/background.js'),
                page.contents.replace('./background.js', './background.js?charset=gb18030'),
                page.contents.replace('</head>', '<base href="https://example.invalid/"></head>'),
                page.contents.replace('</script>', 'globalThis.inline = true;</script>'),
                page.contents.replace('</body>', '<script src="./background.js"></script></body>'),
                page.contents.replace('<!doctype html>', '<!-- <meta charset="utf-8"> --><!doctype html>'),
                Buffer.from([0xff, 0xfe, 0x3c, 0x00]),
            ]) {
                writeFileSync(resolve(directory, page.relativeDest), invalid);
                await expect(verifySafariBuild(directory)).rejects.toThrow();
            }
            reset();
            writeFileSync(resolve(directory, 'background.js'), Buffer.from([0xff, 0xfe]));
            await expect(verifySafariBuild(directory)).rejects.toThrow();
            reset();
            rmSync(resolve(directory, 'background.js'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
            reset();
            rmSync(resolve(directory, page.relativeDest));
            await expect(verifySafariBuild(directory)).rejects.toThrow('ENOENT');
            for (const invalid of ['../outside.js', '/outside.js', 'https://example.invalid/a.js', 'assets/../content.js', 'assets\\content.js', '%2e%2e/outside.js', 'content.js?x=1', '']) {
                reset();
                const manifest = safariFixture();
                manifest.content_scripts[0].js = [invalid];
                writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(manifest));
                await expect(verifySafariBuild(directory)).rejects.toThrow('包内相对路径');
            }
            reset();
            rmSync(resolve(directory, 'background.js'));
            symlinkSync(resolve(directory, 'content.js'), resolve(directory, 'background.js'));
            await expect(verifySafariBuild(directory)).rejects.toThrow('符号链接');
            rmSync(resolve(directory, 'background.js'));
            reset();
            symlinkSync(directory, resolve(directory, 'linked-assets'));
            const manifest = safariFixture();
            manifest.content_scripts[0].js = ['linked-assets/content.js'];
            writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(manifest));
            await expect(verifySafariBuild(directory)).rejects.toThrow('符号链接');

            // 校验 content-scripts/content.js 的 Safari 离页/重试守卫与 content.esm.js 的 runtime 重试加载器
            rmSync(resolve(directory, 'linked-assets'), {force: true});
            reset();
            const modernManifest = safariFixture();
            modernManifest.content_scripts[0].js = ['content-scripts/content.js'];
            writeFileSync(resolve(directory, 'manifest.json'), JSON.stringify(modernManifest));
            writeFileSync(resolve(directory, 'content-scripts/content.js'), 'void import(u);');
            await expect(verifySafariBuild(directory)).rejects.toThrow('离页保护');

            writeFileSync(resolve(directory, 'content-scripts/content.js'), 'addEventListener("pagehide",()=>{});fr_retry=1;');
            writeFileSync(resolve(directory, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){return import("./runtime-abc123.js");}');
            await expect(verifySafariBuild(directory)).rejects.toThrow('__FLUENTREAD_IMPORT_CONTENT_RUNTIME__');

            writeFileSync(
                resolve(directory, 'content-scripts/chunks/content.esm.js'),
                'export async function __fluentReadBoot(){return import("./runtime-abc123.js");};globalThis.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__=(q)=>import("./runtime-abc123.js"+q);',
            );
            await expect(verifySafariBuild(directory)).resolves.toMatchObject({version: modernManifest.version});
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('新包装验证 Apple 容器布局后复制本地指引，不写入扩展资源或遗留示例身份', async () => {
        const {applyContainerGuide} = await safariTools();
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-safari-guide-'));
        try {
            const app = resolve(directory, 'Shared (App)');
            mkdirSync(resolve(app, 'Resources/Base.lproj'), {recursive: true});
            mkdirSync(resolve(directory, 'Shared (Extension)/Resources'), {recursive: true});
            writeFileSync(resolve(app, 'ViewController.swift'), 'class ViewController: NSObject {}');
            writeFileSync(resolve(app, 'Resources/Base.lproj/Main.html'), '<html></html>');
            writeFileSync(resolve(app, 'Resources/Style.css'), ':root {}');
            writeFileSync(resolve(app, 'Resources/Script.js'), 'unknown template');
            mkdirSync(resolve(directory, 'iOS (App)'));
            writeFileSync(resolve(directory, 'iOS (App)/Info.plist'), '<plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>26.2</string><key>UIApplicationSceneManifest</key><dict></dict></dict></plist>');
            mkdirSync(resolve(directory, 'macOS (App)'));
            writeFileSync(resolve(directory, 'macOS (App)/Info.plist'), '<plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>26.2</string></dict></plist>');
            const project = resolve(directory, 'FluentRead.xcodeproj');
            await expect(applyContainerGuide(project, 'org.test.Reader')).rejects.toThrow('模板布局');
            expect(readFileSync(resolve(app, 'ViewController.swift'), 'utf8')).toBe('class ViewController: NSObject {}');
            writeFileSync(resolve(app, 'Resources/Script.js'), 'function show() {}');
            const report = await applyContainerGuide(project, 'org.test.Reader');
            expect(report.files).toHaveLength(5);
            expect(report.iosSettingsMinimum).toBe('26.2');
            const swift = readFileSync(resolve(app, 'ViewController.swift'), 'utf8');
            expect(swift).toContain('"org.test.Reader.Extension"');
            expect(swift).toContain('#available(iOS 26.2, *)');
            expect(swift).toContain('SFSafariSettings.openExtensionsSettings');
            expect(swift).toContain('SFSafariApplication.showPreferencesForExtension');
            expect(swift).toContain('Locale.preferredLanguages');
            expect(swift).toContain('private weak var delegate: WKScriptMessageHandler?');
            expect(swift).toContain('userContentController.add(WeakScriptMessageHandler(self), name: "controller")');
            expect(swift).not.toContain('userContentController.add(self,');
            expect(swift).toMatch(/deinit\s*\{\s*webView\?\.configuration\.userContentController\.removeScriptMessageHandler\(forName: "controller"\)/u);
            expect(swift).toContain('#if targetEnvironment(simulator)');
            expect(swift).toContain('canOpen = extensionSettingsIdentifier != nil');
            expect(swift).toContain('forInfoDictionaryKey: "FluentReadDevelopmentTeam"');
            expect(swift).toContain('return "\\(extensionBundleIdentifier) (\\(team))"');
            expect(readFileSync(resolve(directory, 'iOS (App)/Info.plist'), 'utf8')).toContain('<string>$(DEVELOPMENT_TEAM)</string>');
            expect(report.iosSettingsPolicy).toContain('manual steps');
            expect(swift).not.toMatch(/prefs:|App-prefs:|org\.example|__FLUENTREAD_/i);
            expect(existsSync(resolve(directory, 'Shared (Extension)/Resources/Script.js'))).toBe(false);
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('三种 Apple 模板按平台严格定位，iOS-only 新增脚本引用且拒绝错配及符号链接', async () => {
        const {applyContainerGuide, locateSafariTemplate, addIOSGuideScriptReference} = await safariTools();
        const plist = (ios: boolean) => `<plist><dict><key>SFSafariWebExtensionConverterVersion</key><string>26.2</string>${ios ? '<key>UIApplicationSceneManifest</key><dict></dict>' : ''}</dict></plist>`;
        const pbx = `\tAAAAAAAAAAAAAAAAAAAAAAAA /* Style.css */ = {isa = PBXFileReference; lastKnownFileType = text.css; path = Style.css; sourceTree = "<group>"; };\n\tBBBBBBBBBBBBBBBBBBBBBBBB /* Style.css in Resources */ = {isa = PBXBuildFile; fileRef = AAAAAAAAAAAAAAAAAAAAAAAA /* Style.css */; };\n\t\tAAAAAAAAAAAAAAAAAAAAAAAA /* Style.css */,\n\t\tBBBBBBBBBBBBBBBBBBBBBBBB /* Style.css in Resources */,\n`;
        for (const platform of ['both', 'ios', 'macos']) {
            const directory = mkdtempSync(resolve(tmpdir(), `fluentread-safari-${platform}-`));
            try {
                const app = platform === 'both' ? 'Shared (App)' : 'FluentRead';
                const extension = platform === 'both' ? 'Shared (Extension)' : 'FluentRead Extension';
                mkdirSync(resolve(directory, app, 'Resources/Base.lproj'), {recursive: true});
                mkdirSync(resolve(directory, extension, 'Resources'), {recursive: true});
                writeFileSync(resolve(directory, extension, 'Resources/sentinel'), 'unchanged');
                const project = resolve(directory, 'FluentRead.xcodeproj');
                mkdirSync(project);
                writeFileSync(resolve(project, 'project.pbxproj'), pbx);
                writeFileSync(resolve(directory, app, 'ViewController.swift'), 'class ViewController: NSObject {}');
                writeFileSync(resolve(directory, app, 'Resources/Base.lproj/Main.html'), '<html></html>');
                writeFileSync(resolve(directory, app, 'Resources/Style.css'), ':root {}');
                if (platform !== 'ios') writeFileSync(resolve(directory, app, 'Resources/Script.js'), 'function show() {}');
                if (platform === 'both') {
                    for (const [folder, ios] of [['iOS (App)', true], ['macOS (App)', false]] as const) {
                        mkdirSync(resolve(directory, folder)); writeFileSync(resolve(directory, folder, 'Info.plist'), plist(ios));
                    }
                } else writeFileSync(resolve(directory, app, 'Info.plist'), plist(platform === 'ios'));
                const layout = await locateSafariTemplate(project, platform);
                expect(layout.extensionResources).toBe(resolve(directory, extension, 'Resources'));
                for (const wrong of ['both', 'ios', 'macos'].filter(mode => mode !== platform)) await expect(locateSafariTemplate(project, wrong)).rejects.toThrow();
                const guide = await applyContainerGuide(project, 'org.test.Reader', platform);
                expect(guide.layout).toBe(platform === 'both' ? 'shared' : 'single-platform');
                expect(readFileSync(resolve(directory, app, 'Resources/Script.js'), 'utf8')).toContain('function show(');
                expect(readFileSync(resolve(directory, extension, 'Resources/sentinel'), 'utf8')).toBe('unchanged');
                if (platform === 'ios') {
                    const updated = readFileSync(resolve(project, 'project.pbxproj'), 'utf8');
                    expect(updated.match(/\/\* Script.js in Resources \*\//g)).toHaveLength(2);
                    expect(updated).toContain('sourcecode.javascript; path = Script.js;');
                    expect(readFileSync(resolve(directory, app, 'Info.plist'), 'utf8')).toContain('$(DEVELOPMENT_TEAM)');
                }
                rmSync(resolve(directory, app, 'Resources/Script.js'));
                symlinkSync(resolve(directory, app, 'Resources/Style.css'), resolve(directory, app, 'Resources/Script.js'));
                await expect(applyContainerGuide(project, 'org.test.Reader', platform)).rejects.toThrow('符号链接');
                rmSync(resolve(directory, app, 'Resources/Script.js'));
                symlinkSync(resolve(directory, 'missing-script'), resolve(directory, app, 'Resources/Script.js'));
                await expect(applyContainerGuide(project, 'org.test.Reader', platform)).rejects.toThrow('符号链接');
            } finally {rmSync(directory, {recursive: true, force: true});}
        }
        expect(() => addIOSGuideScriptReference('unknown Apple template')).toThrow('模板已变化');
        expect(() => addIOSGuideScriptReference(`${pbx}${pbx}`)).toThrow('模板已变化');
    });

    it('容器根据原生语言展示中英短步骤，旧 iOS 隐藏按钮，打开失败提供手动回退', () => {
        const nodes = new Map<string, {textContent: string; hidden: boolean; addEventListener: ReturnType<typeof vi.fn>}>();
        const node = (id: string) => {
            if (!nodes.has(id)) nodes.set(id, {textContent: '', hidden: false, addEventListener: vi.fn()});
            return nodes.get(id)!;
        };
        const document = {documentElement: {lang: ''}, title: '', getElementById: node, querySelector: node};
        const postMessage = vi.fn();
        const context = {document, window: {webkit: {messageHandlers: {controller: {postMessage}}}}};
        const script = readFileSync(resolve(PROJECT_ROOT, 'scripts/safari/container/Script.js'), 'utf8');
        runInNewContext(`(() => {${script}\nshow('ios', 'zh-Hans-CN', false);})();`, context);
        expect(document.documentElement.lang).toBe('zh-Hans');
        expect(document.title).toBe('流畅阅读');
        expect(node('open-settings').hidden).toBe(true);
        expect(node('manual-path').textContent).toContain('设置 → App → Safari浏览器 → 扩展 → 流畅阅读');
        for (const id of ['step-enable', 'step-use']) {
            expect(node(id).textContent).toContain('流畅阅读');
            expect(node(id).textContent).not.toContain('FluentRead');
        }
        runInNewContext(`(() => {${script}\nshow('ios', 'en-US', true); settingsFailed();})();`, context);
        expect(document.documentElement.lang).toBe('en');
        expect(node('open-settings').hidden).toBe(false);
        expect(node('status').textContent).toContain('manual path');
        const listener = node('open-settings').addEventListener.mock.calls.at(-1)![1];
        listener();
        expect(postMessage).toHaveBeenCalledWith('open-settings');
        runInNewContext(`(() => {${script}\nshow('mac', 'en', true, true);})();`, context);
        expect(node('status').textContent).toContain('enabled');
        expect(node('manual-path').textContent).toContain('Safari → Settings');
    });

    it('新版 macOS Xcode project.xcproj 支持尾逗号 JSON、部署门槛、bundle ID、版本号与严格覆盖校验', async () => {
        const {updateMacOSSafariXCProject, readMacOSSafariXCProject} = await safariTools();
        const raw = `{
  "configurations": ["Debug", "Release",],
  "default-configuration": "Release",
  "build-settings": {
    "SDKROOT": "macosx",
    "MACOSX_DEPLOYMENT_TARGET": "10.14",
    "NOTE": "keep, comma inside string",
  },
  "targets": [
    {
      "id": "APP-TARGET-1",
      "name": "FluentRead",
      "product-type": "application",
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead",
        "CODE_SIGN_ENTITLEMENTS": "FluentRead/FluentRead.entitlements",
      },
    },
    {
      "id": "EXT-TARGET-2",
      "name": "FluentRead Extension",
      "product-type": "app-extension",
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.FluentRead.Extension",
        "MACOSX_DEPLOYMENT_TARGET": "15.2",
        "CODE_SIGN_ENTITLEMENTS": "FluentRead Extension/FluentRead Extension.entitlements",
      },
    },
  ],
}`;
        // 兼容 PR #1519 双参数调用（仅更新部署门槛与 bundle ID）
        const updatedBasic = updateMacOSSafariXCProject(raw, 'org.test.Reader');
        expect(updatedBasic.minimumOS).toEqual({macos: '15.2'});
        expect(updatedBasic.targets).toHaveLength(2);
        expect(updatedBasic.targets[0].configurations.every((c: {bundleId: string; version: string; source: string}) =>
            c.bundleId === 'org.test.Reader' && c.version === '14.0' && c.source === 'target')).toBe(true);
        expect(updatedBasic.targets[1].configurations.every((c: {bundleId: string; version: string; source: string}) =>
            c.bundleId === 'org.test.Reader.Extension' && c.version === '15.2' && c.source === 'target')).toBe(true);
        expect(JSON.parse(updatedBasic.contents)['build-settings'].NOTE).toBe('keep, comma inside string');

        // 继承项目层高版本时保留 source: 'project' 且不强制覆写 target
        const inheritedRaw = raw.replace('"MACOSX_DEPLOYMENT_TARGET": "10.14",', '"MACOSX_DEPLOYMENT_TARGET": "15.0",');
        const updatedInherited = updateMacOSSafariXCProject(inheritedRaw, 'org.test.Reader', {
            marketingVersion: '0.0.44',
            buildNumber: '44',
        });
        expect(updatedInherited.targets[0].configurations[0].source).toBe('project');
        expect(updatedInherited.targets[0].configurations[0].version).toBe('15.0');
        const readback = readMacOSSafariXCProject(updatedInherited.contents);
        expect(readback.minimumOS).toEqual({macos: '15.2'});
        expect(readback.rawTargets.every((t: {marketingVersion: string; buildNumber: string}) =>
            t.marketingVersion === '0.0.44' && t.buildNumber === '44')).toBe(true);

        // 拒绝非法身份、非 macOS SDK、配置覆盖及条件/Info.plist 覆盖
        expect(() => updateMacOSSafariXCProject(raw, 'bad')).toThrow('bundle-id');
        expect(() => updateMacOSSafariXCProject(raw, 'org.test.Reader', {marketingVersion: 'bad'})).toThrow('MARKETING_VERSION');
        expect(() => updateMacOSSafariXCProject(raw, 'org.test.Reader', {buildNumber: 'bad'})).toThrow('CURRENT_PROJECT_VERSION');
        for (const bad of [
            raw.replace('"SDKROOT": "macosx",', '"SDKROOT": "iphoneos",'),
            raw.replace('"default-configuration": "Release",', '"default-configuration": "Release", "xcconfig-file": "override.xcconfig",'),
            raw.replace('"MACOSX_DEPLOYMENT_TARGET": "10.14",', '"MACOSX_DEPLOYMENT_TARGET": "10.14", "PRODUCT_BUNDLE_IDENTIFIER[sdk=macosx*]": "org.bad.Id",'),
            raw.replace('"MACOSX_DEPLOYMENT_TARGET": "10.14",', '"MACOSX_DEPLOYMENT_TARGET": "10.14", "INFOPLIST_KEY_LSMinimumSystemVersion": "15.0",'),
            raw.replace('"MACOSX_DEPLOYMENT_TARGET": "10.14",', '"MACOSX_DEPLOYMENT_TARGET": "10.14", "MARKETING_VERSION[sdk=macosx*]": "9.9.9",'),
            raw.replace('"MACOSX_DEPLOYMENT_TARGET": "10.14",', '"MACOSX_DEPLOYMENT_TARGET": "10.14", "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]": "bad.entitlements",'),
            raw.replace('"Debug", "Release",', '"Debug",'),
            raw.replace('"product-type": "app-extension",', '"product-type": "application",'),
        ]) {
            expect(() => updateMacOSSafariXCProject(bad, 'org.test.Reader')).toThrow('XCProject');
        }
    });
});

describe('Chrome unified ZIP packaging', () => {
    async function verifier() {
        const url = pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href;
        return import(/* @vite-ignore */ url);
    }

    async function fixture(manifest: Record<string, unknown>) {
        const directory = mkdtempSync(resolve(tmpdir(), 'fluentread-single-zip-'));
        const zipPath = resolve(directory, 'fluent-read-0.0.37-chrome.zip');
        const buildDirectory = resolve(directory, 'chrome-mv3');
        const files = {
            'manifest.json': JSON.stringify(manifest),
            'background.js': 'globalThis.packagingProbe = true;',
            'asset.wasm': Buffer.from([0, 97, 115, 109, 255, 0]),
            '_locales/zh_CN/messages.json': '{"name":{"message":"流畅阅读"}}',
        };
        const archive = new JSZip();
        for (const [name, bytes] of Object.entries(files)) {
            archive.file(name, bytes);
            const file = resolve(buildDirectory, name);
            mkdirSync(dirname(file), {recursive: true});
            writeFileSync(file, bytes);
        }
        writeFileSync(zipPath, await archive.generateAsync({type: 'nodebuffer'}));
        return {directory, zipPath, buildDirectory, storePath: zipPath.replace(/\.zip$/u, '-store.zip')};
    }

    it('唯一 ZIP 保留全部原字节，清理同版本旧商店包且重复执行稳定', async () => {
        const manifest = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        const {directory, zipPath, buildDirectory, storePath} = await fixture(manifest);
        try {
            const originalBytes = readFileSync(zipPath);
            writeFileSync(storePath, 'old store archive');
            const unrelated = ['fluent-read-0.0.36-chrome-store.zip', 'fluent-read-0.0.37-edge.zip', 'notes.txt'];
            for (const name of unrelated) writeFileSync(resolve(directory, name), name);
            expect(await finalizeExtensionZip('chrome', zipPath)).toBeUndefined();
            expect(readFileSync(zipPath)).toEqual(originalBytes);
            expect(existsSync(storePath)).toBe(false);
            const archive = await JSZip.loadAsync(readFileSync(zipPath), {checkCRC32: true});
            expect(JSON.parse(await archive.file('manifest.json')!.async('string'))).toEqual(manifest);
            const {verifyChromeArchive} = await verifier();
            await expect(verifyChromeArchive(originalBytes, manifest, buildDirectory)).resolves.toBeUndefined();
            await finalizeExtensionZip('chrome', zipPath);
            expect(readFileSync(zipPath)).toEqual(originalBytes);
            expect(existsSync(storePath)).toBe(false);
            for (const name of unrelated) expect(readFileSync(resolve(directory, name), 'utf8')).toBe(name);
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it.each(['edge', 'firefox'])('%s ZIP 保持原字节，不清理 Chrome 旧包', async (browser) => {
        const {directory, zipPath, storePath} = await fixture({manifest_version: 3, version: '0.0.37', key: 'control'});
        try {
            const before = readFileSync(zipPath);
            writeFileSync(storePath, 'retained store archive');
            expect(await finalizeExtensionZip(browser, zipPath)).toBeUndefined();
            expect(readFileSync(zipPath)).toEqual(before);
            expect(readFileSync(storePath, 'utf8')).toBe('retained store archive');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('缺少清单时拒绝交付，不改写原 ZIP 或删除旧包', async () => {
        const {directory, zipPath, storePath} = await fixture({manifest_version: 3});
        try {
            const zip = await JSZip.loadAsync(readFileSync(zipPath)); zip.remove('manifest.json');
            writeFileSync(zipPath, await zip.generateAsync({type: 'nodebuffer'}));
            writeFileSync(storePath, 'retained store archive');
            const before = readFileSync(zipPath);
            await expect(finalizeExtensionZip('chrome', zipPath)).rejects.toThrow('缺少 manifest.json');
            expect(readFileSync(zipPath)).toEqual(before);
            expect(readFileSync(storePath, 'utf8')).toBe('retained store archive');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('缺少 key 的 ZIP 拒绝交付，不改原包或删除旧包', async () => {
        const manifest = createExtensionManifest({browser: 'chrome', manifestVersion: 3}); delete manifest.key;
        const {directory, zipPath, storePath} = await fixture(manifest);
        try {
            const before = readFileSync(zipPath);
            writeFileSync(storePath, 'retained store archive');
            await expect(finalizeExtensionZip('chrome', zipPath)).rejects.toThrow('key');
            expect(readFileSync(zipPath)).toEqual(before);
            expect(readFileSync(storePath, 'utf8')).toBe('retained store archive');
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('非 ZIP 路径拒绝处理，避免删除输入文件', async () => {
        const manifest = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        const {directory, zipPath} = await fixture(manifest);
        try {
            const file = resolve(directory, 'archive.txt');
            const before = readFileSync(zipPath); writeFileSync(file, before);
            await expect(finalizeExtensionZip('chrome', file)).rejects.toThrow('.zip');
            expect(readFileSync(file)).toEqual(before);
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('单包发行校验拒绝清单变化或公钥缺失，接受完整原清单', async () => {
        const {verifyChromeOfflineManifest} = await verifier();
        const local = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        const withoutKey = {...local}; delete withoutKey.key;
        expect(() => verifyChromeOfflineManifest({...local, description: 'changed'}, local)).toThrow('本地构建一致');
        expect(() => verifyChromeOfflineManifest(withoutKey, local)).toThrow('本地构建一致');
        expect(() => verifyChromeOfflineManifest(withoutKey, withoutKey)).toThrow('key');
        expect(verifyChromeOfflineManifest(local, local)).toBe(GOOGLE_DRIVE_EXTENSION_ID);
    });

    it('身份校验拒绝无效公钥与默认客户端错配，仍允许独立开发客户端', async () => {
        const {verifyChromeOfflineManifest} = await verifier();
        const local = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        for (const key of ['', 'invalid']) {
            const invalid = {...local, key};
            expect(() => verifyChromeOfflineManifest(invalid, invalid)).toThrow('key');
        }
        const otherKey = generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'der'}).toString('base64');
        const mismatched = {...local, key: otherKey};
        expect(() => verifyChromeOfflineManifest(mismatched, mismatched)).toThrow('默认 Google OAuth 客户端不匹配');
        const custom = {...mismatched, oauth2: {...local.oauth2, client_id: 'custom-developer.apps.googleusercontent.com'}};
        expect(() => verifyChromeOfflineManifest(custom, custom)).not.toThrow();
        for (const invalid of [
            {...local, oauth2: undefined},
            {...local, oauth2: {...local.oauth2, client_id: ''}},
            {...local, permissions: local.permissions!.filter(permission => permission !== 'identity')},
            {...local, oauth2: {...local.oauth2, scopes: []}},
        ]) expect(() => verifyChromeOfflineManifest(invalid, invalid)).toThrow(/OAuth|identity/u);
    });

    it('统一 ZIP 的真实清单与派生 ID 满足默认 OAuth，错误 ID 不发起授权', async () => {
        const manifest = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        const {directory, zipPath} = await fixture(manifest);
        try {
            await finalizeExtensionZip('chrome', zipPath);
            const archive = await JSZip.loadAsync(readFileSync(zipPath), {checkCRC32: true});
            const offline = JSON.parse(await archive.file('manifest.json')!.async('string'));
            const {verifyChromeOfflineManifest} = await verifier();
            const runtimeId = verifyChromeOfflineManifest(offline, manifest);
            const ports: DriveAuthPorts = {
                userAgent: () => 'Chrome/142.0.0.0',
                userAgentData: () => ({brands: [{brand: 'Google Chrome'}], mobile: false}),
                identity: {getAuthToken: vi.fn(async () => ({})), removeCachedAuthToken: vi.fn(async () => undefined), clearAllCachedAuthTokens: vi.fn(async () => undefined)},
                runtime: {id: runtimeId, getManifest: () => offline}, fetch: vi.fn(),
            };
            const auth = createDriveAuth(ports);
            expect(auth.availability()).toEqual({available: true, reason: ''});
            ports.runtime.id = 'aakdnohjinpalkgcdkjpbbfbkieohfce';
            expect(auth.availability().reason).toContain('扩展 ID');
            await expect(auth.open(true)).rejects.toThrow('OAuth 客户端不匹配');
            expect(ports.identity!.getAuthToken).not.toHaveBeenCalled();
            expect(ports.fetch).not.toHaveBeenCalled();
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('发行校验检查 CRC 和构建目录全部文件，拒绝资产损坏、增删或清单缺失', async () => {
        const manifest = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        const {directory, zipPath, buildDirectory, storePath} = await fixture(manifest);
        try {
            const bytes = readFileSync(zipPath);
            const {verifyChromeArchive} = await verifier();
            const broken = Buffer.from(bytes);
            const offset = broken.indexOf(Buffer.from('globalThis.packagingProbe = true;'));
            expect(offset).toBeGreaterThan(-1); broken[offset] ^= 1;
            await expect(verifyChromeArchive(broken, manifest, buildDirectory)).rejects.toThrow('CRC32');
            writeFileSync(zipPath, broken); writeFileSync(storePath, 'retained store archive');
            await expect(finalizeExtensionZip('chrome', zipPath)).rejects.toThrow('CRC32');
            expect(readFileSync(storePath, 'utf8')).toBe('retained store archive');
            for (const change of ['add', 'remove', 'content', 'manifest', 'manifest-format']) {
                const archive = await JSZip.loadAsync(bytes, {checkCRC32: true});
                if (change === 'add') archive.file('extra.js', 'extra');
                else if (change === 'remove') archive.remove('asset.wasm');
                else if (change === 'content') archive.file('asset.wasm', Buffer.from([0, 97, 115, 109, 0, 0]));
                else if (change === 'manifest-format') archive.file('manifest.json', JSON.stringify(manifest, null, 2));
                else archive.remove('manifest.json');
                await expect(verifyChromeArchive(await archive.generateAsync({type: 'nodebuffer'}), manifest, buildDirectory))
                    .rejects.toThrow(change === 'content' || change === 'manifest-format' ? '文件内容' : change === 'manifest' ? 'manifest.json' : '文件条目');
            }
        } finally {rmSync(directory, {recursive: true, force: true});}
    });

    it('当前版本只接受统一 Chrome 包，拒绝旧商店包残留并保留其他浏览器与版本', async () => {
        const {verifyChromeArchiveNames} = await verifier();
        const archive = 'fluent-read-0.0.37-chrome.zip';
        const files = [archive, 'fluent-read-0.0.36-chrome-store.zip', 'fluent-read-0.0.37-edge.zip', 'fluent-read-0.0.37-firefox.zip'];
        expect(verifyChromeArchiveNames(files, '0.0.37')).toBe(archive);
        expect(() => verifyChromeArchiveNames([...files, 'fluent-read-0.0.37-chrome-store.zip'], '0.0.37')).toThrow('不得残留');
        expect(() => verifyChromeArchiveNames(files.filter(name => name !== archive), '0.0.37')).toThrow('缺失');
    });
});

function buildEntrypoint(name: string, type: Entrypoint['type'] = 'unlisted-script'): Entrypoint {
    return {name, type, inputPath: `/entrypoints/${name}.ts`, outputDir: '/output', options: {}} as Entrypoint;
}

describe('module worker build groups', () => {
    it('三个已知模块 Worker 共享构建，保留其顺序及其他构建组的对象', () => {
        const workers = ['localTranslationWorker', 'localTtsWorker', 'videoTranscriptionWorker'].map(name => buildEntrypoint(name));
        const background = buildEntrypoint('background', 'background');
        const content = buildEntrypoint('content', 'content-script');
        const classic = buildEntrypoint('otherWorker');
        const pages = [buildEntrypoint('options', 'options'), buildEntrypoint('popup', 'popup')];
        const groups: EntrypointGroup[] = [background, workers[0], content, workers[1], classic, workers[2], pages];

        groupModuleWorkers(groups);

        expect(groups).toEqual([background, workers, content, classic, pages]);
        expect(groups[1]).not.toBe(workers);
        for (const entry of [background, content, classic, pages]) expect(groups).toContain(entry);
        for (const worker of workers) expect(groups[1]).toContain(worker);
        const grouped = [...groups];
        groupModuleWorkers(groups);
        expect(groups).toEqual(grouped);
        expect(groups[1]).toBe(grouped[1]);
    });

    it('部分构建仍可以组合两个模块 Worker', () => {
        const workers = ['videoTranscriptionWorker', 'localTranslationWorker'].map(name => buildEntrypoint(name));
        const groups: EntrypointGroup[] = [...workers];
        groupModuleWorkers(groups);
        expect(groups).toEqual([workers]);
    });

    it('不足两个可组合入口时保留原有构建方式', () => {
        for (const groups of [[], [buildEntrypoint('localTtsWorker')], [buildEntrypoint('unknown')]]) {
            const before = [...groups];
            groupModuleWorkers(groups);
            expect(groups).toEqual(before);
        }
    });

    it('同名的内容脚本、后台或已分组入口不会被改成模块 Worker', () => {
        const groups: EntrypointGroup[] = [
            buildEntrypoint('localTranslationWorker', 'content-script'),
            buildEntrypoint('localTtsWorker', 'background'),
            [buildEntrypoint('videoTranscriptionWorker')],
        ];
        const before = [...groups];
        groupModuleWorkers(groups);
        expect(groups).toEqual(before);
    });
});

function sourceBody(path: string): string {
    const source = readFileSync(resolve(PROJECT_ROOT, path), 'utf8');
    const header = source.match(/^\/\*\*[\s\S]*?\*\/\s*/u)?.[0];
    return header?.includes(`@file ${path}`) ? source.slice(header.length) : source;
}

describe('TTS worker entrypoint metadata isolation', () => {
    it('WXT 的实际元数据转换移除 TTS 运行时导入，避免在 Node 中装载另一版 ONNX', async () => {
        const transformUrl = pathToFileURL(resolve(dirname(createRequire(import.meta.url).resolve('wxt')), 'internal/transform.mjs')).href;
        const {removeMainFunctionCode} = await import(/* @vite-ignore */ transformUrl) as {
            removeMainFunctionCode(source: string): {code: string};
        };
        const source = sourceBody('entrypoints/localTtsWorker.ts');
        const metadata = removeMainFunctionCode(source).code;
        expect(metadata).toContain('defineUnlistedScript');
        expect(metadata).not.toContain('startLocalTtsWorkerApp');
        expect(metadata).not.toContain('@/src/app/offscreen/localTtsWorker');
    });

    it('真实入口保留静态导入，并在 main 调用时同步启动 Worker 一次', () => {
        const source = sourceBody('entrypoints/localTtsWorker.ts');
        expect(source).toContain("import {startLocalTtsWorkerApp} from '@/src/app/offscreen/localTtsWorker';");
        const start = vi.fn();
        const requireApp = vi.fn((path: string) => {
            expect(path).toBe('@/src/app/offscreen/localTtsWorker');
            return {startLocalTtsWorkerApp: start};
        });
        const exports: {default?: {main?: () => void}} = {};
        const compiled = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS}}).outputText;
        new Function('require', 'exports', 'defineUnlistedScript', compiled)(requireApp, exports, defineUnlistedScript);
        expect(requireApp).toHaveBeenCalledOnce();
        expect(start).not.toHaveBeenCalled();
        expect(exports.default!.main!()).toBeUndefined();
        expect(start).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledWith();
    });
});

function permissionsFor(browser: string, manifestVersion: 2 | 3): string[] {
    const manifest = createExtensionManifest({browser, manifestVersion} as Parameters<typeof createExtensionManifest>[0]);
    return manifest.permissions as string[];
}

describe('extension manifest capability contract', () => {
    it.each(['chrome', 'firefox', 'edge'] as const)('%s 安装名称使用浏览器本地化 metadata，不复用技术包名', (browser) => {
        const manifest = createExtensionManifest({browser, manifestVersion: browser === 'firefox' ? 2 : 3});
        expect(manifest.name).toBe('__MSG_extensionName__');
        expect(manifest.description).toBe('__MSG_extensionDescription__');
        expect(manifest.default_locale).toBe('en');
        expect(manifest.version).toBeUndefined();
    });

    it('Chrome 原生 OAuth 绑定公开商店身份；其他构建不声明 Chrome 客户端', () => {
        const chrome = createExtensionManifest({browser: 'chrome', manifestVersion: 3});
        expect(chrome.oauth2).toEqual({client_id: GOOGLE_DRIVE_DEFAULT_CLIENT_ID, scopes: GOOGLE_DRIVE_SCOPES});
        expect(GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID.split('-')[0]).toBe(GOOGLE_DRIVE_DEFAULT_CLIENT_ID.split('-')[0]);
        expect(GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID).not.toBe(GOOGLE_DRIVE_DEFAULT_CLIENT_ID);
        expect(GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH).toBe('google-drive');
        expect(chrome.key).toBe(GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY);
        const digest = createHash('sha256').update(Buffer.from(GOOGLE_DRIVE_EXTENSION_PUBLIC_KEY, 'base64')).digest('hex').slice(0, 32);
        expect([...digest].map(value => String.fromCharCode(97 + parseInt(value, 16))).join('')).toBe(GOOGLE_DRIVE_EXTENSION_ID);
        expect(permissionsFor('chrome', 3).filter(permission => permission === 'identity')).toHaveLength(1);
        for (const browser of ['edge', 'firefox'] as const) {
            const manifest = createExtensionManifest({browser, manifestVersion: browser === 'firefox' ? 2 : 3});
            expect(manifest.oauth2).toBeUndefined(); expect(manifest.key).toBeUndefined();
            expect(manifest.permissions?.filter(permission => permission === 'identity')).toHaveLength(1);
        }
        const safari = createExtensionManifest({browser: 'safari', manifestVersion: 2});
        expect(safari.oauth2).toBeUndefined(); expect(safari.key).toBeUndefined();
        expect(safari.permissions).not.toContain('identity');
    });
    it('builds a separate Thunderbird package with mail display access and no browser page injection', async () => {
        const packageUrl = pathToFileURL(resolve(PROJECT_ROOT, 'scripts/thunderbird/package.mjs')).href;
        const {createThunderbirdManifest, packageThunderbirdExtension, verifyThunderbirdOutput} = await import(/* @vite-ignore */ packageUrl) as {
            createThunderbirdManifest(source: any): any;
            packageThunderbirdExtension(options?: {outputDir?: string; firefoxDir?: string; thunderbirdDir?: string; archivePath?: string}): Promise<{directory: string; archive: string; version: string}>;
            verifyThunderbirdOutput(options?: {outputDir?: string; thunderbirdDir?: string; archivePath?: string}): Promise<{directory: string; archive: string; version: string; fileCount: number}>;
        };
        const baseFirefox = createExtensionManifest({browser: 'firefox', manifestVersion: 2});
        const firefox = {
            ...baseFirefox,
            manifest_version: 2,
            version: '0.0.45',
            background: {scripts: ['background.js']},
            browser_action: {default_title: '__MSG_extensionToolbarTitle__', default_popup: 'popup.html'},
            sidebar_action: {default_panel: 'sidepanel.html', open_at_install: false},
            commands: {
                'open-translation-window': baseFirefox.commands!['open-translation-window'],
                'cycle-favorite-translation-services': baseFirefox.commands!['cycle-favorite-translation-services'],
                '_execute_message_display_action': {description: 'Translate current message'},
            },
            permissions: [...(baseFirefox.permissions ?? []), ...(baseFirefox.host_permissions ?? [])],
            web_accessible_resources: ['popup.html', 'sidepanel.html', 'offscreen.html', 'content-scripts/chunks/*.js'],
            content_scripts: [{matches: ['<all_urls>'], js: ['content-scripts/content.js']}],
        };
        const mail = createThunderbirdManifest(firefox);
        expect(mail.manifest_version).toBe(2);
        expect(mail.background).toEqual(firefox.background);
        expect(mail.browser_action).toEqual({default_title: '__MSG_extensionName__', default_popup: 'popup.html'});
        expect(mail.commands).toEqual({'_execute_message_display_action': firefox.commands._execute_message_display_action});
        expect(createThunderbirdManifest({...firefox, commands: {
            'open-translation-window': firefox.commands['open-translation-window'],
        }}).commands).toBeUndefined();
        expect(mail.content_scripts).toBeUndefined();
        expect(mail.sidebar_action).toBeUndefined();
        expect(mail.optional_permissions).toBeUndefined();
        expect(mail.permissions).toContain('messagesModify');
        expect(mail.permissions).toContain('messagesRead');
        expect(mail.permissions).not.toContain('contextMenus');
        expect(mail.permissions).not.toContain('declarativeNetRequestWithHostAccess');
        expect(mail.permissions).not.toContain('identity');
        expect(mail.permissions.filter((permission: string) => permission === 'messagesModify')).toHaveLength(1);
        expect(mail.permissions.filter((permission: string) => permission === 'messagesRead')).toHaveLength(1);
        expect(mail.web_accessible_resources).toEqual(['popup.html', 'content-scripts/chunks/*.js']);
        expect(mail.browser_specific_settings.gecko.id).toBe('{a3fb7e32-c9a3-4211-90e0-197710bae017}');
        expect(mail.browser_specific_settings.gecko.id).not.toBe(firefox.browser_specific_settings?.gecko?.id);
        expect(mail.browser_specific_settings.gecko.strict_min_version).toBe('140.0');
        expect(mail.browser_specific_settings.gecko.data_collection_permissions).toBeUndefined();
        expect(mail.message_display_action).toEqual({
            default_title: '翻译 / 恢复当前邮件',
            default_label: 'FluentRead',
            default_icon: {'16': 'icon/16.png', '32': 'icon/32.png'},
        });
        expect(firefox.content_scripts).toHaveLength(1);
        expect(() => createThunderbirdManifest({...firefox, manifest_version: 3})).toThrow('MV2');
        expect(() => createThunderbirdManifest({...firefox, browser_specific_settings: {}})).toThrow('Gecko');

        // 端到端验证确定性 XPI 打包、浏览器专用 HTML 裁剪以及 --verify 契约门禁。
        const workDir = mkdtempSync(resolve(tmpdir(), 'fluentread-tb-package-'));
        try {
            const firefoxDir = resolve(workDir, 'firefox-mv2');
            mkdirSync(resolve(firefoxDir, 'content-scripts/chunks'), {recursive: true});
            mkdirSync(resolve(firefoxDir, 'icon'), {recursive: true});
            writeFileSync(resolve(firefoxDir, 'manifest.json'), JSON.stringify(firefox, null, 2));
            writeFileSync(resolve(firefoxDir, 'background.js'), 'console.log("bg");');
            writeFileSync(resolve(firefoxDir, 'popup.html'), '<!doctype html><html><body>popup</body></html>');
            writeFileSync(resolve(firefoxDir, 'options.html'), '<!doctype html><html><body>options</body></html>');
            writeFileSync(resolve(firefoxDir, 'sidepanel.html'), '<!doctype html><html><body>sidepanel</body></html>');
            writeFileSync(resolve(firefoxDir, 'offscreen.html'), '<!doctype html><html><body>offscreen</body></html>');
            writeFileSync(resolve(firefoxDir, 'content-scripts/content.js'), 'void import("content-scripts/chunks/content.esm.js");');
            writeFileSync(resolve(firefoxDir, 'content-scripts/chunks/content.esm.js'), 'export async function __fluentReadBoot(){}');
            writeFileSync(resolve(firefoxDir, 'content-scripts/content.css'), '.fr{color:inherit}');
            writeFileSync(resolve(firefoxDir, 'icon/16.png'), 'png16');
            writeFileSync(resolve(firefoxDir, 'icon/32.png'), 'png32');

            const first = await packageThunderbirdExtension({outputDir: workDir});
            const firstHash = createHash('sha256').update(readFileSync(first.archive)).digest('hex');
            const verified = await verifyThunderbirdOutput({outputDir: workDir});
            expect(verified).toMatchObject({version: '0.0.45', archive: first.archive});
            expect(existsSync(resolve(first.directory, 'sidepanel.html'))).toBe(false);
            expect(existsSync(resolve(first.directory, 'offscreen.html'))).toBe(false);

            const second = await packageThunderbirdExtension({outputDir: workDir});
            const secondHash = createHash('sha256').update(readFileSync(second.archive)).digest('hex');
            expect(secondHash).toBe(firstHash);

            // 篡改目录文件后，校验必须发现与 XPI 不一致。
            writeFileSync(resolve(first.directory, 'popup.html'), '<!doctype html><html><body>tampered</body></html>');
            await expect(verifyThunderbirdOutput({outputDir: workDir})).rejects.toThrow(/不一致/u);
        } finally {
            rmSync(workDir, {recursive: true, force: true});
        }
    });

    it('旧 QQ 与受限正文共用子 frame 入口，通用网页仍保持顶层注入', () => {
        const entry = sourceBody('entrypoints/supportedFrame.content.ts');
        expect(entry).toContain("'https://mail.qq.com/cgi-bin/readmail*'");
        expect(entry).toContain("'https://disqus.com/embed/comments/*'");
        expect(entry).toContain("'https://www.kaggleusercontent.com/kf/*/__results__.html*'");
        expect(entry).toContain("'https://*.hf.space/*'");
        expect(entry).toContain("'https://www.youtube.com/live_chat*'");
        expect(entry).toContain("'https://www.youtube.com/live_chat_replay*'");
        expect(entry).toContain("window.location.hostname === 'mail.qq.com'");
        expect(entry).toContain('startQqMailFrameApp(ctx) : startEmbeddedFrameApp(ctx)');
        expect(entry).toContain('allFrames: true');
        expect(entry).not.toContain('matchAboutBlank');
        expect(entry).not.toContain('matchOriginAsFallback');
        expect(sourceBody('entrypoints/content.ts')).not.toContain('allFrames');
    });

    it('网易邮箱独立入口覆盖受限主机及 about:blank 正文 frame', () => {
        const entry = sourceBody('entrypoints/neteaseMailFrame.content.ts');
        for (const host of ['mail.163.com', 'mail.126.com', 'mail.yeah.net']) {
            expect(entry).toContain(`https://*.${host}/*`);
        }
        expect(entry).toContain('allFrames: true');
        expect(entry).toContain('matchAboutBlank: true');
        expect(entry).not.toContain('matchOriginAsFallback');
        expect(sourceBody('entrypoints/content.ts')).not.toContain('allFrames');
    });

    it('通用网页内容脚本在基础 DOM 出现前注入，让 loading 页面也能建立翻译入口', () => {
        expect(sourceBody('entrypoints/content.ts')).toContain("runAt: 'document_start'");
    });

    it('declares the literal all-URLs host permission required by captureVisibleTab', () => {
        for (const [browser, manifestVersion] of [
            ['chrome', 3],
            ['edge', 3],
            ['firefox', 2],
        ] as const) {
            const manifest = createExtensionManifest({browser, manifestVersion} as Parameters<typeof createExtensionManifest>[0]);
            expect(manifest.host_permissions, `${browser}-mv${manifestVersion}`).toContain('<all_urls>');
        }
    });

    it('declares Offscreen exactly once only for supported Chrome and Edge MV3 builds', () => {
        for (const [browser, manifestVersion, expected] of [
            ['chrome', 3, 1],
            ['edge', 3, 1],
            ['chrome', 2, 0],
            ['firefox', 2, 0],
            ['firefox', 3, 0],
            ['safari', 2, 0],
            ['safari', 3, 0],
            ['opera', 3, 0],
        ] as const) {
            const permissions = permissionsFor(browser, manifestVersion);
            expect(permissions.filter((permission) => permission === 'offscreen'), `${browser}-mv${manifestVersion}`)
                .toHaveLength(expected);
            expect(permissions).toEqual(expect.arrayContaining([
                'storage',
                'unlimitedStorage',
                'alarms',
                'contextMenus',
            ]));
        }
    });

    it('keeps the Offscreen page entrypoint target-limited and delegates to the app composition root', () => {
        const html = readFileSync(resolve(PROJECT_ROOT, 'entrypoints/offscreen/index.html'), 'utf8');
        const sidepanelHtml = readFileSync(resolve(PROJECT_ROOT, 'entrypoints/sidepanel/index.html'), 'utf8');
        const documentHtml = readFileSync(resolve(PROJECT_ROOT, 'entrypoints/document/index.html'), 'utf8');
        const main = sourceBody('entrypoints/offscreen/main.ts');
        expect(html).toContain('<meta name="manifest.include" content="[\'chrome\', \'edge\', \'firefox\', \'safari\']">');
        expect(html).not.toContain('name="wxt.include"');
        expect(html).toContain('<script type="module" src="./main.ts"></script>');
        expect(html).not.toContain('opera');
        expect(sidepanelHtml).toContain('<meta name="manifest.include" content="[\'chrome\', \'edge\', \'firefox\']" />');
        expect(sidepanelHtml).not.toContain('name="wxt.include"');
        expect(documentHtml).not.toContain('manifest.open_in_tab');
        expect(main).toBe(
            "import {startOffscreenApp} from '@/src/app/offscreen/runtime';\n\nstartOffscreenApp();\n",
        );
    });

    it('uses the capability-derived manifest factory instead of a static Offscreen permission', () => {
        const source = readFileSync(resolve(PROJECT_ROOT, 'wxt.config.ts'), 'utf8');
        expect(source).toContain('manifest: createExtensionManifest');
        expect(source).toContain("...(capabilities.offscreenDocument ? ['offscreen'] : [])");
        expect(source).not.toContain("permissions: ['storage', 'alarms', 'contextMenus', 'offscreen']");
    });

    it('只给 Firefox 声明稳定 AMO 身份、最低版本和准确的数据传输分类', () => {
        const firefox = createExtensionManifest({browser: 'firefox', manifestVersion: 2} as never) as any;
        const chrome = createExtensionManifest({browser: 'chrome', manifestVersion: 3} as never) as any;

        expect(firefox.browser_specific_settings?.gecko).toEqual({
            id: '{3096bd53-3bda-4556-b076-ebf47442a5c1}',
            strict_min_version: '140.0',
            data_collection_permissions: {
                required: ['websiteContent', 'authenticationInfo', 'personalCommunications'],
            },
        });
        expect(chrome.browser_specific_settings).toBeUndefined();
        // 不为消除 Android 最低版本提示而未经设备验收就声明移动端支持。
        expect(firefox.browser_specific_settings?.gecko_android).toBeUndefined();
    });

    it('固定发布包英文名称，精简 Firefox 源码包并包含 AMO 必需的语言资源', () => {
        const source = readFileSync(resolve(PROJECT_ROOT, 'wxt.config.ts'), 'utf8');

        expect(source).toContain("name: 'fluent-read'");
        const includedSources = source.match(/includeSources:\s*\[([\s\S]*?)\]/)?.[1];
        expect(includedSources).toContain("'userscript/languages/*.json'");
        expect(includedSources).toContain("'assets/interface-fonts/manifest.json'");
        expect(includedSources).toContain("'assets/interface-font-previews/**'");
        expect(includedSources).not.toContain("'assets/**'");
        expect(includedSources).not.toContain("'misc/**'");
        // 验证排除 coverage 及非构建测试脚本/证据的契约，允许其他合法排除项与多行格式。
        const excludedSources = source.match(/excludeSources:\s*\[([\s\S]*?)\]/)?.[1];
        expect(excludedSources).toContain("'coverage/**'");
        expect(excludedSources).toContain("'scripts/run-*.cjs'");
        expect(excludedSources).toContain("'scripts/site-translation/**'");
        expect(excludedSources).toContain("'scripts/testing/run-*.cjs'");
        expect(excludedSources).toContain("'scripts/testing/evidence/**'");
        expect(source).toContain("'build:publicAssets'");
        expect(source).not.toContain("files.splice(index, 1)");
    });

    it('拒绝当前版本的非期望 Firefox 归档名，但允许其他版本归档留存', async () => {
        const verifierUrl = pathToFileURL(
            resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs'),
        ).href;
        const verifier = await import(/* @vite-ignore */ verifierUrl) as {
            findUnexpectedCurrentVersionArchives(
                files: string[],
                version: string,
                expected: string[],
            ): string[];
        };
        const expected = [
            'fluent-read-0.0.35-firefox.zip',
            'fluent-read-0.0.35-sources.zip',
        ];

        expect(verifier.findUnexpectedCurrentVersionArchives([
            ...expected,
            '-0.0.30-firefox.zip',
            'legacy-10.0.35-sources.zip',
        ], '0.0.35', expected)).toEqual([]);
        expect(verifier.findUnexpectedCurrentVersionArchives([
            ...expected,
            '-0.0.35-firefox.zip',
            'legacy-v0.0.35-sources.zip',
            'fluent-read-0.0.30-firefox.zip',
        ], '0.0.35', expected)).toEqual([
            '-0.0.35-firefox.zip',
            'legacy-v0.0.35-sources.zip',
        ]);
    });

    it('从任意 YouTube 起始页预注入 timedtext bridge，但不扩大到非 YouTube 站点', () => {
        const source = sourceBody('entrypoints/youtubeBridge.content.ts');
        const matches = [...source.matchAll(/['"](\*:\/\/[^'"]+)['"]/gu)].map((match) => match[1]);

        expect(matches).toEqual([
            '*://*.youtube.com/*',
            '*://youtube.com/*',
        ]);
        expect(source).toContain("runAt: 'document_start'");
        expect(source).toContain("world: 'MAIN'");
        expect(matches).not.toContain('*://*/*');
        expect(matches.some((match) => match.includes('youtube-nocookie'))).toBe(false);
        expect(matches.every((match) => match.includes('youtube'))).toBe(true);
    });

    it('在 youtube.com 和 youtube-nocookie.com 的 embed iframe 中预注入 timedtext bridge', () => {
        const source = sourceBody('entrypoints/youtubeEmbedBridge.content.ts');
        const matches = [...source.matchAll(/['"](\*:\/\/[^'"]+)['"]/gu)].map((match) => match[1]);

        expect(matches).toEqual([
            '*://*.youtube.com/embed/*',
            '*://youtube.com/embed/*',
            '*://*.youtube-nocookie.com/embed/*',
            '*://youtube-nocookie.com/embed/*',
        ]);
        expect(source).toContain('allFrames: true');
        expect(source).toContain("runAt: 'document_start'");
        expect(source).toContain("world: 'MAIN'");
        expect(matches).not.toContain('*://*/*');
    });

    it('网页及扩展 UI 构建组使用远程配置存储，后台和未知入口保留完整运行时', () => {
        const plugin = remoteConfigStorageBuildPlugin();
        expect(plugin.enforce).toBe('pre');
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/platform/storage/configStorageRuntime')))
            .toBe(resolve(PROJECT_ROOT, 'src/platform/storage/remoteConfigStorageRuntime.ts'));
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/platform/storage/configStorageRuntime.ts')))
            .toBe(resolve(PROJECT_ROOT, 'src/platform/storage/remoteConfigStorageRuntime.ts'));
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/platform/storage/configStorage.ts'))).toBeNull();

        const contentGroup: {plugins?: unknown[]} = {plugins: ['existing']};
        extendRemoteConfigBuildConfig([{type: 'content-script'}, {type: 'content-script'}], contentGroup);
        expect(contentGroup.plugins).toEqual(['existing', expect.objectContaining({name: 'fluentread-remote-config-storage'})]);
        const emptyPlugins: {plugins?: unknown[]} = {};
        extendRemoteConfigBuildConfig([{type: 'content-script'}], emptyPlugins);
        expect(emptyPlugins.plugins).toHaveLength(1);

        for (const group of [[{type: 'popup'}], [{type: 'options'}], [{type: 'sidepanel'}], [{type: 'popup'}, {type: 'options'}, {type: 'unlisted-page'}, {type: 'sidepanel'}]]) {
            const config: {plugins?: unknown[]} = {plugins: []};
            extendRemoteConfigBuildConfig(group, config);
            expect(config.plugins).toHaveLength(1);
        }
        for (const group of [[], [{type: 'background'}], [{type: 'options'}, {type: 'background'}], [{type: 'content-script'}, {type: 'unlisted-script'}], [{type: 'unknown'}]]) {
            const config: {plugins?: unknown[]} = {plugins: []};
            extendRemoteConfigBuildConfig(group, config);
            expect(config.plugins).toEqual([]);
        }
    });

    it('只为扩展页面拆分 Vue、域名算法与简体中文目录，不覆盖显式分包配置', () => {
        const config: InlineConfig = {};
        configureExtensionUiChunks([{type: 'popup'}, {type: 'options'}, {type: 'unlisted-page'}, {type: 'sidepanel'}], config);
        const output = config.build!.rolldownOptions!.output!;
        expect(Array.isArray(output)).toBe(false);
        const groups = (output as {codeSplitting: {groups: {name: string; test: RegExp}[]}}).codeSplitting.groups;
        expect(groups.map(group => group.name)).toEqual([
            'vite-preload',
            'vendor-dexie',
            'vendor-saxes',
            'vendor-jszip',
            'vendor-pako',
            'vendor-noble',
            'vendor-element-plus',
            'vue-runtime',
            'domain-parser',
            'popup-zh-cn-catalog',
            'zh-cn-catalog',
            'pdf-export',
            'pdf-reader',
            'vendor-ai',
            'vendor-utils',
        ]);
        const choose = (id: string) => groups.find(group => group.test.test(id))?.name;
        expect(choose('/app/node_modules/vue/dist/vue.runtime.esm-bundler.js')).toBe('vue-runtime');
        expect(choose('/app/node_modules/.pnpm/@vue+shared@3.5.45/node_modules/@vue/shared/dist/shared.esm-bundler.js')).toBe('vue-runtime');
        expect(choose(String.raw`C:\app\node_modules\@vue\reactivity\dist\reactivity.esm-bundler.js`)).toBe('vue-runtime');
        expect(choose('/app/node_modules/tldts/dist/es6/src/data/trie.js')).toBe('domain-parser');
        expect(choose('/app/node_modules/tldts-core/dist/es6/index.js')).toBe('domain-parser');
        expect(choose('/app/src/core/i18n/messages/zh-CN.ts')).toBe('zh-cn-catalog');
        expect(choose(String.raw`C:\app\src\core\i18n\messages\settings-copy\zh-CN.json`)).toBe('zh-cn-catalog');
        expect(choose('/app/src/core/i18n/messages/siteRulesWorkspace.ts')).toBeUndefined();
        expect(choose('/app/src/core/i18n/messages/learning-center/en-US.json')).toBeUndefined();
        expect(choose('/app/src/core/i18n/messages/fluentreadCloud.ts')).toBeUndefined();
        expect(choose('/app/src/core/i18n/messages/image-ocr/ja-JP.json')).toBeUndefined();
        expect(choose('/app/node_modules/vue-router/index.js')).toBeUndefined();
        expect(choose('/app/src/core/i18n/index.ts')).toBeUndefined();
        const explicit: InlineConfig = {build: {rolldownOptions: {output: [{codeSplitting: false}, {}]}}};
        configureExtensionUiChunks([{type: 'options'}], explicit);
        const outputs = explicit.build!.rolldownOptions!.output as {codeSplitting?: unknown}[];
        expect(outputs[0].codeSplitting).toBe(false);
        expect(outputs[1].codeSplitting).toEqual({groups});
    });

    it('内容脚本、后台、模块 Worker、未知和库模式构建保留原有输出结构', () => {
        for (const group of [[], [{type: 'content-script'}], [{type: 'background'}], [{type: 'unlisted-script'}],
            [{type: 'popup'}, {type: 'background'}], [{type: 'unknown'}]]) {
            const config: InlineConfig = {};
            configureExtensionUiChunks(group, config);
            expect(config).toEqual({});
        }
        const library: InlineConfig = {build: {lib: {entry: 'fixture.ts', name: 'fixture'}}};
        configureExtensionUiChunks([{type: 'popup'}], library);
        expect(library.build!.rolldownOptions).toBeUndefined();
    });

    it('受限子 frame 内容脚本跳过 Defuddle 正文提取器，顶层网页与扩展页保留完整提取器', () => {
        const plugin = subframePageContextBuildPlugin();
        expect(plugin.enforce).toBe('pre');
        const expected = resolve(PROJECT_ROOT, 'src/services/translation/context/subframeReadableExtractor.ts');
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/services/translation/context/readableExtractor'))).toBe(expected);
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/services/translation/context/readableExtractor.ts'))).toBe(expected);
        expect(plugin.resolveId('./readableExtractor', resolve(PROJECT_ROOT, 'src/services/translation/context/browser.ts'))).toBe(expected);
        expect(plugin.resolveId('./readableExtractor', resolve(PROJECT_ROOT, 'src/services/translation/other.ts'))).toBeNull();
        expect(plugin.resolveId(resolve(PROJECT_ROOT, 'src/services/translation/context/browser.ts'))).toBeNull();

        for (const name of ['youtubeEmbed', 'videoSubtitleFrame', 'supportedFrame', 'neteaseMailFrame']) {
            const config: {plugins?: unknown[]} = {plugins: ['existing']};
            extendSubframePageContextBuildConfig([{type: 'content-script', name}], config);
            expect(config.plugins).toEqual(['existing', expect.objectContaining({name: 'fluentread-subframe-page-context'})]);
        }
        for (const group of [
            [],
            [{type: 'content-script', name: 'content'}],
            [{type: 'content-script', name: 'youtubeEmbed'}, {type: 'content-script', name: 'content'}],
            [{type: 'popup', name: 'popup'}],
            [{type: 'background', name: 'background'}],
        ]) {
            const config: {plugins?: unknown[]} = {plugins: []};
            extendSubframePageContextBuildConfig(group, config);
            expect(config.plugins).toEqual([]);
        }
    });

    it('正文提取器与词汇 UI 按需加载入口满足缓存复用、失败重置和子 frame 空实现契约', async () => {
        const {loadReadablePageExtractor: loadSubframeExtractor} = await import('@/src/services/translation/context/subframeReadableExtractor');
        await expect(loadSubframeExtractor()).resolves.toBeNull();

        vi.resetModules();
        vi.doMock('defuddle', () => {
            throw new Error('transient defuddle load failure');
        });
        try {
            const failingModule = await import('@/src/services/translation/context/readableExtractor');
            await expect(failingModule.loadReadablePageExtractor()).rejects.toThrow();
            vi.doUnmock('defuddle');
            const first = failingModule.loadReadablePageExtractor();
            const second = failingModule.loadReadablePageExtractor();
            expect(second).toBe(first);
            const loaded = await first;
            expect(typeof loaded?.Defuddle).toBe('function');
            expect(typeof loaded?.createReadablePageMarkdown).toBe('function');
        } finally {
            vi.doUnmock('defuddle');
        }

        const stubWorkspace = {name: 'StubMaterialWorkspace'};
        const stubBook = {name: 'StubVocabularyBook'};
        vi.resetModules();
        vi.doMock('@/src/features/vocabulary/ui/MaterialWorkspace.vue', () => ({default: stubWorkspace}));
        vi.doMock('@/src/features/vocabulary/ui/VocabularyBook.vue', () => ({default: stubBook}));
        try {
            const vocabUi = await import('@/src/features/vocabulary/ui/public');
            expect(vocabUi.VocabularyBook).toBe(stubBook);
            expect(vocabUi.MaterialWorkspace).toBeDefined();
            await expect(vocabUi.loadMaterialWorkspace()).resolves.toBe(stubWorkspace);
        } finally {
            vi.doUnmock('@/src/features/vocabulary/ui/MaterialWorkspace.vue');
            vi.doUnmock('@/src/features/vocabulary/ui/VocabularyBook.vue');
        }
    });

    it('按入口类型裁剪无关 Vite 插件并保留各构建组必需插件', () => {
        const samplePlugins = [
            {name: 'vite:vue'},
            {name: 'fluentread-shared-onnx'},
            {name: 'fluentread-defuddle-entity-decoder'},
            {name: 'fluentread-deferred-franc-models'},
            {name: 'escape-extension-noncharacters'},
        ];
        const bridgeConfig: {plugins?: unknown[]} = {plugins: [...samplePlugins]};
        pruneEntrypointVitePlugins([{type: 'content-script', name: 'youtubeBridge'}], bridgeConfig);
        expect((bridgeConfig.plugins as {name: string}[]).map(plugin => plugin.name)).toEqual(['escape-extension-noncharacters']);

        const contentConfig: {plugins?: unknown[]} = {plugins: [...samplePlugins]};
        pruneEntrypointVitePlugins([{type: 'content-script', name: 'content'}], contentConfig);
        expect((contentConfig.plugins as {name: string}[]).map(plugin => plugin.name)).toEqual([
            'vite:vue',
            'fluentread-defuddle-entity-decoder',
            'fluentread-deferred-franc-models',
            'escape-extension-noncharacters',
        ]);

        for (const name of ['youtubeEmbed', 'videoSubtitleFrame']) {
            const subframeConfig: {plugins?: unknown[]} = {plugins: [...samplePlugins]};
            pruneEntrypointVitePlugins([{type: 'content-script', name}], subframeConfig);
            expect((subframeConfig.plugins as {name: string}[]).map(plugin => plugin.name)).toEqual([
                'vite:vue',
                'fluentread-deferred-franc-models',
                'escape-extension-noncharacters',
            ]);
        }

        const pageConfig: {plugins?: unknown[]} = {plugins: [...samplePlugins]};
        pruneEntrypointVitePlugins([{type: 'options', name: 'options'}], pageConfig);
        expect((pageConfig.plugins as {name: string}[]).map(plugin => plugin.name)).toEqual(samplePlugins.map(plugin => plugin.name));
    });

    it('为 unimport 与定点构建插件挂接 Rolldown 原生 transform 过滤器而不改写原插件实例', () => {
        const originalUnimport = {name: 'unimport', transform: () => null};
        const originalDefuddle = {name: 'fluentread-defuddle-entity-decoder', transform: () => null};
        const untouched = {name: 'vite:vue', transform: () => null};
        const config: {plugins?: unknown[]} = {plugins: [[originalUnimport], originalDefuddle, untouched]};
        attachRolldownTransformFilters(config);

        expect(typeof originalUnimport.transform).toBe('function');
        const wrappedUnimport = (config.plugins![0] as {transform: {filter: {id: {exclude: RegExp[]}; code: RegExp}; handler: unknown}}[])[0];
        expect(wrappedUnimport.transform.handler).toBe(originalUnimport.transform);
        expect(wrappedUnimport.transform.filter.id.exclude.some(rule => rule.test('/app/src/core/i18n/messages/zh-CN.ts'))).toBe(true);
        expect(wrappedUnimport.transform.filter.id.exclude.some(rule => rule.test('/app/src/app/background/runtime.ts'))).toBe(false);
        expect(wrappedUnimport.transform.filter.code.test('browser.runtime.sendMessage({})')).toBe(true);
        expect(wrappedUnimport.transform.filter.code.test('export const plain = 1;')).toBe(false);

        const wrappedDefuddle = config.plugins![1] as {transform: {filter: {id: RegExp}; handler: unknown}};
        expect(wrappedDefuddle.transform.handler).toBe(originalDefuddle.transform);
        expect(wrappedDefuddle.transform.filter.id.test('/node_modules/defuddle/dist/index.js')).toBe(true);
        expect(wrappedDefuddle.transform.filter.id.test('/src/app/content/runtime.ts')).toBe(false);
        expect(config.plugins![2]).toBe(untouched);
    });

    it('verifyDedicatedWorkersIsolation 递归审计全部模块 Worker 的静态 ESM 图，拦截传递引入 webextension-polyfill 或缺失 chunk', async () => {
        const {verifyDedicatedWorkersIsolation} = await import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
        const dir = mkdtempSync(resolve(tmpdir(), 'fluentread-worker-isolation-'));
        try {
            mkdirSync(resolve(dir, 'chunks'), {recursive: true});
            writeFileSync(resolve(dir, 'chunks/pure.js'), 'export const ok = 1;\n');
            writeFileSync(resolve(dir, 'okWorker.js'), 'import {ok} from "./chunks/pure.js"; console.log(ok);\n');
            await expect(verifyDedicatedWorkersIsolation(dir, 'Chrome', ['okWorker.js'])).resolves.toBe(1);

            writeFileSync(resolve(dir, 'chunks/bad-polyfill.js'), 'throw new Error("This script should only be loaded in a browser extension.");\n');
            writeFileSync(resolve(dir, 'chunks/mid.js'), 'import "./bad-polyfill.js"; export const mid = 2;\n');
            writeFileSync(resolve(dir, 'badWorker.js'), 'import {mid} from "./chunks/mid.js"; console.log(mid);\n');
            await expect(verifyDedicatedWorkersIsolation(dir, 'Chrome', ['badWorker.js'])).rejects.toThrow(/webextension-polyfill/u);

            writeFileSync(resolve(dir, 'missingWorker.js'), 'import "./chunks/nonexistent.js";\n');
            await expect(verifyDedicatedWorkersIsolation(dir, 'Chrome', ['missingWorker.js'])).rejects.toThrow(/缺少依赖模块/u);
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
    });

    it('verifyServiceWorkerNoDynamicImport 递归审计 MV3 Service Worker 静态 ESM 图，拦截运行时动态 import() 且不误报字符串字面量', async () => {
        const {verifyServiceWorkerNoDynamicImport} = await import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
        const dir = mkdtempSync(resolve(tmpdir(), 'fluentread-sw-no-dyn-import-'));
        try {
            mkdirSync(resolve(dir, 'chunks'), {recursive: true});
            const manifest = {manifest_version: 3, background: {service_worker: 'background.js', type: 'module'}};
            writeFileSync(resolve(dir, 'chunks/static-helper.js'), 'export const msg = "error: import() is disallowed";\n');
            writeFileSync(resolve(dir, 'background.js'), 'import {msg} from "./chunks/static-helper.js"; console.log(msg);\n');
            await expect(verifyServiceWorkerNoDynamicImport(dir, manifest, 'Chrome')).resolves.toBe(2);

            // 直接在 background.js 中调用动态 import() 必须被拒绝
            writeFileSync(resolve(dir, 'background.js'), 'export async function load() { return import("./chunks/static-helper.js"); }\n');
            await expect(verifyServiceWorkerNoDynamicImport(dir, manifest, 'Chrome')).rejects.toThrow(/禁止的运行时动态 import\(\)/u);

            // 正则字面量中含双引号（/"/g）后紧跟真实动态 import() 也必须精确拦截
            writeFileSync(resolve(dir, 'background.js'), 'const r = /"/g; export async function load() { return import("./chunks/static-helper.js"); }\n');
            await expect(verifyServiceWorkerNoDynamicImport(dir, manifest, 'Chrome')).rejects.toThrow(/禁止的运行时动态 import\(\)/u);

            // 传递依赖 chunk 中包含动态 import() 同样必须被拒绝
            writeFileSync(resolve(dir, 'chunks/bad-lazy.js'), 'export const load = () => import("./static-helper.js");\n');
            writeFileSync(resolve(dir, 'background.js'), 'import {load} from "./chunks/bad-lazy.js"; load();\n');
            await expect(verifyServiceWorkerNoDynamicImport(dir, manifest, 'Chrome')).rejects.toThrow(/禁止的运行时动态 import\(\)/u);
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
    });

    it('verifyNoCircularContentChunks 校验 content-scripts/chunks/cs-*.js 零静态 ESM 循环导入', async () => {
        const {verifyNoCircularContentChunks} = await import(/* @vite-ignore */ pathToFileURL(resolve(PROJECT_ROOT, 'scripts/testing/verify-extension-manifests.mjs')).href);
        const dir = mkdtempSync(resolve(tmpdir(), 'fluentread-cs-chunk-cycle-'));
        try {
            const chunksDir = resolve(dir, 'content-scripts/chunks');
            mkdirSync(chunksDir, {recursive: true});
            writeFileSync(resolve(chunksDir, 'cs-shared-core-A.js'), 'export const core = 1;\n');
            writeFileSync(resolve(chunksDir, 'cs-lang-detect-B.js'), 'import {core} from "./cs-shared-core-A.js"; export const detect = () => core;\n');
            await expect(verifyNoCircularContentChunks(dir, 'Chrome')).resolves.toBe(2);

            // 直接循环 cs-shared-core <-> cs-lang-detect 必须被拦截
            writeFileSync(resolve(chunksDir, 'cs-shared-core-A.js'), 'import {detect} from "./cs-lang-detect-B.js"; export const core = detect;\n');
            await expect(verifyNoCircularContentChunks(dir, 'Chrome')).rejects.toThrow(/循环 ESM 内容脚本块依赖/u);

            // 经中间块形成的传递循环同样必须被拦截
            writeFileSync(resolve(chunksDir, 'cs-shared-core-A.js'), 'import {mid} from "./helper-C.js"; export const core = mid;\n');
            writeFileSync(resolve(chunksDir, 'helper-C.js'), 'import {detect} from "./cs-lang-detect-B.js"; export const mid = detect;\n');
            await expect(verifyNoCircularContentChunks(dir, 'Chrome')).rejects.toThrow(/循环 ESM 内容脚本块依赖/u);
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
    });
});
