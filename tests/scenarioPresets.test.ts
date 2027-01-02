import {parseHTML} from 'linkedom';
import * as Vue from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {options} from '@/src/core/config/catalog';
import {extractConfigCredentials, sanitizeConfigCredentials} from '@/src/core/config/credentials';
import {createConfigApplication} from '@/src/services/config/application';
import {createConfigPersistenceHandler} from '@/src/app/background/handlers/configPersistence';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {scenarioPresetsChineseMessages, scenarioPresetsMessages} from '@/src/core/i18n/messages/scenarioPresets';
import {
    buildScenarioPresetPatch,
    DEVELOPER_PROTECTED_TAGS,
    isScenarioPresetId,
    isScenarioPresetSatisfied,
    normalizeScenarioPresetIds,
    SCENARIO_PRESETS,
    type ScenarioPresetCurrentConfig,
} from '@/src/core/config/scenarioPresets';

const {elMessageSuccess, elMessageInfo, elMessageError} = vi.hoisted(() => ({
    elMessageSuccess: vi.fn(),
    elMessageInfo: vi.fn(),
    elMessageError: vi.fn(),
}));

vi.mock('element-plus', () => ({
    ElMessage: Object.assign(vi.fn(), {
        success: elMessageSuccess,
        info: elMessageInfo,
        error: elMessageError,
        warning: vi.fn(),
    }),
}));

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        language: Vue.ref('zh-CN'),
        t: (key: string) => key,
        translateLegacy: (text: string) => text,
    }),
}));

