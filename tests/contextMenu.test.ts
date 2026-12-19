import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const state = vi.hoisted(() => ({
    config: {} as Record<string, unknown>,
    capability: {browser: 'chrome', imageTranslation: true, areaTranslation: true},
    canOpenSidepanel: vi.fn(() => false),
    openPdfSelection: vi.fn(),
    saveConfig: vi.fn(async (value: Record<string, unknown>) => {Object.assign(state.config, value);}),
}));
const subscriptions: Array<(config: unknown) => void> = [];

vi.mock('@/src/services/config/store', () => ({
    config: state.config,
    configReady: Promise.resolve(),
    saveConfig: state.saveConfig,
    subscribeConfig: (listener: (config: unknown) => void) => {
        subscriptions.push(listener);
        return () => {};
    },
}));
vi.mock('@/src/platform/browser/capabilities', () => ({browserCapabilities: state.capability}));
vi.mock('@/src/app/background/nativePdfSelection', () => ({canOpenNativePdfSidepanel: state.canOpenSidepanel, openNativePdfSelection: state.openPdfSelection}));

import {
    buildContextMenuPlan,
    contextMenuItemId,
    CONTEXT_MENU_BUCKET_CONTEXTS,
    normalizeContextMenuEntryPreferences,
    resolveContextMenuEntryToggles,
    resolveContextMenuPresentation,
    type ContextMenuEntryPreferences,
    type ContextMenuItemPresentation,
    type ContextMenuPageState,
} from '@/src/core/context-menu/domain';
import {renderContextMenuTitle} from '@/src/core/context-menu/presentation';
import {imageMenuEnabled} from '@/src/app/background/imageContextMenu';
import {readContextMenuSettings} from '@/src/app/background/contextMenuPreferences';
import {classifyContextMenuPageKind, getDocumentReaderBaseUrl, resolveContextMenuSiteDisabled} from '@/src/app/background/contextMenuPageContext';
import {handleNativePdfSelectionMenuClick, runContextMenuAction, toggleSiteExtensionDisabled} from '@/src/app/background/contextMenuActions';
import {reportContextMenuFailure} from '@/src/app/background/contextMenuFeedback';
import {withContextMenuDeadline} from '@/src/app/background/contextMenuDelivery';
import {isContextMenuFailureReason} from '@/src/core/context-menu/feedback';
import {
    setSelectionContextMenuHandler,
    translateSelectionFromContextMenu,
} from '@/src/features/selection-translation/content/contextMenuBridge';
import {
    setAreaContextMenuHandler,
    startAreaTranslationFromContextMenu,
} from '@/src/features/area-translation/content/contextMenuBridge';

const ALL_AVAILABLE = {selectionTranslation: true, imageTranslation: true, areaTranslation: true};
const SHOW_ALL = {showTargetLanguage: true, showShortcut: true};
const NEUTRAL = {isTranslated: false, isSiteDisabled: false};
const ZH_CONTEXT = {language: 'zh-CN' as const, targetLanguage: '简体中文', shortcut: 'Option+T'};

function defaultConfig(): Record<string, unknown> {
    return {
        on: true,
        uiLanguage: 'zh-CN',
        to: 'zh-Hans',
        contextMenuEnabled: true,
        contextMenuEntries: {},
        contextMenuShowTargetLanguage: true,
        contextMenuShowShortcut: true,
        floatingBallHotkey: 'Alt+T',
        customFloatingBallHotkey: '',
        selectionTranslatorMode: 'bilingual',
        disableSelectionTranslator: false,
        selectionAreaEnabled: true,
        disableImageTranslator: false,
        imageTranslationContextMenuEnabled: true,
        disabledExtensionDomains: [],
    };
}

function toggles(preferences: ContextMenuEntryPreferences, availability = ALL_AVAILABLE) {
    return resolveContextMenuEntryToggles(preferences, availability);
}

function titlesFor(preferences: ContextMenuEntryPreferences, pageState: ContextMenuPageState = NEUTRAL, availability = ALL_AVAILABLE) {
    const plan = buildContextMenuPlan(toggles(preferences, availability));
    return resolveContextMenuPresentation(plan, pageState, SHOW_ALL).map((item, index) => ({
        id: plan[index].menuItemId,
        bucket: plan[index].bucket,
        role: plan[index].role,
        ...(plan[index].parentId ? {parentId: plan[index].parentId} : {}),
        visible: item.visible,
        action: item.action,
        title: renderContextMenuTitle(item, ZH_CONTEXT),
    }));
}

