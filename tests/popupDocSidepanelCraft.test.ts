/**
 * @file tests/popupDocSidepanelCraft.test.ts
 * 文件职责：验证 Popup、文档翻译首页/工作台顶栏与原生侧边栏在 Wave 2 MagicUI Craft 升级中的交互动效、拖拽状态机、主题切换与卸载清理契约。
 * 主要内容：覆盖 DocumentLanding 嵌套 dragenter/dragleave 防闪烁、MIME 接收/拒绝与格式芯片高亮、FrBorderBeam 与 FrThemeToggle 状态联动；覆盖 WorkspaceTopbar 运行态光束与主题持久化；覆盖 SidepanelApp 毛玻璃顶栏、主题切换与按钮顺序兼容；覆盖 PopupApp 交换旋转、代理聚光灯、微光/光束切换及 CSS 双重减少动效守卫。
 * 模块边界：使用 linkedom 与 Vue custom renderer 验证组件运行态与 CSS 静态契约，不启动真实浏览器或发起网络请求。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {Config} from '@/src/core/config/model';

const mocks = vi.hoisted(() => ({
  runtimeConfig: {theme: 'light', interfaceFont: 'system', animations: true} as Record<string, any>,
  requestConfigPatch: vi.fn(async () => undefined),
  subscribeConfig: vi.fn(() => vi.fn()),
  sendMessage: vi.fn(async () => ({success: true})),
  createTab: vi.fn(async () => undefined),
  mediaListeners: new Set<() => void>(),
  mediaMatches: false,
  coarseMatches: false,
  reducedMotionMatches: false,
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      sendMessage: mocks.sendMessage,
      getURL: (path: string) => `chrome-extension://craft/${path}`,
      getManifest: () => ({version: '1.0.0'}),
      id: 'craft-ext',
      onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
    },
    tabs: {
      create: mocks.createTab,
      query: vi.fn(async () => [{id: 1, windowId: 1, url: 'https://example.com'}]),
      get: vi.fn(async () => ({id: 1, windowId: 1, url: 'https://example.com'})),
      sendMessage: vi.fn(async () => ({isTranslated: false})),
      onUpdated: {addListener: vi.fn(), removeListener: vi.fn()},
      onActivated: {addListener: vi.fn(), removeListener: vi.fn()},
      onRemoved: {addListener: vi.fn(), removeListener: vi.fn()},
    },
    extension: {inIncognitoContext: false, isAllowedFileSchemeAccess: vi.fn(async () => true)},
  },
}));

vi.mock('@/src/services/config/store', () => ({
  config: mocks.runtimeConfig,
  configReady: Promise.resolve(),
  getConfigRevision: () => 0,
  subscribeConfig: (...args: unknown[]) => mocks.subscribeConfig(...(args as [])),
  requestConfigPatch: (...args: unknown[]) => mocks.requestConfigPatch(...(args as [])),
}));

vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({
    language: vue.ref('zh-CN'),
    t: (key: string) => key,
    translateLegacy: (text: string) => text,
  }),
}));

vi.mock('@/src/ui/i18n/useUiI18n', () => ({
  useUiI18n: () => ({
    language: vue.ref('zh-CN'),
    t: (key: string) => key,
    translateLegacy: (text: string) => text,
  }),
}));

vi.mock('@/src/ui/interfaceAppearance', () => ({
  applyInterfaceFont: vi.fn(),
  applyInterfaceReducedMotion: vi.fn(),
  applyInterfaceSkin: vi.fn(),
  persistPopupStartupAppearance: vi.fn(),
  resolveRuntimeInterfaceSkin: (skin: unknown) => skin || 'default',
  registerInterfaceAppearanceRoot: () => vi.fn(),
}));

vi.mock('@/src/features/translation-center/public', () => ({
  TranslationCenter: vue.defineComponent({
    name: 'TranslationCenter',
    props: ['surface'],
    render: () => vue.h('div', {class: 'center-stub'}),
  }),
}));

vi.mock('@/src/app/document-translation/components/DocumentConfigPopover.vue', () => ({
  default: vue.defineComponent({render: () => null}),
}));

vi.mock('@/src/ui/components/GlossaryLibrarySelect.vue', () => ({
  default: vue.defineComponent({render: () => null}),
}));

const rootDir = resolve(__dirname, '..');
const readText = (rel: string) => readFileSync(resolve(rootDir, rel), 'utf8');

function setupDom() {
  const {document, window: domWindow} = parseHTML('<html><body><div id="host"></div></body></html>');
  const win = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    },
    cancelAnimationFrame: vi.fn(),
    matchMedia: (query: string) => {
      if (query.includes('prefers-reduced-motion')) {
        return {matches: mocks.reducedMotionMatches, addEventListener: vi.fn(), removeEventListener: vi.fn()};
      }
      if (query.includes('any-pointer: coarse')) {
        return {matches: mocks.coarseMatches, addEventListener: vi.fn(), removeEventListener: vi.fn()};
      }
      return {
        get matches() { return mocks.mediaMatches; },
        addEventListener: (_type: string, fn: () => void) => { mocks.mediaListeners.add(fn); },
        removeEventListener: (_type: string, fn: () => void) => { mocks.mediaListeners.delete(fn); },
      };
    },
    document,
    HTMLElement: domWindow.HTMLElement,
    Node: domWindow.Node,
  };
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', win);
  vi.stubGlobal('HTMLElement', domWindow.HTMLElement);
  vi.stubGlobal('Node', domWindow.Node);
  vi.stubGlobal('Event', domWindow.Event);
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);

  const renderer = vue.createRenderer<any, any>({
    createElement: tag => {
      const el = document.createElement(tag);
      if (!el.focus) el.focus = vi.fn();
      if (!el.getBoundingClientRect) el.getBoundingClientRect = () => ({x: 10, y: 20, left: 10, top: 20, width: 120, height: 48, right: 130, bottom: 68, toJSON: () => ({})});
      el.contains = (target: any) => {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      };
      return el;
    },
    createText: text => document.createTextNode(text),
    createComment: text => document.createComment(text),
    setText: (node, text) => { node.nodeValue = text; },
    setElementText: (node, text) => { node.textContent = text; },
    parentNode: node => node?.parentNode ?? null,
    nextSibling: node => node?.nextSibling ?? null,
    querySelector: selector => document.querySelector(selector),
    insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
    insertStaticContent: (content, parent, anchor, isSvg) => {
      const temp = document.createElement(isSvg ? 'svg' : 'div');
      temp.innerHTML = content;
      const first = temp.firstChild;
      let last = first;
      while (temp.firstChild) {
        last = temp.firstChild;
        parent.insertBefore(last, anchor || null);
      }
      return [first, last];
    },
    remove: node => node.remove(),
    patchProp: (node, key, prev, next) => {
      if (key.startsWith('on')) {
        const eventName = key.slice(2).toLowerCase();
        if (prev) node.removeEventListener(eventName, prev);
        if (next) node.addEventListener(eventName, next);
      } else if (key === 'style' && next && typeof next === 'object') {
        for (const [k, v] of Object.entries(next)) node.style.setProperty(k, String(v));
      } else if (key === 'class') {
        const classes = Array.isArray(next)
          ? next.flat(Infinity).map((item: any) => (typeof item === 'string' ? item : item && typeof item === 'object' ? Object.keys(item).filter(k => item[k]).join(' ') : '')).filter(Boolean).join(' ')
          : next && typeof next === 'object'
            ? Object.keys(next).filter(k => next[k]).join(' ')
            : String(next ?? '');
        if (classes) node.setAttribute('class', classes);
        else node.removeAttribute('class');
      } else if (next == null || (next === false && !key.startsWith('aria-'))) {
        node.removeAttribute(key);
      } else {
        node.setAttribute(key, String(next));
      }
    },
  });

  const host = document.getElementById('host') as HTMLElement;
  return {document, domWindow, win, renderer, host};
}

function makeDragEvent(type: string, items: Array<{kind: string; type: string}>, files: File[] = [], relatedTarget: any = null) {
  const dt = {items, files, dropEffect: 'none'};
  return {type, dataTransfer: dt, relatedTarget, preventDefault: vi.fn()};
}

const activeApps: vue.App[] = [];

afterEach(() => {
  while (activeApps.length) activeApps.pop()!.unmount();
  mocks.requestConfigPatch.mockReset().mockResolvedValue(undefined);
  mocks.subscribeConfig.mockReset().mockReturnValue(vi.fn());
  mocks.mediaListeners.clear();
  mocks.mediaMatches = false;
  mocks.coarseMatches = false;
  mocks.reducedMotionMatches = false;
  mocks.runtimeConfig.theme = 'light';
  mocks.runtimeConfig.animations = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Wave 2 MagicUI Craft enhancements (Popup, Document, Sidepanel)', () => {
  it('DocumentLanding wires dropzone state machine, chip highlight, border beam, shimmer CTA, and theme toggle', async () => {
    const fx = setupDom();
    const unsub = vi.fn();
    let configCb: (() => void) | undefined;
    mocks.subscribeConfig.mockImplementation((cb?: () => void) => {
      configCb = cb;
      return unsub;
    });
    const DocumentLanding = (await import('@/src/app/document-translation/DocumentLanding.vue')).default;
    const cfg = vue.reactive(new Config());
    cfg.on = true;
    cfg.theme = '' as any;
    const openingFile = vue.ref(false);
    const emitted: Array<{event: string; value?: unknown}> = [];
    const app = fx.renderer.createApp({
      render: () => vue.h(DocumentLanding, {
        config: cfg,
        hydrated: true,
        queueBusy: false,
        openingFile: openingFile.value,
        downloadingPdf: false,
        importProgress: '',
        importRatio: 0,
        importError: '',
        errorMessage: '',
        pasteNotice: '',
        onlinePdfUrl: '',
        sizeLimitText: '50 MB',
        presetStatus: 'ready',
        serviceDisplay: 'Google',
        languageDisplay: 'Auto → 中文',
        presetTooltip: 'Google',
        followDefaultLabel: 'Follow',
        unavailableServiceLabel: '',
        serviceUnavailable: false,
        documentUsesModel: false,
        modelSelection: '',
        defaultModelLabel: 'default',
        sourceOptions: [],
        targetOptions: [],
        serviceOptions: [],
        modelOptions: [],
        isCustomOpenAIProvider: false,
        documentSupportsGlossary: true,
        credentialWarning: '',
        configSaveError: '',
        historyEntries: [],
        visibleHistoryItems: [],
        historyQuery: '',
        historyLoading: false,
        historyError: '',
        historyMutationPending: false,
        onDropFiles: (files: File[]) => emitted.push({event: 'drop-files', value: files}),
      } as any),
    });
    activeApps.push(app);
    app.mount(fx.host);
    await vue.nextTick();

    const drop = fx.document.querySelector('.doc-landing-drop') as HTMLElement;
    const cta = fx.document.querySelector('.doc-landing-cta') as HTMLElement;
    expect(cta.classList.contains('fr-shimmer-cta')).toBe(true);
    expect(drop.getAttribute('data-drop-state')).toBe('idle');
    expect(fx.document.querySelector('.fr-border-beam')).toBeNull();

    // Drag enter without dataTransfer while idle accepts; while busy stays busy
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragenter', {bubbles: true, cancelable: true}), {preventDefault: vi.fn()}));
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('drag-accept');
    const leaveNoDt = Object.assign(new fx.domWindow.Event('dragleave', {bubbles: true, cancelable: true}), {relatedTarget: fx.document.body});
    drop.dispatchEvent(leaveNoDt);
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('idle');

    openingFile.value = true;
    await vue.nextTick();
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragenter', {bubbles: true, cancelable: true}), {preventDefault: vi.fn()}));
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragover', {bubbles: true, cancelable: true}), {preventDefault: vi.fn()}));
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('busy');
    openingFile.value = false;
    await vue.nextTick();

    // Drag enter with PDF MIME -> drag-accept + beam + PDF chip highlighted
    const enterPdf = makeDragEvent('dragenter', [{kind: 'file', type: 'application/pdf'}]);
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragenter', {bubbles: true, cancelable: true}), enterPdf));
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('drag-accept');
    expect(fx.document.querySelector('.fr-border-beam')).not.toBeNull();
    const highlightedChips = [...fx.document.querySelectorAll('.doc-landing-chip.is-highlighted')].map(el => el.textContent);
    expect(highlightedChips).toEqual(['PDF']);

    // Drag over with JSON MIME highlights snapshot chip
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragover', {bubbles: true, cancelable: true}), makeDragEvent('dragover', [{kind: 'file', type: 'application/json'}])));
    await vue.nextTick();
    expect([...fx.document.querySelectorAll('.doc-landing-chip.is-highlighted')].map(el => el.textContent)).toEqual(['document.landing.chipSnapshot']);

    // Drag over with non-file / empty-MIME items covers collectDraggedMimes false branch
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragover', {bubbles: true, cancelable: true}), makeDragEvent('dragover', [{kind: 'string', type: 'text/plain'}, {kind: 'file', type: ''}])));
    await vue.nextTick();

    // Drag over with EPUB/Office/Markdown/Subtitle MIMEs highlights matching chips
    for (const [mime, expected] of [
      ['application/epub+zip', ['EPUB']],
      ['application/msword', ['Office']],
      ['text/markdown', ['Markdown']],
      ['text/vtt', ['document.landing.chipSubtitles']],
    ] as const) {
      drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragover', {bubbles: true, cancelable: true}), makeDragEvent('dragover', [{kind: 'file', type: mime}])));
      await vue.nextTick();
      expect([...fx.document.querySelectorAll('.doc-landing-chip.is-highlighted')].map(el => el.textContent)).toEqual(expected);
    }

    // Nested child dragleave does not flicker state back to idle
    const child = fx.document.querySelector('.doc-landing-drop-icon')!;
    const leaveToChild = Object.assign(new fx.domWindow.Event('dragleave', {bubbles: true, cancelable: true}), {relatedTarget: child});
    drop.dispatchEvent(leaveToChild);
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('drag-accept');

    // Drag leave outside resets to idle
    const leaveOutside = Object.assign(new fx.domWindow.Event('dragleave', {bubbles: true, cancelable: true}), {relatedTarget: fx.document.body});
    drop.dispatchEvent(leaveOutside);
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('idle');
    expect(fx.document.querySelector('.fr-border-beam')).toBeNull();

    // Drag enter with unsupported MIME -> drag-reject + danger notice
    const enterBad = makeDragEvent('dragenter', [{kind: 'file', type: 'image/png'}]);
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('dragenter', {bubbles: true, cancelable: true}), enterBad));
    await vue.nextTick();
    expect(drop.getAttribute('data-drop-state')).toBe('drag-reject');
    expect(drop.classList.contains('is-reject')).toBe(true);
    expect(fx.document.querySelector('.fr-border-beam')).toBeNull();
    expect(fx.document.querySelector('.doc-landing-drop-title')?.textContent).toContain('uiCraft.dropzone.dragReject');

    // Drop unsupported file -> displays unsupportedType feedback and still emits drop-files
    const badFile = {name: 'photo.png', type: 'image/png'} as File;
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('drop', {bubbles: true, cancelable: true}), makeDragEvent('drop', [], [badFile])));
    await vue.nextTick();
    expect(fx.document.querySelector('.doc-landing-error')?.textContent).toContain('uiCraft.dropzone.unsupportedType');
    expect(emitted).toContainEqual({event: 'drop-files', value: [badFile]});

    // Drop valid PDF clears reject notice
    const goodFile = {name: 'paper.pdf', type: 'application/pdf'} as File;
    drop.dispatchEvent(Object.assign(new fx.domWindow.Event('drop', {bubbles: true, cancelable: true}), makeDragEvent('drop', [], [goodFile])));
    await vue.nextTick();
    expect(fx.document.querySelector('.doc-landing-error')).toBeNull();

    // System media change and config subscription sync
    mocks.mediaMatches = true;
    for (const fn of mocks.mediaListeners) fn();
    await vue.nextTick();
    mocks.runtimeConfig.theme = 'light';
    configCb?.();
    await vue.nextTick();
    mocks.runtimeConfig.theme = undefined;
    cfg.theme = 'dark';
    configCb?.();
    await vue.nextTick();
    mocks.runtimeConfig.theme = 'sepia';
    configCb?.();
    await vue.nextTick();
    mocks.runtimeConfig.theme = 'auto';
    configCb?.();
    await vue.nextTick();
    mocks.runtimeConfig.theme = 'light';
    cfg.theme = '' as any;
    await vue.nextTick();
    cfg.theme = 'light';
    await vue.nextTick();

    // Theme toggle switches config, root dark class, handles Shift->auto & reject cleanly
    const themeBtn = fx.document.querySelector('.doc-landing-header .fr-theme-toggle') as HTMLElement;
    expect(themeBtn).not.toBeNull();
    themeBtn.dispatchEvent(new fx.domWindow.Event('click', {bubbles: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(cfg.theme).toBe('dark');
    expect(fx.document.documentElement.classList.contains('dark')).toBe(true);
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith({theme: 'dark'}, expect.any(Function));

    // Shift+click resets to auto (and exercises catch branch on persistence rejection)
    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('offline'));
    themeBtn.dispatchEvent(Object.assign(new fx.domWindow.Event('click', {bubbles: true}), {shiftKey: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(cfg.theme).toBe('auto');
    expect(fx.document.documentElement.classList.contains('dark')).toBe(true);

    mocks.mediaMatches = false;
    for (const fn of mocks.mediaListeners) fn();
    themeBtn.dispatchEvent(Object.assign(new fx.domWindow.Event('click', {bubbles: true}), {shiftKey: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(fx.document.documentElement.classList.contains('dark')).toBe(false);

    app.unmount();
    activeApps.pop();
    expect(unsub).toHaveBeenCalledOnce();
    expect(mocks.mediaListeners.size).toBe(0);
  });

  it('WorkspaceTopbar shows FrBorderBeam only when running and wires FrThemeToggle persistence', async () => {
    const fx = setupDom();
    const unsub = vi.fn();
    let configCb: (() => void) | undefined;
    mocks.runtimeConfig.theme = 'invalid-value';
    mocks.subscribeConfig.mockImplementation((cb?: () => void) => {
      configCb = cb;
      return unsub;
    });
    const WorkspaceTopbar = (await import('@/src/app/document-translation/components/WorkspaceTopbar.vue')).default;
    const ctaState = vue.ref<'idle' | 'running' | 'complete'>('idle');
    const labels = Object.fromEntries([
      'topbarAria', 'backHome', 'toggleSidebar', 'viewSourceUrl', 'readingModeAria', 'workspaceTabAria',
      'modeSource', 'modeBilingual', 'modeTranslated', 'tabRead', 'tabEdit', 'jitLabel', 'jitHint',
      'jitRunning', 'stopJit', 'switchFull', 'pause', 'pausePercent', 'exportBilingual', 'exportShort',
      'exporting', 'moreTranslateActions', 'moreExportActions', 'resume', 'retryFailed', 'retranslateAll',
      'retranslateAllHint', 'pdfScopeHeading', 'pdfScopeAll', 'pdfScopeCurrent', 'pdfScopeCustom',
      'rerecognizePage', 'search', 'more', 'focusMode', 'readAlong', 'changeDocument', 'globalSettings',
      'progressAria',
    ].map(key => [key, key])) as any;
    const app = fx.renderer.createApp({
      render: () => vue.h(WorkspaceTopbar, {
        title: 'Doc',
        statusText: '',
        progress: 40,
        showProgress: true,
        progressLabel: '40%',
        compactProgressText: '40%',
        sidebarOpen: false,
        queueCount: 1,
        backDisabled: false,
        readerTab: 'read',
        previewMode: 'bilingual',
        canCompare: true,
        configOpen: false,
        presetStatus: 'ready',
        presetService: 'Google',
        presetLanguages: 'EN→ZH',
        presetTooltip: 'Google',
        ctaState: ctaState.value,
        hasTranslation: false,
        jitActive: false,
        showPrimaryCta: true,
        translateLabel: 'Translate',
        translateDisabled: false,
        preparingDownload: false,
        canDirectExport: false,
        canOpenExportMenu: false,
        showOriginalOption: false,
        isPdf: false,
        queueBusy: false,
        downloadPdfPresentation: 'layout',
        downloadPdfQualityPreset: 'balanced',
        downloadPdfQualityPresets: [],
        showResume: false,
        showRetryFailed: false,
        showRetranslateAll: false,
        showPdfScope: false,
        pdfScopeMode: 'all',
        showRerecognizePage: false,
        showReadAlong: false,
        readAlongOpen: false,
        showSaveMaterial: false,
        saveMaterialDisabled: false,
        saveMaterialLabel: '',
        labels,
        exportMenuLabels: {} as any,
      }),
    });
    activeApps.push(app);
    app.mount(fx.host);
    await vue.nextTick();

    expect(fx.document.querySelector('[data-testid="translate-split-button"] .fr-border-beam')).toBeNull();
    ctaState.value = 'running';
    await vue.nextTick();
    expect(fx.document.querySelector('[data-testid="translate-split-button"] .fr-border-beam')).not.toBeNull();

    mocks.mediaMatches = true;
    for (const fn of mocks.mediaListeners) fn();
    await vue.nextTick();
    mocks.runtimeConfig.theme = 'light';
    configCb?.();
    await vue.nextTick();

    const themeBtn = fx.document.querySelector('.fr-doc-topbar-right .fr-theme-toggle') as HTMLElement;
    expect(themeBtn).not.toBeNull();
    themeBtn.dispatchEvent(new fx.domWindow.Event('click', {bubbles: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(mocks.runtimeConfig.theme).toBe('dark');
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith({theme: 'dark'});

    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('offline'));
    themeBtn.dispatchEvent(Object.assign(new fx.domWindow.Event('click', {bubbles: true}), {shiftKey: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(mocks.runtimeConfig.theme).toBe('auto');
    expect(fx.document.documentElement.classList.contains('dark')).toBe(true);

    mocks.mediaMatches = false;
    for (const fn of mocks.mediaListeners) fn();
    themeBtn.dispatchEvent(Object.assign(new fx.domWindow.Event('click', {bubbles: true}), {shiftKey: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(fx.document.documentElement.classList.contains('dark')).toBe(false);

    app.unmount();
    activeApps.pop();
    expect(unsub).toHaveBeenCalledOnce();
    expect(mocks.mediaListeners.size).toBe(0);
  });

  it('SidepanelApp renders FrThemeToggle next to settings inside glass header while keeping settings button first', async () => {
    const fx = setupDom();
    mocks.runtimeConfig.theme = 'invalid-value';
    const SidepanelApp = (await import('@/src/app/sidepanel/SidepanelApp.vue')).default;
    const app = fx.renderer.createApp(SidepanelApp);
    activeApps.push(app);
    app.mount(fx.host);
    await vue.nextTick();

    const header = fx.document.querySelector('.sidepanel-header')!;
    expect(header.classList.contains('fr-glass-surface')).toBe(true);
    const firstBtn = header.querySelector('button')!;
    expect(firstBtn.getAttribute('aria-label')).toBe('sidepanel.openCenter');

    const themeBtn = header.querySelector('.fr-theme-toggle') as HTMLElement;
    expect(themeBtn).not.toBeNull();
    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('offline'));
    themeBtn.dispatchEvent(new fx.domWindow.Event('click', {bubbles: true}));
    await vue.nextTick();
    await Promise.resolve();
    expect(mocks.runtimeConfig.theme).toBe('dark');
    expect(fx.document.documentElement.classList.contains('dark')).toBe(true);
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith({theme: 'dark'}, expect.any(Function));
  });

  it('Popup, Document, and Sidepanel styles import magic-craft.css and enforce dual reduced-motion guards', () => {
    const popupApp = readText('src/app/popup/PopupApp.vue');
    const popupCss = readText('src/app/popup/popup.css');
    const docCss = readText('src/app/document-translation/document-page.css');
    const sidepanelCss = readText('src/app/sidepanel/sidepanel.css');
    const docLanding = readText('src/app/document-translation/DocumentLanding.vue');
    const topbar = readText('src/app/document-translation/components/WorkspaceTopbar.vue');

    expect(popupCss).toContain('@import "../../ui/styles/magic-craft.css";');
    expect(popupCss).toContain('.language-swap-button.is-swapping svg { transform: rotate(180deg); }');
    expect(popupCss).toContain('@keyframes fr-site-dot-pulse');
    expect(popupCss).toContain(':root[data-reduced-motion="true"] .language-swap-button.is-swapping svg');
    expect(popupApp).toContain('<FrBorderBeam :active="translationInProgress"');
    expect(popupApp).toContain("'fr-shimmer-cta': !pageTranslated");
    expect(popupApp).toContain('fr-magic-card');
    expect(popupApp).toContain('is-swapping');

    expect(docCss).toContain('@import "../../ui/styles/magic-craft.css";');
    expect(docLanding).toContain(':root[data-reduced-motion="true"]');
    expect(topbar).toContain(':root[data-reduced-motion="true"]');
    expect(sidepanelCss).toContain('@import \'../../ui/styles/magic-craft.css\';');
    expect(sidepanelCss).toContain(':root[data-reduced-motion="true"]');
  });
});