describe('scenarioPresets 纯配置领域逻辑', () => {
    it('校验五大目标场景标识、兼容历史别名并按目录顺序去重归一化', () => {
        expect(SCENARIO_PRESETS.map((item) => item.id)).toEqual([
            'academic',
            'developer',
            'social-feed',
            'manga',
            'video-learning',
        ]);
        expect(isScenarioPresetId('academic')).toBe(true);
        expect(isScenarioPresetId('social-feed')).toBe(true);
        expect(isScenarioPresetId('manga')).toBe(true);
        expect(isScenarioPresetId('video-learning')).toBe(true);
        expect(isScenarioPresetId('unknown')).toBe(false);
        expect(isScenarioPresetId(42)).toBe(false);

        expect(normalizeScenarioPresetIds([
            'social-feed',
            'academic',
            'invalid',
            null,
            'academic',
            'developer',
            'language-learning',
            'media-manga',
            'cross-border',
        ])).toEqual(['academic', 'developer', 'social-feed', 'manga', 'video-learning']);
    });

    it('模块化八语 JSON 场景预设文案键集合完全一致且覆盖所有预设键', () => {
        const baseKeys = Object.keys(scenarioPresetsChineseMessages).sort();
        expect(Object.keys(scenarioPresetsMessages)).toHaveLength(8);
        for (const [locale, catalog] of Object.entries(scenarioPresetsMessages)) {
            expect(Object.keys(catalog).sort(), locale).toEqual(baseKeys);
        }
        for (const preset of SCENARIO_PRESETS) {
            expect(scenarioPresetsChineseMessages).toHaveProperty(preset.titleKey);
            expect(scenarioPresetsChineseMessages).toHaveProperty(preset.shortHintKey);
            expect(scenarioPresetsChineseMessages).toHaveProperty(preset.descriptionKey);
            for (const key of [...preset.chipKeys, ...preset.highlightKeys]) {
                expect(scenarioPresetsChineseMessages, key).toHaveProperty(key);
            }
        }
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.defaultTitle');
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.defaultHint');
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.recommendedBadge');
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.scenariosDivider');
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.multiSummary');
        expect(scenarioPresetsChineseMessages).toHaveProperty('scenarioPresets.onboarding.startNow');
    });

    it('空选或全非法输入返回空补丁且不标记为已满足', () => {
        const config = new Config();
        const result = buildScenarioPresetPatch(['bogus', undefined], config);
        expect(result.scenarioIds).toEqual([]);
        expect(result.patch).toEqual({});
        expect(result.changedKeys).toEqual([]);
        expect(result.featureSummaryKeys).toEqual([]);
        expect(result.alreadySatisfied).toBe(false);
    });

    it('五个独立场景均生成最小非破坏性补丁且绝不改动凭据与站点规则', () => {
        const makeDisabledConfig = (): Config => {
            const cfg = new Config();
            cfg.display = 0;
            cfg.hotkey = 'none';
            cfg.excludedTags = ['svg'];
            cfg.bilingualSentenceHighlightEnabled = false;
            cfg.glossaryEnabled = false;
            cfg.enableAIContext = false;
            cfg.sectionTranslationHotkeyEnabled = false;
            cfg.selectionTranslatorMode = 'disabled';
            cfg.disableSelectionTranslator = true;
            cfg.selectionTranslatorBidirectional = false;
            cfg.vocabularyBookEnabled = false;
            cfg.vocabularyReencounterEnabled = false;
            cfg.informationHighlight = {...cfg.informationHighlight, enabled: false};
            cfg.videoTranslationEnabled = false;
            cfg.videoSubtitleVisible = false;
            cfg.videoSubtitleDisplayMode = 'original-only';
            cfg.disableImageTranslator = true;
            cfg.imageTranslationHoverEnabled = false;
            cfg.imageTranslationMangaEnabled = false;
            cfg.disableFloatingBall = true;
            cfg.inputBoxTranslationTrigger = 'disabled';
            cfg.token = {openai: 'sk-secret-keep-me'};
            cfg.proxy = {openai: 'https://custom.endpoint.test/v1'};
            cfg.alwaysTranslateDomains = ['example.com'];
            return cfg;
        };

        const academic = buildScenarioPresetPatch(['academic'], makeDisabledConfig());
        expect(academic.patch).toMatchObject({
            display: 1,
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            bilingualSentenceHighlightEnabled: true,
            glossaryEnabled: true,
            enableAIContext: true,
            informationHighlight: expect.objectContaining({enabled: true}),
        });
        expect(academic.patch).not.toHaveProperty('token');
        expect(academic.patch).not.toHaveProperty('proxy');
        expect(academic.patch).not.toHaveProperty('alwaysTranslateDomains');

        const developer = buildScenarioPresetPatch(['developer'], makeDisabledConfig());
        expect(developer.patch).toMatchObject({
            display: 1,
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            hotkey: 'Control',
            sectionTranslationHotkeyEnabled: true,
            excludedTags: ['svg', ...DEVELOPER_PROTECTED_TAGS],
        });

        const socialFeed = buildScenarioPresetPatch(['social-feed'], makeDisabledConfig());
        expect(socialFeed.patch).toMatchObject({
            display: 1,
            hotkey: 'Control',
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            inputBoxTranslationTrigger: 'triple_space',
            disableImageTranslator: false,
            imageTranslationHoverEnabled: true,
            disableFloatingBall: false,
        });

        const manga = buildScenarioPresetPatch(['manga'], makeDisabledConfig());
        expect(manga.patch).toMatchObject({
            disableImageTranslator: false,
            imageTranslationHoverEnabled: true,
            imageTranslationMangaEnabled: true,
            disableFloatingBall: false,
        });

        const videoLearning = buildScenarioPresetPatch(['video-learning'], makeDisabledConfig());
        expect(videoLearning.patch).toMatchObject({
            videoTranslationEnabled: true,
            videoSubtitleVisible: true,
            videoSubtitleDisplayMode: 'bilingual',
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            selectionTranslatorBidirectional: true,
            vocabularyBookEnabled: true,
            vocabularyReencounterEnabled: true,
            informationHighlight: expect.objectContaining({enabled: true}),
        });
    });

    it('每个场景预设补丁字段都符合 catalog 枚举并在 normalizeConfig 往返后完全保真', () => {
        const validTriggers = new Set(options.inputBoxTranslationTrigger.map((item) => item.value));
        const validHoverKeys = new Set(options.keys.map((item) => item.value));
        const disabledBase = new Config();
        disabledBase.display = 0;
        disabledBase.hotkey = 'none';
        disabledBase.excludedTags = [];
        disabledBase.bilingualSentenceHighlightEnabled = false;
        disabledBase.glossaryEnabled = false;
        disabledBase.enableAIContext = false;
        disabledBase.sectionTranslationHotkeyEnabled = false;
        disabledBase.selectionTranslatorMode = 'disabled';
        disabledBase.disableSelectionTranslator = true;
        disabledBase.selectionTranslatorBidirectional = false;
        disabledBase.vocabularyBookEnabled = false;
        disabledBase.vocabularyReencounterEnabled = false;
        disabledBase.informationHighlight = {...disabledBase.informationHighlight, enabled: false};
        disabledBase.videoTranslationEnabled = false;
        disabledBase.videoSubtitleVisible = false;
        disabledBase.videoSubtitleDisplayMode = 'original-only';
        disabledBase.disableImageTranslator = true;
        disabledBase.imageTranslationHoverEnabled = false;
        disabledBase.imageTranslationMangaEnabled = false;
        disabledBase.disableFloatingBall = true;
        disabledBase.inputBoxTranslationTrigger = 'disabled';

        for (const preset of SCENARIO_PRESETS) {
            expect(isScenarioPresetSatisfied(preset.id, disabledBase)).toBe(false);
            const {patch} = buildScenarioPresetPatch([preset.id], disabledBase);
            if (patch.inputBoxTranslationTrigger !== undefined) {
                expect(validTriggers.has(patch.inputBoxTranslationTrigger), preset.id).toBe(true);
            }
            if (patch.hotkey !== undefined) {
                expect(validHoverKeys.has(patch.hotkey), preset.id).toBe(true);
            }
            const normalized = normalizeConfig({...disabledBase, ...patch});
            expect(isScenarioPresetSatisfied(preset.id, normalized)).toBe(true);
            for (const [key, value] of Object.entries(patch)) {
                expect((normalized as unknown as Record<string, unknown>)[key], `${preset.id}.${key}`).toEqual(value);
            }
        }
    });

    it('真实 createConfigApplication 集成：不预改 config 直接 requestConfigPatch 持久化并触发订阅者', async () => {
        const initial = normalizeConfig({
            display: 0,
            hotkey: 'none',
            inputBoxTranslationTrigger: 'disabled',
            disableFloatingBall: true,
            disableImageTranslator: true,
            imageTranslationHoverEnabled: false,
        });
        const records = new Map<string, unknown>([
            ['local:config', {...sanitizeConfigCredentials(initial), __fluentConfigRevision: 1}],
            ['local:credentials', extractConfigCredentials(initial)],
        ]);
        const listeners = new Map<string, Set<(value: unknown) => void>>();
        const notify = (key: string) => {
            for (const listener of listeners.get(key) ?? []) listener(structuredClone(records.get(key) ?? null));
        };
        const storage: ConfigStoragePort = {
            writeOwner: true,
            getItem: async <T>(key: string) => structuredClone(records.get(key) ?? null) as T | null,
            setItem: async <T>(key: string, value: T) => { records.set(key, structuredClone(value)); notify(key); },
            setItems: async (entries, removeKeys = []) => {
                for (const [key, value] of entries) records.set(key, structuredClone(value));
                for (const key of removeKeys) records.delete(key);
                for (const key of [...entries.keys(), ...removeKeys]) notify(key);
            },
            removeItem: async (key) => { records.delete(key); notify(key); },
            watch: (key, cb) => {
                const set = listeners.get(key) ?? new Set();
                set.add(cb as (value: unknown) => void);
                listeners.set(key, set);
                return () => { set.delete(cb as (value: unknown) => void); };
            },
        };
        const authorityApp = createConfigApplication({storage, trustedContext: true});
        const clientApp = createConfigApplication({storage: {...storage, writeOwner: false}, trustedContext: true});
        await Promise.all([authorityApp.start(), clientApp.start()]);
        const persistHandler = createConfigPersistenceHandler({
            ready: authorityApp.configReady,
            getCurrentConfig: () => authorityApp.config,
            prepareConfigSaveRequest: authorityApp.prepareConfigSaveRequest,
            prepareConfigPatchRequest: authorityApp.prepareConfigPatchRequest,
            saveConfig: authorityApp.saveConfig,
            getCurrentRevision: authorityApp.getConfigRevision,
            isExtensionUrl: (url) => url.startsWith('chrome-extension://ext-test/'),
        });
        const sendMessage = async (message: unknown) => persistHandler.handle(
            JSON.parse(JSON.stringify(message)),
            {sender: {url: 'chrome-extension://ext-test/popup.html'}},
        );

        const notified = vi.fn();
        const unsubscribe = clientApp.subscribeConfig(notified);
        const {patch} = buildScenarioPresetPatch(['social-feed'], clientApp.config);
        expect(patch.inputBoxTranslationTrigger).toBe('triple_space');

        await clientApp.requestConfigPatch(patch, sendMessage);
        expect(clientApp.config.display).toBe(1);
        expect(clientApp.config.hotkey).toBe('Control');
        expect(clientApp.config.inputBoxTranslationTrigger).toBe('triple_space');
        expect(clientApp.config.imageTranslationHoverEnabled).toBe(true);
        expect(clientApp.config.disableFloatingBall).toBe(false);
        expect((records.get('local:config') as Record<string, unknown>).inputBoxTranslationTrigger).toBe('triple_space');
        expect(notified).toHaveBeenCalled();

        unsubscribe();
        await Promise.all([authorityApp.flushConfigHistory(), clientApp.flushConfigHistory()]);
    });

    it('多选叠加保留用户已有快捷键、排除标签与启用项，全部满足时返回 alreadySatisfied', () => {
        const cfg = new Config();
        cfg.display = 1;
        cfg.hotkey = 'Alt';
        cfg.excludedTags = ['CODE', 'pre', 'kbd', 'samp', 'custom-tag'];
        cfg.bilingualSentenceHighlightEnabled = true;
        cfg.glossaryEnabled = true;
        cfg.enableAIContext = true;
        cfg.sectionTranslationHotkeyEnabled = true;
        cfg.selectionTranslatorMode = 'translation';
        cfg.disableSelectionTranslator = false;
        cfg.selectionTranslatorBidirectional = true;
        cfg.vocabularyBookEnabled = true;
        cfg.vocabularyReencounterEnabled = true;
        cfg.informationHighlight = {...cfg.informationHighlight, enabled: true};
        cfg.videoTranslationEnabled = true;
        cfg.videoSubtitleVisible = true;
        cfg.videoSubtitleDisplayMode = 'bilingual';
        cfg.disableImageTranslator = false;
        cfg.imageTranslationHoverEnabled = true;
        cfg.imageTranslationMangaEnabled = true;
        cfg.disableFloatingBall = false;
        cfg.inputBoxTranslationTrigger = 'ctrlEnter';

        const satisfied = buildScenarioPresetPatch(
            ['academic', 'developer', 'social-feed', 'manga', 'video-learning'],
            cfg,
        );
        expect(satisfied.alreadySatisfied).toBe(true);
        expect(satisfied.changedKeys).toEqual([]);
        expect(satisfied.patch).toEqual({});
        expect(satisfied.featureSummaryKeys.length).toBeGreaterThanOrEqual(14);
        for (const preset of SCENARIO_PRESETS) {
            expect(isScenarioPresetSatisfied(preset.id, cfg)).toBe(true);
        }

        // excludedTags 缺失时也安全补齐开发者标签，不报错
        const withoutTags = {...cfg, excludedTags: undefined as unknown as string[]} as ScenarioPresetCurrentConfig;
        const devResult = buildScenarioPresetPatch(['developer'], withoutTags);
        expect(devResult.patch.excludedTags).toEqual([...DEVELOPER_PROTECTED_TAGS]);
    });
});