beforeEach(() => {
    subscriptions.length = 0;
    for (const key of Object.keys(state.config)) delete state.config[key];
    Object.assign(state.config, defaultConfig());
    state.capability.imageTranslation = true;
    state.capability.areaTranslation = true;
    state.capability.browser = 'chrome';
    state.canOpenSidepanel.mockReset().mockReturnValue(false);
    state.openPdfSelection.mockReset().mockResolvedValue(true);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('右键菜单入口偏好', () => {
    it('只接受已知入口的布尔偏好，图片入口不写入偏好表', () => {
        expect(normalizeContextMenuEntryPreferences(null)).toEqual({});
        expect(normalizeContextMenuEntryPreferences('translateSelection')).toEqual({});
        expect(normalizeContextMenuEntryPreferences({
            translateSelection: false,
            translatePage: 'yes',
            translateImage: false,
            unknownEntry: true,
        })).toEqual({translateSelection: false});
    });

    it('缺省偏好按产品默认值，功能不可用时入口一律关闭', () => {
        expect(toggles({})).toEqual({
            translateSelection: true,
            translateImage: true,
            translatePage: true,
            translateArea: false,
            toggleSite: false,
        });
        expect(resolveContextMenuEntryToggles(undefined, ALL_AVAILABLE).translatePage).toBe(true);
        expect(toggles({translateSelection: true, translateArea: true}, {
            selectionTranslation: false,
            imageTranslation: false,
            areaTranslation: false,
        })).toEqual({
            translateSelection: false,
            translateImage: false,
            translatePage: true,
            translateArea: false,
            toggleSite: false,
        });
    });
});

describe('右键菜单结构', () => {
    it('默认三个场景各有一个不带品牌前缀的直达入口，全文入口附带快捷键提示', () => {
        expect(titlesFor({})).toEqual([
            {id: contextMenuItemId('selection', 'translateSelection'), bucket: 'selection', role: 'standalone', visible: true, action: 'translateSelection', title: '翻译选中文本'},
            {id: contextMenuItemId('page', 'translatePage'), bucket: 'page', role: 'standalone', visible: true, action: 'translatePage', title: '翻译全文 · Option+T'},
            {id: contextMenuItemId('image', 'translateImage'), bucket: 'image', role: 'standalone', visible: true, action: 'translateImage', title: '翻译这张图片'},
        ]);
    });

    it('同一场景开启多项时自动收进流畅阅读子菜单，单入口场景仍保持直达且页面不包含链接', () => {
        const plan = buildContextMenuPlan(toggles({translateArea: true, toggleSite: true}));
        const selectionGroup = contextMenuItemId('selection', 'group');
        const pageGroup = contextMenuItemId('page', 'group');
        expect(plan.map(item => ({id: item.menuItemId, role: item.role, parentId: item.parentId}))).toEqual([
            {id: selectionGroup, role: 'group', parentId: undefined},
            {id: contextMenuItemId('selection', 'translateSelection'), role: 'child', parentId: selectionGroup},
            {id: contextMenuItemId('selection', 'toggleSite'), role: 'child', parentId: selectionGroup},
            {id: pageGroup, role: 'group', parentId: undefined},
            {id: contextMenuItemId('page', 'translatePage'), role: 'child', parentId: pageGroup},
            {id: contextMenuItemId('page', 'translateArea'), role: 'child', parentId: pageGroup},
            {id: contextMenuItemId('page', 'toggleSite'), role: 'child', parentId: pageGroup},
            {id: contextMenuItemId('image', 'translateImage'), role: 'standalone', parentId: undefined},
        ]);
        expect(CONTEXT_MENU_BUCKET_CONTEXTS.page).toEqual(['page']);
        expect(CONTEXT_MENU_BUCKET_CONTEXTS.page).not.toContain('link');
    });

    it('关掉某个场景的全部入口后该场景不再创建菜单', () => {
        const items = titlesFor({translateSelection: false, translatePage: false});
        expect(items.map((item) => item.bucket)).toEqual(['image']);
        expect(buildContextMenuPlan(toggles({}, {...ALL_AVAILABLE, imageTranslation: false}))
            .some((item) => item.bucket === 'image')).toBe(false);
    });

    it('页面翻译中显示停止翻译，已翻译时改为显示页面原文，均保留快捷键提示', () => {
        const translating = titlesFor({}, {isTranslated: true, isTranslating: true, isSiteDisabled: false});
        expect(translating.find((item) => item.id === contextMenuItemId('page', 'translatePage'))!.title)
            .toBe('停止翻译 · Option+T');
        const translated = titlesFor({}, {isTranslated: true, isTranslating: false, isSiteDisabled: false});
        expect(translated.find((item) => item.id === contextMenuItemId('page', 'translatePage'))!.title)
            .toBe('显示页面原文 · Option+T');
        expect(translated.some((item) => item.id === contextMenuItemId('selection', 'translatePage'))).toBe(false);
    });

    it('PDF 页显示阅读器入口并隐藏图片与区域翻译，不可翻译页自动隐藏全部入口，文档阅读页仅保留选区翻译', () => {
        const pdf = titlesFor({translateArea: true, toggleSite: true}, {isTranslated: false, isSiteDisabled: false, pageKind: 'pdf'});
        expect(pdf.find(item => item.id === contextMenuItemId('page', 'translatePage'))).toMatchObject({visible: true, title: '在阅读器中翻译 PDF'});
        expect(pdf.find(item => item.id === contextMenuItemId('page', 'translateArea'))!.visible).toBe(false);
        expect(pdf.find(item => item.id === contextMenuItemId('page', 'toggleSite'))!.visible).toBe(true);
        expect(pdf.find(item => item.id === contextMenuItemId('image', 'translateImage'))!.visible).toBe(false);
        expect(pdf.find(item => item.id === contextMenuItemId('selection', 'translateSelection'))!.visible).toBe(true);

        const unsupported = titlesFor({translateArea: true}, {isTranslated: false, isSiteDisabled: false, pageKind: 'unsupported'});
        expect(unsupported.every(item => item.visible === false)).toBe(true);

        const reader = titlesFor({translateArea: true, toggleSite: true}, {isTranslated: false, isSiteDisabled: false, pageKind: 'documentReader'});
        expect(reader.filter(item => item.visible).map(item => item.id)).toEqual([
            contextMenuItemId('selection', 'group'),
            contextMenuItemId('selection', 'translateSelection'),
        ]);
    });

    it('只启用网站开关时它作为一级入口，文案说明会停用当前网站', () => {
        const items = titlesFor({translatePage: false, translateSelection: false, toggleSite: true});
        expect(items.find((item) => item.bucket === 'page')).toEqual({
            id: contextMenuItemId('page', 'toggleSite'),
            bucket: 'page',
            role: 'standalone',
            visible: true,
            action: 'toggleSite',
            title: '不再翻译此网站',
        });
    });
});

describe('网站被关闭时的菜单出口', () => {
    const disabled = {isTranslated: false, isSiteDisabled: true};

    it('选区直达项改为恢复网站的出口', () => {
        const items = titlesFor({}, disabled);
        const selection = items.filter((item) => item.bucket === 'selection');
        expect(selection.filter((item) => item.visible).map((item) => item.title))
            .toEqual(['恢复在此网站使用']);
    });

    it('一级直达项改写为恢复网站，图片场景无处可恢复则直接隐藏', () => {
        const items = titlesFor({}, disabled);
        expect(items.find((item) => item.bucket === 'page')).toEqual({
            id: contextMenuItemId('page', 'translatePage'),
            bucket: 'page',
            role: 'standalone',
            visible: true,
            action: 'toggleSite',
            title: '恢复在此网站使用',
        });
        const image = items.find((item) => item.bucket === 'image')!;
        expect(image.visible).toBe(false);
        expect(image.action).toBe('translateImage');
    });

    it('多入口分组在网站停用时折叠为停用标题与单一恢复子项', () => {
        const withExplicitToggle = titlesFor({translateArea: true, toggleSite: true}, disabled);
        expect(withExplicitToggle.filter(item => item.bucket === 'page' && item.visible).map(item => ({id: item.id, title: item.title, action: item.action}))).toEqual([
            {id: contextMenuItemId('page', 'group'), title: '流畅阅读（此网站已关闭）', action: null},
            {id: contextMenuItemId('page', 'toggleSite'), title: '恢复在此网站使用', action: 'toggleSite'},
        ]);
        const withoutExplicitToggle = titlesFor({translateArea: true}, disabled);
        expect(withoutExplicitToggle.filter(item => item.bucket === 'page' && item.visible).map(item => ({id: item.id, title: item.title, action: item.action}))).toEqual([
            {id: contextMenuItemId('page', 'group'), title: '流畅阅读（此网站已关闭）', action: null},
            {id: contextMenuItemId('page', 'translatePage'), title: '恢复在此网站使用', action: 'toggleSite'},
        ]);
        const disabledPdfGroup = titlesFor({translateArea: true, toggleSite: true}, {isTranslated: false, isSiteDisabled: true, pageKind: 'pdf'});
        expect(disabledPdfGroup.filter(item => item.bucket === 'page' && item.visible).map(item => ({id: item.id, title: item.title, action: item.action}))).toEqual([
            {id: contextMenuItemId('page', 'group'), title: '流畅阅读（此网站已关闭）', action: null},
            {id: contextMenuItemId('page', 'toggleSite'), title: '恢复在此网站使用', action: 'toggleSite'},
        ]);
    });

    it('用户已启用网站开关时它保持可见，不因兜底而重复出现', () => {
        const items = titlesFor({translatePage: false, toggleSite: true}, NEUTRAL);
        const pageToggle = items.filter((item) => item.bucket === 'page' && item.action === 'toggleSite');
        expect(pageToggle).toHaveLength(1);
        expect(pageToggle[0].visible).toBe(true);
    });
});

describe('右键菜单标题渲染', () => {
    function presentation(overrides: Partial<ContextMenuItemPresentation> = {}): ContextMenuItemPresentation {
        return {
            menuItemId: 'preview',
            visible: true,
            action: 'translatePage',
            title: {role: 'standalone', state: 'translate', withTargetLanguage: false, withShortcut: true},
            ...overrides,
        } as ContextMenuItemPresentation;
    }

    it('启用快捷键提示时仅拼接快捷键，不拼接目标语言与品牌前缀', () => {
        expect(renderContextMenuTitle(presentation(), ZH_CONTEXT)).toBe('翻译全文 · Option+T');
        expect(renderContextMenuTitle(presentation(), {...ZH_CONTEXT, targetLanguage: '', shortcut: ''}))
            .toBe('翻译全文');
        expect(renderContextMenuTitle(presentation({
            title: {role: 'standalone', state: 'translate', withTargetLanguage: false, withShortcut: false},
            action: 'translateArea',
        }), ZH_CONTEXT)).toBe('截图翻译屏幕区域');
    });

    it('缺少动作时按整页翻译兜底，并正确渲染分组与状态文案', () => {
        expect(renderContextMenuTitle(presentation({
            action: null,
            title: {role: 'standalone', state: 'translate', withTargetLanguage: false, withShortcut: false},
        }), ZH_CONTEXT)).toBe('翻译全文');
        expect(renderContextMenuTitle(presentation({
            action: null,
            title: {role: 'group', state: 'group', withTargetLanguage: false, withShortcut: false},
        }), ZH_CONTEXT)).toBe('流畅阅读');
        expect(renderContextMenuTitle(presentation({
            title: {role: 'standalone', state: 'openPdf', withTargetLanguage: false, withShortcut: false},
        }), ZH_CONTEXT)).toBe('在阅读器中翻译 PDF');
    });

    it('目标语言变化不影响标题，快捷键变化即时体现', () => {
        expect(renderContextMenuTitle(presentation(), {...ZH_CONTEXT, targetLanguage: 'Deutsch', shortcut: '⌃P'})).toBe('翻译全文 · ⌃P');
    });
});

describe('页面类型分类与站点停用判断', () => {
    it('准确区分普通网页、在线 PDF、扩展阅读页与浏览器内部/商店页', () => {
        const reader = 'chrome-extension://ext/document.html';
        expect(classifyContextMenuPageKind(undefined, reader)).toBe('web');
        expect(classifyContextMenuPageKind('https://example.com/article', reader)).toBe('web');
        expect(classifyContextMenuPageKind('file:///Users/test/demo.html', reader)).toBe('web');
        expect(classifyContextMenuPageKind('https://arxiv.org/pdf/1706.03762', reader)).toBe('pdf');
        expect(classifyContextMenuPageKind('https://example.com/paper.pdf?download=1', reader)).toBe('pdf');
        expect(classifyContextMenuPageKind(`${reader}#pdf=https://example.com/a.pdf`, reader)).toBe('documentReader');
        for (const url of [
            'chrome://extensions',
            'edge://settings',
            'about:blank',
            'chrome-extension://ext/options.html',
            'view-source:https://example.com/',
            'https://chromewebstore.google.com/detail/abc',
            'https://chrome.google.com/webstore/category/extensions',
            'https://microsoftedge.microsoft.com/addons/detail/abc',
            'https://addons.mozilla.org/en-US/firefox/',
            'not a url',
        ]) {
            expect(classifyContextMenuPageKind(url, reader), url).toBe('unsupported');
        }
    });

    it('存在站点域名时以禁用名单为准（支持精确与通配），无域名时沿用回退状态', () => {
        expect(resolveContextMenuSiteDisabled('https://sub.example.com/', false, ['*.example.com'])).toBe(true);
        expect(resolveContextMenuSiteDisabled('https://sub.example.com/', false, ['sub.example.com'])).toBe(true);
        expect(resolveContextMenuSiteDisabled('https://sub.example.com/', false, ['example.com'])).toBe(false);
        expect(resolveContextMenuSiteDisabled('https://sub.example.com/', true, [])).toBe(false);
        expect(resolveContextMenuSiteDisabled(undefined, true, [])).toBe(true);
        expect(resolveContextMenuSiteDisabled('file:///tmp/a.html', true, [])).toBe(true);
        vi.stubGlobal('browser', undefined);
        expect(getDocumentReaderBaseUrl()).toBe('');
        vi.stubGlobal('browser', {runtime: {getURL: () => 'chrome-extension://ext/document.html?x=1'}});
        expect(getDocumentReaderBaseUrl()).toBe('chrome-extension://ext/document.html');
    });
});

describe('右键菜单设置快照', () => {
    it('汇总入口开关、界面语言和快捷键提示，不计算目标语言', () => {
        const snapshot = readContextMenuSettings();
        expect(snapshot.enabled).toBe(true);
        expect(snapshot.toggles.translateSelection).toBe(true);
        expect(snapshot.titleContext.language).toBe('zh-CN');
        expect(snapshot.titleContext.targetLanguage).toBe('');
        expect(snapshot.titleContext.shortcut).toMatch(/^(?:Alt\+T|⌥T)$/u);
        expect(snapshot.signature).toBe(readContextMenuSettings().signature);
    });

    it('仅右键触发仍保留选区菜单入口', () => {
        state.config.selectionTranslatorTrigger = 'contextMenu';
        const snapshot = readContextMenuSettings();
        expect(snapshot.enabled).toBe(true);
        expect(snapshot.toggles.translateSelection).toBe(true);
        expect(buildContextMenuPlan(snapshot.toggles).find((item) => item.bucket === 'selection')?.menuItemId)
            .toBe(contextMenuItemId('selection', 'translateSelection'));
    });

    it('关闭显示偏好后标题不再携带语言与快捷键', () => {
        state.config.contextMenuShowTargetLanguage = false;
        state.config.contextMenuShowShortcut = false;
        const snapshot = readContextMenuSettings();
        expect(snapshot.display).toEqual({showTargetLanguage: false, showShortcut: false});
        expect(snapshot.titleContext).toEqual({language: 'zh-CN', targetLanguage: '', shortcut: ''});
    });

    it('快捷键为空或无法解析时不展示快捷键', () => {
        state.config.floatingBallHotkey = 'none';
        expect(readContextMenuSettings().titleContext.shortcut).toBe('');
        state.config.floatingBallHotkey = 'custom';
        state.config.customFloatingBallHotkey = 'Alt+不存在的键';
        expect(readContextMenuSettings().titleContext.shortcut).toBe('');
    });

    it('跨平台快捷键格式在 macOS、Windows 与无 navigator 环境下均正确格式化', () => {
        state.config.floatingBallHotkey = 'Alt+T';
        vi.stubGlobal('navigator', {platform: 'MacIntel'});
        expect(readContextMenuSettings().titleContext.shortcut).toBe('⌥T');
        vi.stubGlobal('navigator', {platform: 'Win32'});
        expect(readContextMenuSettings().titleContext.shortcut).toBe('Alt+T');
        vi.stubGlobal('navigator', undefined);
        expect(readContextMenuSettings().titleContext.shortcut).toBe('Alt+T');
    });

    it('扩展总开关或右键开关关闭时整套菜单不再创建', () => {
        state.config.contextMenuEnabled = false;
        expect(readContextMenuSettings().enabled).toBe(false);
        Object.assign(state.config, {contextMenuEnabled: true, on: false});
        const snapshot = readContextMenuSettings();
        expect(snapshot.enabled).toBe(false);
        expect(snapshot.toggles.translateSelection).toBe(false);
        expect(snapshot.toggles.translateArea).toBe(false);
    });

    it('划词、圈选与图片入口分别跟随各自功能开关和浏览器能力', () => {
        state.config.selectionTranslatorMode = 'disabled';
        expect(readContextMenuSettings().toggles.translateSelection).toBe(false);
        state.config.selectionTranslatorMode = 'bilingual';
        state.config.disableSelectionTranslator = true;
        expect(readContextMenuSettings().toggles.translateSelection).toBe(false);
        state.config.selectionAreaEnabled = false;
        expect(readContextMenuSettings().toggles.translateArea).toBe(false);
        state.capability.areaTranslation = false;
        expect(readContextMenuSettings().toggles.translateArea).toBe(false);
        expect(imageMenuEnabled()).toBe(true);
        state.config.imageTranslationContextMenuEnabled = false;
        expect(readContextMenuSettings().toggles.translateImage).toBe(false);
        Object.assign(state.config, {imageTranslationContextMenuEnabled: true, disableImageTranslator: true});
        expect(imageMenuEnabled()).toBe(false);
        Object.assign(state.config, {disableImageTranslator: false});
        state.capability.imageTranslation = false;
        expect(imageMenuEnabled()).toBe(false);
    });
});

describe('右键菜单动作执行', () => {
    it.each(['success', 'disabled'] as const)('文档页划词右键通过带目标页 ID 的 runtime 消息回复 %s', async status => {
        const sendMessage = vi.fn(async () => ({status})), tabMessage = vi.fn();
        vi.stubGlobal('browser', {tabs: {sendMessage: tabMessage}, runtime: {sendMessage, getURL: () => 'chrome-extension://test/document.html'}});
        expect(await runContextMenuAction('translateSelection', 12, {}, {url: 'chrome-extension://test/document.html#pdf=source'}, false)).toEqual({handled: status === 'success'});
        expect(sendMessage).toHaveBeenCalledWith({type: 'documentSelectionTranslate', tabId: 12});
        expect(tabMessage).not.toHaveBeenCalled();
    });
    it('原生在线 PDF 的整页入口仍打开阅读器，不向内部查看器发消息', async () => {
        const sendMessage = vi.fn(), create = vi.fn().mockResolvedValue({id: 8});
        vi.stubGlobal('browser', {tabs: {sendMessage, create}, runtime: {getURL: () => 'chrome-extension://test/document.html'}});
        const source = 'https://arxiv.org/pdf/1706.03762';
        expect(await runContextMenuAction('translatePage', 7, {pageUrl: 'chrome-extension://native-pdf/index.html'}, {id: 7, url: source}, false))
            .toEqual({handled: true});
        expect(create).toHaveBeenCalledWith({url: `chrome-extension://test/document.html#pdf=${encodeURIComponent(source)}`});
        expect(sendMessage).not.toHaveBeenCalled();
        expect(state.openPdfSelection).not.toHaveBeenCalled();
    });

    it.each([true, false])('原生 PDF 划词交接本次菜单文本，窗口打开结果 %s 如实返回', async handled => {
        const sendMessage = vi.fn(), create = vi.fn();
        vi.stubGlobal('browser', {tabs: {sendMessage, create}});
        state.openPdfSelection.mockResolvedValue(handled);
        const source = 'https://www.usenix.org/system/files/conference/fast27/fast27spring_prepub-kong.pdf';
        const text = 'Time series databases (TSDBs) are crucial for performance';
        expect(await runContextMenuAction('translateSelection', 7, {pageUrl: 'chrome-extension://native-pdf/index.html', selectionText: text}, {id: 7, url: source, title: 'PromTCS'}, false))
            .toEqual(handled ? {handled: true} : {handled: false, reason: 'selectionUnavailable'});
        expect(state.openPdfSelection).toHaveBeenCalledWith({text, sourceUrl: source, title: 'PromTCS'}, 7);
        expect(sendMessage).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    });

    it('原生 PDF 菜单没有选区时不改为打开整份阅读器', async () => {
        const create = vi.fn(); vi.stubGlobal('browser', {tabs: {create}});
        state.openPdfSelection.mockResolvedValue(false);
        expect(await runContextMenuAction('translateSelection', 7, {pageUrl: 'https://example.com/paper.pdf'}, {}, false)).toEqual({handled: false, reason: 'selectionUnavailable'});
        expect(state.openPdfSelection).toHaveBeenCalledWith({text: '', sourceUrl: 'https://example.com/paper.pdf', title: ''}, 7);
        expect(create).not.toHaveBeenCalled();
    });

    it.each([{on: false}, {disableSelectionTranslator: true}, {selectionTranslatorMode: 'disabled'}, {disabledExtensionDomains: ['*.usenix.org']}])('原生查看器外壳也遵守源站与划词开关 %j', async change => {
        vi.stubGlobal('browser', {tabs: {}});
        Object.assign(state.config, change);
        expect(await runContextMenuAction('translateSelection', 7, {pageUrl: 'chrome-extension://native-pdf/index.html', selectionText: 'selected text'}, {url: 'https://www.usenix.org/paper.pdf'}, false))
            .toEqual({handled: false, reason: 'disabled'});
        expect(state.openPdfSelection).not.toHaveBeenCalled();
    });

    it('嵌入 PDF 的选区入口使用 frame 源，整页入口继续作用于普通宿主页', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success', isTranslated: true}), create = vi.fn().mockResolvedValue({});
        vi.stubGlobal('browser', {tabs: {sendMessage, create}, runtime: {getURL: () => 'chrome-extension://test/document.html'}});
        const source = 'https://cdn.example.com/book.pdf?download=1', pageUrl = 'https://example.com/article';
        await runContextMenuAction('translateSelection', 7, {frameId: 3, frameUrl: source, pageUrl, selectionText: 'selected PDF text'}, {id: 7, url: pageUrl}, false);
        expect(state.openPdfSelection).toHaveBeenCalledWith({text: 'selected PDF text', sourceUrl: source, title: ''}, 7);
        expect(create).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        await runContextMenuAction('translatePage', 7, {frameId: 3, frameUrl: source, pageUrl}, {id: 7, url: pageUrl}, false);
        expect(create).not.toHaveBeenCalled();
        expect(sendMessage).toHaveBeenCalledWith(7, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0});
    });

    it('原生 PDF 右键在支持侧边栏时同步直接触发侧边栏打开并记录异常，不支持或无效时回落常规流程', async () => {
        const menuId = contextMenuItemId('selection', 'translateSelection');
        const source = 'https://arxiv.org/pdf/1706.03762v7.pdf';
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, {id: 7, url: source})).toBe(false);

        state.canOpenSidepanel.mockReturnValue(true);
        expect(handleNativePdfSelectionMenuClick({menuItemId: contextMenuItemId('page', 'translatePage'), selectionText: 'hello'}, {id: 7, url: source})).toBe(false);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, undefined)).toBe(false);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, {id: -1, url: source})).toBe(false);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, {id: 7, url: 'https://example.com/article'})).toBe(false);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: '   '}, {id: 7, url: source})).toBe(false);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId}, {id: 7, url: source})).toBe(false);

        state.config.disabledExtensionDomains = ['arxiv.org'];
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, {id: 7, url: source})).toBe(false);
        state.config.disabledExtensionDomains = [];

        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello', pageUrl: 'chrome-extension://pdf/index.html'}, {id: 7, url: source, title: 'Attention'})).toBe(true);
        expect(state.openPdfSelection).toHaveBeenCalledWith({text: 'hello', sourceUrl: source, title: 'Attention'}, 7);

        const error = new Error('sidepanel failed');
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        state.openPdfSelection.mockRejectedValueOnce(error);
        expect(handleNativePdfSelectionMenuClick({menuItemId: menuId, selectionText: 'hello'}, {id: 7, url: source})).toBe(true);
        await Promise.resolve();
        expect(log).toHaveBeenCalledWith('[FluentRead] 原生 PDF 划词侧边栏打开失败', error);
    });

    it('图片、圈选和本地 file PDF 不借原生 PDF 分流发起跨域加载', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success'}), create = vi.fn();
        vi.stubGlobal('browser', {tabs: {sendMessage, create}});
        for (const action of ['translateImage', 'translateArea'] as const) {
            await runContextMenuAction(action, 7, {pageUrl: 'https://example.com/book.pdf'}, {id: 7}, false);
        }
        await runContextMenuAction('translatePage', 7, {pageUrl: 'file:///Users/test/book.pdf'}, {id: 7}, false);
        expect(create).not.toHaveBeenCalled();
        expect(sendMessage).toHaveBeenCalledTimes(3);
    });

    it('PDF 阅读器创建失败向调用方传递失败，不伪造原页翻译状态', async () => {
        const sendMessage = vi.fn(), create = vi.fn().mockRejectedValue(new Error('Tab creation failed'));
        vi.stubGlobal('browser', {tabs: {sendMessage, create}, runtime: {getURL: () => 'chrome-extension://test/document.html'}});
        await expect(runContextMenuAction('translatePage', 7, {pageUrl: 'https://example.com/book.pdf'}, {id: 7}, true))
            .rejects.toThrow('Tab creation failed');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it('划词、圈选和图片只发往用户右键所在的 frame', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success'});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        await runContextMenuAction('translateSelection', 7, {frameId: 3}, {id: 7}, false);
        expect(sendMessage).toHaveBeenLastCalledWith(7, {type: 'contextMenuTranslate', action: 'selection'}, {frameId: 3});
        await runContextMenuAction('translateArea', 7, {}, {id: 7}, false);
        expect(sendMessage).toHaveBeenLastCalledWith(7, {type: 'contextMenuTranslate', action: 'area'}, {frameId: 0});
        const image = await runContextMenuAction('translateImage', 7, {frameId: -1, srcUrl: 'https://img.test/a.png'}, {id: 7}, false);
        expect(sendMessage).toHaveBeenLastCalledWith(7, {type: 'contextMenuTranslateImage', srcUrl: 'https://img.test/a.png'}, {frameId: 0});
        expect(image).toEqual({handled: true});
    });

    it('把浏览器的选区文本仅转发到点击所在 frame', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success'});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        expect(await runContextMenuAction('translateSelection', 7, {frameId: 3, selectionText: 'Selected text'}, {id: 7}, false)).toEqual({handled: true});
        expect(sendMessage).toHaveBeenCalledWith(7, {type: 'contextMenuTranslate', action: 'selection', selectionText: 'Selected text'}, {frameId: 3});
    });

    it.each([
        ['translateSelection', undefined, 'selectionUnavailable'],
        ['translateSelection', {status: 'failed'}, 'selectionUnavailable'],
        ['translateArea', {status: 'failed'}, 'areaUnavailable'],
        ['translateImage', {}, 'imageUnavailable'],
        ['translateImage', {status: 'disabled'}, 'disabled'],
        ['translateArea', {status: 'disabled'}, 'disabled'],
    ] as const)('%s 对未成功的回复 %j 据实返回失败原因', async (action, response, reason) => {
        vi.stubGlobal('browser', {tabs: {sendMessage: vi.fn().mockResolvedValue(response)}});
        expect(await runContextMenuAction(action, 7, {}, {id: 7}, false)).toEqual({handled: false, reason});
    });

    it('整页翻译与恢复原文始终作用于顶层文档，并回传新的翻译状态', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success', isTranslated: true, toolbarStatus: 'translating'});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        expect(await runContextMenuAction('translatePage', 4, {frameId: 2}, {id: 4}, false))
            .toEqual({handled: true, isTranslated: true, toolbarStatus: 'translating'});
        expect(sendMessage).toHaveBeenLastCalledWith(4, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0});
        sendMessage.mockResolvedValue({status: 'success'});
        expect(await runContextMenuAction('translatePage', 4, {}, {id: 4}, true))
            .toEqual({handled: true, isTranslated: false});
        expect(sendMessage).toHaveBeenLastCalledWith(4, {type: 'contextMenuTranslate', action: 'restore'}, {frameId: 0});
        sendMessage.mockResolvedValue({status: 'disabled'});
        expect(await runContextMenuAction('translatePage', 4, {}, {id: 4}, false)).toEqual({handled: false});
    });

    it('网站开关按精确主机切换并支持移除命中的通配禁用规则，经 saveConfig 持久化并回传状态', async () => {
        state.saveConfig.mockClear();
        expect(await toggleSiteExtensionDisabled({}, {})).toEqual({handled: false});
        expect(await toggleSiteExtensionDisabled({pageUrl: 'chrome://extensions'}, {})).toEqual({handled: false});
        expect(state.saveConfig).not.toHaveBeenCalled();
        expect(await runContextMenuAction('toggleSite', 1, {pageUrl: 'https://news.example.com/a'}, {id: 1}, false))
            .toEqual({handled: true, isSiteDisabled: true, isTranslated: false});
        expect(state.saveConfig).toHaveBeenLastCalledWith(
            expect.objectContaining({disabledExtensionDomains: ['news.example.com']}),
            {recordHistory: true},
        );
        expect(state.config.disabledExtensionDomains).toEqual(['news.example.com']);
        // 兄弟子域 www.example.com 不受精确主机 news.example.com 影响；在同主机再次切换可恢复
        expect(await toggleSiteExtensionDisabled({}, {url: 'https://news.example.com/b'}))
            .toEqual({handled: true, isSiteDisabled: false, isTranslated: undefined});
        expect(state.config.disabledExtensionDomains).toEqual([]);
        // 若被通配规则 *.example.com 禁用，在子域点击恢复可移出通配规则
        state.config.disabledExtensionDomains = ['*.example.com'];
        expect(await toggleSiteExtensionDisabled({}, {url: 'https://www.example.com/b'}))
            .toEqual({handled: true, isSiteDisabled: false, isTranslated: undefined});
        expect(state.config.disabledExtensionDomains).toEqual([]);
        expect(state.saveConfig).toHaveBeenCalledTimes(3);
    });

    it('网站开关并发点击在配置队列内串行读取最新名单', async () => {
        state.config.disabledExtensionDomains = [];
        const [first, second] = await Promise.all([
            toggleSiteExtensionDisabled({pageUrl: 'https://a.example.com/'}, {}),
            toggleSiteExtensionDisabled({pageUrl: 'https://other.test/'}, {}),
        ]);
        expect(first).toMatchObject({isSiteDisabled: true});
        expect(second).toMatchObject({isSiteDisabled: true});
        expect(state.config.disabledExtensionDomains).toEqual(['a.example.com', 'other.test']);
    });
});

describe('后台右键菜单生命周期', () => {
    const event = () => ({addListener: vi.fn()});

    function stubBrowser() {
        const api = {
            contextMenus: {create: vi.fn(), removeAll: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined), onClicked: event()},
            runtime: {getManifest: () => ({manifest_version: 3})},
            tabs: {query: vi.fn().mockResolvedValue([{id: 9}]), sendMessage: vi.fn().mockResolvedValue({status: 'success', isTranslated: true}), onActivated: event(), onUpdated: event(), onRemoved: event()},
        };
        vi.stubGlobal('browser', api);
        return api;
    }

    async function settle(times = 100): Promise<void> {
        for (let index = 0; index < times; index += 1) await Promise.resolve();
    }

    async function install() {
        const {installBackgroundContextMenus} = await import('@/src/app/background/contextMenuRuntime');
        const {TabTranslationStateStore} = await import('@/src/app/background/tabTranslationState');
        return installBackgroundContextMenus(new TabTranslationStateStore());
    }

    it('只创建一级条目，页面上下文不包含链接', async () => {
        const api = stubBrowser();
        await install();
        await settle();
        const created = api.contextMenus.create.mock.calls
            .map((call: unknown[]) => call[0] as Record<string, unknown>);
        expect(created.map((menu) => menu.id)).toEqual([
            contextMenuItemId('selection', 'translateSelection'),
            contextMenuItemId('page', 'translatePage'),
            contextMenuItemId('image', 'translateImage'),
        ]);
        expect(created[0]).toMatchObject({contexts: ['selection'], title: '翻译选中文本'});
        expect(created.every((menu) => !menu.parentId)).toBe(true);
        expect(created[1].contexts).toEqual(['page']);
    });

    it('设置变化才重建菜单，无关配置变化不重复创建', async () => {
        const api = stubBrowser();
        await install();
        await settle();
        api.contextMenus.create.mockClear();
        subscriptions.at(-1)!(state.config);
        await settle();
        expect(api.contextMenus.create).not.toHaveBeenCalled();
        state.config.contextMenuEntries = {translatePage: false, translateArea: true, toggleSite: true};
        subscriptions.at(-1)!(state.config);
        await settle();
        expect(api.contextMenus.create.mock.calls.map((call: unknown[]) => (call[0] as Record<string, unknown>).id)).toContain(
            contextMenuItemId('page', 'translateArea'),
        );
    });

    it('关闭网页右键菜单后，丢弃旧网页菜单点击', async () => {
        const api = stubBrowser();
        await install();
        await settle();
        api.contextMenus.create.mockClear();
        state.config.contextMenuEnabled = false;
        subscriptions.at(-1)!(state.config);
        await settle();
        expect(api.contextMenus.create).not.toHaveBeenCalled();
        const [handler] = api.contextMenus.onClicked.addListener.mock.calls[0];
        handler({menuItemId: contextMenuItemId('page', 'translatePage')}, {id: 9});
        await settle();
        expect(api.tabs.sendMessage).not.toHaveBeenCalledWith(9, expect.objectContaining({action: 'fullPage'}));
    });

    it('点击整页入口后按 content 回复刷新标题', async () => {
        const api = stubBrowser();
        api.tabs.sendMessage.mockImplementation(async (_tabId: number, message: {type: string}) => ({
            status: 'success',
            isSiteDisabled: false,
            isTranslated: message.type === 'contextMenuTranslate',
        }));
        await install();
        await settle();
        api.contextMenus.update.mockClear();
        const [handler] = api.contextMenus.onClicked.addListener.mock.calls[0];
        handler({menuItemId: contextMenuItemId('page', 'translatePage')}, {id: 9});
        await settle();
        expect(api.tabs.sendMessage).toHaveBeenCalledWith(9, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0});
        expect(api.contextMenus.update).toHaveBeenCalledWith(
            contextMenuItemId('page', 'translatePage'),
            {title: expect.stringMatching(/^显示页面原文 · (?:Alt\+T|⌥T)$/u), visible: true},
        );
    });

    it('不支持右键菜单的浏览器不安装菜单，但仍维护标签页状态', async () => {
        vi.stubGlobal('browser', {tabs: {query: vi.fn().mockResolvedValue([]), onActivated: event(), onUpdated: event(), onRemoved: event()}});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const runtime = await install();
        expect(runtime.isSupported).toBe(false);
        await expect(runtime.update(1)).resolves.toBeUndefined();
    });

    it('右键菜单命名空间只有部分方法时不阻断后台启动', async () => {
        const create = vi.fn();
        vi.stubGlobal('browser', {
            contextMenus: {create},
            tabs: {query: vi.fn().mockResolvedValue([]), onActivated: event(), onUpdated: event(), onRemoved: event()},
        });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const runtime = await install();
        expect(runtime.isSupported).toBe(false);
        expect(create).not.toHaveBeenCalled();
        await expect(runtime.update(1)).resolves.toBeUndefined();
    });

    it('Thunderbird 即使暴露完整网页菜单接口也只使用邮件工具栏', async () => {
        const api = stubBrowser();
        state.capability.browser = 'thunderbird';
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const runtime = await install();
        await settle();
        expect(runtime.isSupported).toBe(false);
        expect(api.contextMenus.create).not.toHaveBeenCalled();
        expect(api.contextMenus.onClicked.addListener).not.toHaveBeenCalled();
    });
});