describe('ScenarioPresetsSettings 真实 Vue 组件行为', () => {
    let app: Vue.App | undefined;
    let document: Document;
    let events: Map<Element, Record<string, any>>;

    async function settle() {
        await Vue.nextTick();
        await Promise.resolve();
        await Vue.nextTick();
    }

    beforeEach(() => {
        vi.clearAllMocks();
        events = new Map();
        const parsed = parseHTML('<html><body><div id="app"></div></body></html>');
        document = parsed.window.document;
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', parsed.window);
        vi.stubGlobal('HTMLElement', parsed.window.HTMLElement);
        vi.stubGlobal('Node', parsed.window.Node);
        vi.stubGlobal('Event', parsed.window.Event);
    });

    afterEach(async () => {
        (app as Vue.App | undefined)?.unmount();
        app = undefined;
        await settle();
        vi.unstubAllGlobals();
    });

    async function mountComponent(props: {
        config: Config;
        active?: boolean;
        applyPatch?: (patch: Partial<Config>) => Promise<void> | void;
    }) {
        const Component = (await import('@/src/features/settings/ui/ScenarioPresetsSettings.vue')).default;
        const renderer = Vue.createRenderer({
            patchProp(el: any, key: string, _prev: any, next: any) {
                if (/^on[A-Z]/u.test(key)) {
                    const handlers = events.get(el) || {};
                    handlers[key] = next;
                    events.set(el, handlers);
                    return;
                }
                if (key === 'class') {
                    el.className = next ?? '';
                    return;
                }
                if (next === undefined || next === null || (next === false && !/^(?:aria-|data-)/u.test(key))) {
                    el.removeAttribute(key);
                } else {
                    el.setAttribute(key, String(next));
                }
            },
            insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
            remove: (child: any) => child.parentNode?.removeChild(child),
            createElement: (tag: string) => Vue.markRaw(document.createElement(tag)),
            createText: (val: string) => document.createTextNode(val),
            createComment: (val: string) => document.createComment(val),
            setText: (node: any, val: string) => { node.nodeValue = val; },
            setElementText: (el: any, val: string) => { el.textContent = val; },
            parentNode: (node: any) => node.parentNode,
            nextSibling: (node: any) => node.nextSibling,
            querySelector: (sel: string) => document.querySelector(sel),
            setScopeId: () => {},
            cloneNode: (node: any) => node.cloneNode(true),
            insertStaticContent: (html: string, parent: any, anchor: any) => {
                const tpl = document.createElement('template');
                tpl.innerHTML = html;
                const first = tpl.content.firstChild!;
                const last = tpl.content.lastChild!;
                parent.insertBefore(tpl.content, anchor);
                return [first, last];
            },
        });
        const reactiveProps = Vue.reactive(props);
        app = renderer.createApp({
            setup: () => () => Vue.h(Component as Vue.Component, reactiveProps),
        });
        app.component('ElButton', Vue.defineComponent({
            inheritAttrs: false,
            emits: ['click'],
            setup(_, {attrs, slots, emit}) {
                return () => Vue.h('button', {
                    ...attrs,
                    onClick: (event: unknown) => emit('click', event),
                }, slots.default?.());
            },
        }));
        app.config.warnHandler = () => {};
        app.mount(document.getElementById('app')!);
        await settle();
        return reactiveProps;
    }

    it('已有预设可单独关闭，保留其他场景的共享设置并支持再次应用', async () => {
        const config = Vue.reactive(new Config());
        Object.assign(config, buildScenarioPresetPatch(SCENARIO_PRESETS.map(p => p.id), config).patch);
        await mountComponent({config});
        for (const {id} of SCENARIO_PRESETS) {
            await events.get(document.querySelector(`[data-scenario-undo="${id}"]`)!)?.onClick();
            await settle();
            for (const preset of SCENARIO_PRESETS) {
                expect(isScenarioPresetSatisfied(preset.id, config)).toBe(preset.id !== id);
            }
            await events.get(document.querySelector(`[data-scenario-apply="${id}"]`)!)?.onClick();
            await settle();
            expect(isScenarioPresetSatisfied(id, config)).toBe(true);
        }
    });

    it('默认折叠在 SettingsDisclosure 中并展示已启用计数，展开清单支持单点应用、静默已启用状态与一键撤销', async () => {
        const config = Vue.reactive(new Config());
        config.display = 0;
        config.glossaryEnabled = false;
        config.bilingualSentenceHighlightEnabled = false;
        config.imageTranslationMangaEnabled = false;
        config.disableImageTranslator = true;
        config.imageTranslationHoverEnabled = false;
        config.disableFloatingBall = true;
        const appliedPatches: Partial<Config>[] = [];
        const applyPatch = vi.fn(async (patch: Partial<Config>) => {
            appliedPatches.push(patch);
            Object.assign(config, patch);
        });

        const reactiveProps = await mountComponent({config, applyPatch});
        const disclosure = document.querySelector('[data-testid="scenario-presets-settings"]')!;
        expect(disclosure.tagName).toBe('DETAILS');
        expect(disclosure.hasAttribute('open')).toBe(false);
        expect(document.querySelector('[data-testid="scenario-presets-panel"]')).not.toBeNull();
        expect(document.querySelectorAll('.scenario-preset-row')).toHaveLength(5);
        expect(document.querySelectorAll('.scenario-preset-icon svg')).toHaveLength(5);
        // 去掉冗余的组合选择与预览区
        expect(document.querySelector('[data-scenario-select]')).toBeNull();
        expect(document.querySelector('[data-testid="scenario-presets-preview"]')).toBeNull();

        // 单点应用：漫画场景
        const mangaRow = document.querySelector('[data-scenario-id="manga"]')!;
        expect(mangaRow.getAttribute('data-satisfied')).toBe('false');
        expect(mangaRow.querySelector('[data-testid="scenario-preset-active-badge"]')).toBeNull();
        await events.get(document.querySelector('[data-scenario-apply="manga"]')!)?.onClick();
        await settle();
        expect(applyPatch).toHaveBeenCalledTimes(1);
        expect(appliedPatches[0]).toMatchObject({
            disableImageTranslator: false,
            imageTranslationHoverEnabled: true,
            imageTranslationMangaEnabled: true,
            disableFloatingBall: false,
        });
        expect(elMessageSuccess).toHaveBeenCalledTimes(1);
        expect(mangaRow.getAttribute('data-satisfied')).toBe('true');
        // 已启用场景只展示单处静默状态，不再渲染重复应用按钮
        expect(mangaRow.querySelector('[data-testid="scenario-preset-active-badge"]')).not.toBeNull();
        expect(mangaRow.querySelector('[data-scenario-apply="manga"]')).toBeNull();

        // 应用后出现内联撤销条，一键撤销恢复上次配置原值并恢复应用按钮
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).not.toBeNull();
        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(applyPatch).toHaveBeenCalledTimes(2);
        expect(config.disableImageTranslator).toBe(true);
        expect(config.imageTranslationHoverEnabled).toBe(false);
        expect(config.imageTranslationMangaEnabled).toBe(false);
        expect(config.disableFloatingBall).toBe(true);
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).toBeNull();
        expect(mangaRow.querySelector('[data-scenario-apply="manga"]')).not.toBeNull();
        expect(elMessageInfo).toHaveBeenCalledWith('scenarioPresets.settings.undone');

        // 连续单点应用学术场景并关闭撤销提示条
        await events.get(document.querySelector('[data-scenario-apply="academic"]')!)?.onClick();
        await settle();
        expect(applyPatch).toHaveBeenCalledTimes(3);
        expect(appliedPatches[2]).toMatchObject({
            display: 1,
            glossaryEnabled: true,
            bilingualSentenceHighlightEnabled: true,
        });
        expect(elMessageSuccess).toHaveBeenCalledTimes(2);
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).not.toBeNull();

        events.get(document.querySelector('[data-testid="scenario-presets-undo-dismiss"]')!)?.onClick();
        await settle();
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).toBeNull();

        await events.get(document.querySelector('[data-scenario-undo="academic"]')!)?.onClick();
        await settle();
        expect(config.glossaryEnabled).toBe(false);
        expect(config.display).toBe(0);

        // active=false 时不执行应用
        reactiveProps.active = false;
        await settle();
        await events.get(document.querySelector('[data-scenario-apply="developer"]')!)?.onClick();
        expect(applyPatch).toHaveBeenCalledTimes(4);
    });

    it('未传入 applyPatch 时直接写入绑定 config 对象，并支持直接撤销恢复', async () => {
        const config = Vue.reactive(new Config());
        config.disableFloatingBall = true;
        config.imageTranslationMangaEnabled = false;
        await mountComponent({config});

        await events.get(document.querySelector('[data-scenario-apply="manga"]')!)?.onClick();
        await settle();

        expect(config.disableFloatingBall).toBe(false);
        expect(config.imageTranslationMangaEnabled).toBe(true);
        expect(elMessageSuccess).toHaveBeenCalledTimes(1);

        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(config.disableFloatingBall).toBe(true);
        expect(config.imageTranslationMangaEnabled).toBe(false);
    });

    it('applyPatch 失败时提示错误；异步等待期间页面失活不弹出过时提示', async () => {
        const config = Vue.reactive(new Config());
        config.display = 0;
        const failingPatch = vi.fn(async () => { throw new Error('persist failed'); });
        await mountComponent({config, applyPatch: failingPatch});

        await events.get(document.querySelector('[data-scenario-apply="academic"]')!)?.onClick();
        await settle();
        expect(elMessageError).toHaveBeenCalledWith('scenarioPresets.settings.saveFailed');

        // 异步等待期间失活：成功和失败都不会触发过时提示
        (app as Vue.App | undefined)?.unmount();
        app = undefined;
        await settle();
        vi.clearAllMocks();

        let resolvePending!: () => void;
        let rejectPending!: (err: Error) => void;
        const reactiveProps = await mountComponent({
            config,
            applyPatch: () => new Promise<void>((resolve) => { resolvePending = resolve; }),
        });
        const inFlightSuccess = events.get(document.querySelector('[data-scenario-apply="academic"]')!)?.onClick();
        reactiveProps.active = false;
        await settle();
        resolvePending();
        await inFlightSuccess;
        expect(elMessageSuccess).not.toHaveBeenCalled();

        (app as Vue.App | undefined)?.unmount();
        app = undefined;
        await settle();
        const reactiveProps2 = await mountComponent({
            config,
            applyPatch: () => new Promise<void>((_resolve, reject) => { rejectPending = reject; }),
        });
        const inFlightFail = events.get(document.querySelector('[data-scenario-apply="academic"]')!)?.onClick();
        reactiveProps2.active = false;
        await settle();
        rejectPending(new Error('late failure'));
        await inFlightFail;
        expect(elMessageError).not.toHaveBeenCalled();
    });

    it('撤销支持深克隆恢复 developer excludedTags 与 academic informationHighlight，并保护撤销失败与失活边界', async () => {
        const config = Vue.reactive(new Config());
        config.excludedTags = ['svg'];
        config.hotkey = 'none';
        config.sectionTranslationHotkeyEnabled = false;
        config.display = 0;
        config.glossaryEnabled = false;
        config.bilingualSentenceHighlightEnabled = false;
        config.enableAIContext = false;
        config.informationHighlight = {...config.informationHighlight, enabled: false};

        let shouldFail = false;
        const applyPatch = vi.fn(async (patch: Partial<Config>) => {
            if (shouldFail) throw new Error('undo failed');
            Object.assign(config, patch);
        });
        const reactiveProps = await mountComponent({config, applyPatch});

        // developer: excludedTags 数组深克隆恢复
        await events.get(document.querySelector('[data-scenario-apply="developer"]')!)?.onClick();
        await settle();
        expect(config.excludedTags).toContain('code');
        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(config.excludedTags).toEqual(['svg']);
        expect(config.hotkey).toBe('none');

        // academic: informationHighlight 嵌套对象深克隆恢复，先测撤销失败再测失活保护后成功撤销
        await events.get(document.querySelector('[data-scenario-apply="academic"]')!)?.onClick();
        await settle();
        expect(config.informationHighlight.enabled).toBe(true);

        shouldFail = true;
        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(elMessageError).toHaveBeenCalledWith('scenarioPresets.settings.saveFailed');
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).not.toBeNull();

        shouldFail = false;
        reactiveProps.active = false;
        await settle();
        const callsBeforeInactive = applyPatch.mock.calls.length;
        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(applyPatch).toHaveBeenCalledTimes(callsBeforeInactive);

        reactiveProps.active = true;
        await settle();
        await events.get(document.querySelector('[data-testid="scenario-presets-undo-btn"]')!)?.onClick();
        await settle();
        expect(config.informationHighlight.enabled).toBe(false);
        expect(config.glossaryEnabled).toBe(false);
        expect(document.querySelector('[data-testid="scenario-presets-undo"]')).toBeNull();
    });
});