describe('内容脚本右键触发桥', () => {
    it('未挂载覆盖层时如实返回失败，挂载后转交当前实例', () => {
        expect(translateSelectionFromContextMenu()).toBe(false);
        expect(startAreaTranslationFromContextMenu()).toBe(false);

        const openCard = vi.fn().mockReturnValue(true);
        const releaseSelection = setSelectionContextMenuHandler(openCard);
        const beginSelection = vi.fn().mockReturnValue(false);
        const releaseArea = setAreaContextMenuHandler(beginSelection);
        expect(translateSelectionFromContextMenu()).toBe(true);
        expect(startAreaTranslationFromContextMenu()).toBe(false);

        releaseSelection();
        releaseArea();
        expect(translateSelectionFromContextMenu()).toBe(false);
        expect(startAreaTranslationFromContextMenu()).toBe(false);
    });

    it('旧实例的注销句柄不会清掉后一次挂载注册的处理函数', () => {
        const releaseFirst = setSelectionContextMenuHandler(() => false);
        setSelectionContextMenuHandler(() => true);
        releaseFirst();
        expect(translateSelectionFromContextMenu()).toBe(true);

        const releaseFirstArea = setAreaContextMenuHandler(() => false);
        setAreaContextMenuHandler(() => true);
        releaseFirstArea();
        expect(startAreaTranslationFromContextMenu()).toBe(true);
    });
});


describe('右键失败反馈交付', () => {
    it('只接受有限原因，不展示任意异常或选区文本', () => {
        for (const reason of ['selectionUnavailable', 'imageUnavailable', 'areaUnavailable', 'disabled', 'unavailable', 'failed']) {
            expect(isContextMenuFailureReason(reason)).toBe(true);
        }
        for (const value of [null, {}, 42, '', 'Unknown API key: secret']) expect(isContextMenuFailureReason(value)).toBe(false);
    });
    it('在原 frame 成功显示时不重复向顶层提示', async () => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success'});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        await reportContextMenuFailure(7, {frameId: 3, selectionText: 'private text'}, 'selectionUnavailable', () => true);
        expect(sendMessage).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledWith(7, {type: 'contextMenuNotice', reason: 'selectionUnavailable'}, {frameId: 3});
    });
    it.each([undefined, {status: 'failed'}, 'rejected'])('子 frame 无法交付 %j 时向顶层显示一次', async result => {
        const sendMessage = vi.fn().mockResolvedValue({status: 'success'});
        if (result === 'rejected') sendMessage.mockRejectedValueOnce(new Error('Frame removed'));
        else sendMessage.mockResolvedValueOnce(result);
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        await reportContextMenuFailure(7, {frameId: 3}, 'unavailable', () => true);
        expect(sendMessage).toHaveBeenCalledTimes(2);
        expect(sendMessage).toHaveBeenLastCalledWith(7, {type: 'contextMenuNotice', reason: 'unavailable'}, {frameId: 0});
    });
    it.each([undefined, -1, 0, 1.5])('无效或顶层 frame %s 只尝试顶层一次，接收者不存在受控结束', async frameId => {
        const sendMessage = vi.fn().mockRejectedValue(new Error('No receiver'));
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        await reportContextMenuFailure(7, {frameId}, 'unavailable', () => true);
        expect(sendMessage).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledWith(7, {type: 'contextMenuNotice', reason: 'unavailable'}, {frameId: 0});
    });
    it('导航使文档失效后不把提示发送到新页面', async () => {
        let current = true;
        const sendMessage = vi.fn().mockImplementation(async () => {current = false; return undefined;});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        await reportContextMenuFailure(7, {frameId: 3}, 'unavailable', () => current);
        expect(sendMessage).toHaveBeenCalledOnce();
        sendMessage.mockClear();
        await reportContextMenuFailure(7, {}, 'failed', () => false);
        expect(sendMessage).not.toHaveBeenCalled();
    });
});


describe('右键消息等待期限', () => {
    it('成功和拒绝都立即释放计时器', async () => {
        vi.useFakeTimers();
        expect(await withContextMenuDeadline(Promise.resolve('ready'), 3000)).toBe('ready');
        expect(vi.getTimerCount()).toBe(0);
        await expect(withContextMenuDeadline(Promise.reject(new Error('closed')), 3000)).rejects.toThrow('closed');
        expect(vi.getTimerCount()).toBe(0);
    });
    it('超时结束等待，迟到回复不复活已经拒绝的动作', async () => {
        vi.useFakeTimers();
        let resolve!: (value: string) => void;
        const request = new Promise<string>(release => {resolve = release;});
        const result = withContextMenuDeadline(request, 3000);
        const rejected = expect(result).rejects.toThrow('Context menu response timed out');
        await vi.advanceTimersByTimeAsync(3000);
        await rejected;
        resolve('late');
        await Promise.resolve();
        expect(vi.getTimerCount()).toBe(0);
    });
    it('通知没有回复也会按期限退回顶层，且不重发翻译动作', async () => {
        vi.useFakeTimers();
        const sendMessage = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({status: 'success'});
        vi.stubGlobal('browser', {tabs: {sendMessage}});
        const result = reportContextMenuFailure(7, {frameId: 3}, 'unavailable', () => true);
        await vi.advanceTimersByTimeAsync(1500);
        await result;
        expect(sendMessage).toHaveBeenCalledTimes(2);
        expect(sendMessage.mock.calls.map(call => call[1].type)).toEqual(['contextMenuNotice', 'contextMenuNotice']);
        expect(vi.getTimerCount()).toBe(0);
    });
});


it('右键操作反馈与动态状态文案在六种非中文界面中完整本地化', async () => {
    const {UI_LANGUAGE_BUNDLES, registerAllUiLanguageBundles} = await import('./helpers/uiLanguageBundles');
    const {translate} = await import('@/src/core/i18n');
    registerAllUiLanguageBundles();
    for (const [language, bundle] of Object.entries(UI_LANGUAGE_BUNDLES)) {
        for (const key of [
            'contextMenu.stopTranslating',
            'contextMenu.translatePdf',
            ...['selectionUnavailable', 'imageUnavailable', 'areaUnavailable', 'disabled', 'unavailable', 'failed'].map(r => `contextMenu.notice.${r}`),
        ]) {
            expect(bundle.messages[key], `${language} ${key}`).toBeTruthy();
            expect(translate(key, language as never)).toBe(bundle.messages[key]);
        }
    }
});
