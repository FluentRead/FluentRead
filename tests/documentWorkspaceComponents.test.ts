/**
 * @file tests/documentWorkspaceComponents.test.ts
 * 文件职责：验证文档工作台 5 个 Meso UI 子组件（DocumentExportMenu、DocumentAppearancePopover、DocumentActivityPill、DocumentConfigPopover、WorkspaceTopbar）的完整交互、分支与卸载清理，确保四维 100% 覆盖率。
 * 主要内容：使用 linkedom 与 Vue custom renderer 挂载真实 SFC，逐一覆盖受控 props/emits、下拉与弹层开关、捕获阶段 Escape 关闭与焦点归还、外部指针关闭、视口定位钳制、懒证据抽屉展开、PDF 与富文本外观切换、动态主操作拆分按钮（idle/running/JIT/complete）及更多操作菜单。
 * 模块边界：仅测组件自身交互与事件契约，不启动浏览器或外部网络。
 */
import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, h, nextTick, reactive} from 'vue';
import DocumentExportMenu, {type DocumentExportMenuLabels} from '@/src/app/document-translation/components/DocumentExportMenu.vue';
import DocumentAppearancePopover from '@/src/app/document-translation/components/DocumentAppearancePopover.vue';
import DocumentActivityPill, {type ActivityItem} from '@/src/app/document-translation/components/DocumentActivityPill.vue';
import DocumentConfigPopover from '@/src/app/document-translation/components/DocumentConfigPopover.vue';
import WorkspaceTopbar, {type WorkspaceTopbarLabels} from '@/src/app/document-translation/components/WorkspaceTopbar.vue';
import type {DocumentRequestEvidenceState} from '@/src/app/document-translation/model/documentRequestEvidence';

const EXPORT_LABELS: DocumentExportMenuLabels = {
  bilingual: 'Bilingual',
  defaultBadge: 'Default',
  translatedOnly: 'Translated only',
  originalFile: 'Original',
  archiveSnapshot: 'Archive',
  pdfPresentationHeading: 'Layout',
  pdfQualityHeading: 'Quality',
  layoutOriginal: 'Original layout',
  layoutReadable: 'Reflow',
  moreOptions: 'More export options',
};

const TOPBAR_LABELS: WorkspaceTopbarLabels = {
  topbarAria: 'Workspace topbar',
  backHome: 'Back',
  toggleSidebar: 'Sidebar',
  viewSourceUrl: 'Source URL',
  readingModeAria: 'Reading mode',
  workspaceTabAria: 'Workspace tab',
  modeSource: 'Source',
  modeBilingual: 'Bilingual',
  modeTranslated: 'Translation',
  tabRead: 'Read',
  tabEdit: 'Proofread',
  jitLabel: 'Follow reading',
  jitHint: 'Visible ±2 pages',
  jitRunning: 'Following 40%',
  stopJit: 'Stop follow reading',
  switchFull: 'Translate all',
  pause: 'Pause',
  pausePercent: 'Pause 40%',
  exportBilingual: 'Export bilingual',
  exportShort: 'Export',
  exporting: 'Exporting...',
  moreTranslateActions: 'More translate',
  moreExportActions: 'More export',
  resume: 'Resume',
  retryFailed: 'Retry failed',
  retranslateAll: 'Retranslate all',
  retranslateAllHint: 'Start over',
  pdfScopeHeading: 'PDF scope',
  pdfScopeAll: 'All pages',
  pdfScopeCurrent: 'Current page',
  pdfScopeCustom: 'Custom range',
  rerecognizePage: 'Re-recognize page',
  search: 'Search',
  more: 'More',
  focusMode: 'Focus',
  readAlong: 'Read along',
  changeDocument: 'Change file',
  globalSettings: 'Global settings',
  progressAria: 'Progress',
};

vi.mock('@/src/services/config/store', () => ({
  config: {theme: 'auto', interfaceFont: 'system', animations: true},
  configReady: Promise.resolve(),
  getConfigRevision: () => 0,
  subscribeConfig: () => () => {},
  requestConfigPatch: async () => undefined,
}));

vi.mock('@/src/ui/components/UiSelectLite.vue', () => ({
  default: {
    name: 'UiSelectLite',
    props: ['modelValue', 'options', 'disabled', 'title'],
    emits: ['update:modelValue'],
    setup(props: {modelValue: string; options: Array<{value: string; label: string}>; title?: string}, {emit, slots}: {emit: (e: string, v: string) => void; slots: {label?: () => any}}) {
      return () => h('div', {class: 'fr-select-lite'}, [
        h('button', {class: 'fr-select-lite__trigger', type: 'button', title: props.title}, slots.label?.()),
        ...(props.options || []).map(opt => h('button', {
          class: 'fr-select-lite__option',
          type: 'button',
          'data-value': opt.value,
          onClick: () => emit('update:modelValue', opt.value),
        }, opt.label)),
      ]);
    },
  },
}));

function createFixture() {
  const {document, window: domWindow} = parseHTML('<html><body></body></html>');
  const listeners = new Map<string, Set<(event: any) => void>>();
  const win = Object.assign({
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, fn: (event: any) => void) => {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event: any) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: any) => {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return !event.defaultPrevented;
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(16), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    getComputedStyle: () => ({transitionDuration: '0s', animationDuration: '0s'}),
    document,
    HTMLElement: domWindow.HTMLElement,
  });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
  vi.stubGlobal('getComputedStyle', win.getComputedStyle);
  vi.stubGlobal('HTMLElement', domWindow.HTMLElement);
  vi.stubGlobal('Node', domWindow.Node);

  const renderer = createRenderer<any, any>({
    createElement: tag => {
      const el = document.createElement(tag);
      if (typeof el.focus !== 'function') el.focus = vi.fn();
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
    createText: value => document.createTextNode(value),
    createComment: value => document.createComment(value),
    setText: (node, text) => { node.nodeValue = text; },
    setElementText: (node, text) => { node.textContent = text; },
    parentNode: node => node?.parentNode ?? null,
    nextSibling: node => node?.nextSibling ?? null,
    querySelector: selector => document.querySelector(selector),
    insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
    remove: node => node.remove(),
    patchProp: (node, key, old, value) => {
      if (key.startsWith('on')) {
        const name = key.slice(2).toLowerCase();
        if (old) node.removeEventListener(name, old);
        if (value) node.addEventListener(name, value);
      } else if (key === 'style') {
        for (const [k, v] of Object.entries(value || {})) node.style.setProperty(k, String(v));
      } else if (key === 'checked' || key === 'disabled' || key === 'value') {
        node[key] = value;
        if (key === 'disabled') {
          if (value) node.setAttribute('disabled', '');
          else node.removeAttribute('disabled');
        }
      } else if (value == null || (value === false && !key.startsWith('aria-'))) {
        node.removeAttribute(key);
      } else {
        node.setAttribute(key, String(value));
      }
    },
  });

  const host = document.createElement('div');
  document.body.append(host);

  const click = async (el: any) => {
    if (!el) throw new Error('missing element to click');
    el.dispatchEvent(new domWindow.Event('click', {bubbles: true, cancelable: true}));
    await nextTick();
  };
  const keydown = async (target: any, key: string) => {
    if (target === win) {
      win.dispatchEvent({type: 'keydown', key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}});
    } else {
      const ev = new domWindow.Event('keydown', {bubbles: true, cancelable: true});
      Object.defineProperty(ev, 'key', {value: key});
      target.dispatchEvent(ev);
    }
    await nextTick();
  };
  const pointerdown = async (target: any, initTarget?: any) => {
    if (target === win) {
      win.dispatchEvent({type: 'pointerdown', target: initTarget, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}});
    } else {
      const ev = new domWindow.Event('pointerdown', {bubbles: true, cancelable: true});
      target.dispatchEvent(ev);
    }
    await nextTick();
  };
  const input = async (el: any, value: string, type = 'input') => {
    el.value = value;
    el.dispatchEvent(new domWindow.Event(type, {bubbles: true}));
    await nextTick();
  };
  const check = async (el: any, checked: boolean) => {
    el.checked = checked;
    el.dispatchEvent(new domWindow.Event('change', {bubbles: true}));
    await nextTick();
  };
  const find = (selector: string): any => document.querySelector(selector);
  const findAll = (selector: string): any[] => [...document.querySelectorAll(selector)];

  return {document, domWindow, win, renderer, host, click, keydown, pointerdown, input, check, find, findAll};
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DocumentExportMenu.vue', () => {
  it('emits every export action, PDF option toggle, more-options, and Escape close', async () => {
    const fx = createFixture();
    const events: string[] = [];
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentExportMenu, {
        canDirectExport: true,
        showOriginalOption: true,
        showPdfOptions: true,
        disabled: false,
        pdfPresentation: 'layout',
        pdfQualityPreset: 'balanced',
        qualityPresets: [{value: 'compact', label: 'Compact'}, {value: 'balanced', label: 'Balanced'}, {value: 'high', label: 'High'}],
        labels: EXPORT_LABELS,
        onClose: () => events.push('close'),
        onDirectDownload: (mode: string) => events.push(`download:${mode}`),
        onDownloadOriginal: () => events.push('original'),
        onExportArchive: () => events.push('archive'),
        'onUpdate:pdfPresentation': value => events.push(`presentation:${value}`),
        'onUpdate:pdfQualityPreset': value => events.push(`quality:${value}`),
        onMoreOptions: () => events.push('more'),
      }),
    });
    app.mount(fx.host);

    await fx.click(fx.find('[data-testid="download-menu-bilingual"]'));
    await fx.click(fx.find('[data-testid="download-menu-translated"]'));
    await fx.click(fx.find('[data-testid="download-menu-original"]'));
    await fx.click(fx.find('[data-testid="download-menu-archive"]'));
    await fx.click(fx.find('[data-testid="download-menu-presentation-layout"]'));
    await fx.click(fx.find('[data-testid="download-menu-presentation-readable"]'));
    await fx.click(fx.find('[data-testid="download-menu-quality-compact"]'));
    await fx.click(fx.find('[data-testid="download-menu-more"]'));
    await fx.keydown(fx.find('[data-testid="download-split-menu"]'), 'Escape');

    expect(events).toEqual([
      'download:bilingual',
      'download:translated',
      'original',
      'archive',
      'presentation:layout',
      'presentation:readable',
      'quality:compact',
      'more',
      'close',
    ]);
    app.unmount();
  });
});

describe('DocumentAppearancePopover.vue', () => {
  it('switches PDF and rich appearance options, steps/resets size, closes on Escape/outside click, and cleans up', async () => {
    const fx = createFixture();
    const events: string[] = [];
    const props = reactive({
      isPdf: true,
      isRich: false,
      previewMode: 'bilingual' as 'source' | 'bilingual' | 'translated',
      richBilingualLayout: 'split' as 'split' | 'stacked',
      richReadingTheme: 'auto' as 'auto' | 'light' | 'sepia' | 'green' | 'dark',
      richFontFamily: 'sans' as 'sans' | 'serif',
      readerScale: 1,
      pdfPresentation: 'layout' as 'layout' | 'readable',
      pdfReadingTheme: 'auto' as 'auto' | 'light' | 'sepia' | 'green' | 'dark',
      pdfTextFont: 'sans' as 'sans' | 'serif',
      pdfTextScale: 1,
      pdfLineSpacing: 1.6,
      pdfParagraphSpacing: 0.8,
      pdfHoverHighlight: true,
    });
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentAppearancePopover, {
        ...props,
        'onUpdate:richBilingualLayout': v => { props.richBilingualLayout = v; events.push(`richLayout:${v}`); },
        'onUpdate:richReadingTheme': v => { props.richReadingTheme = v; events.push(`richTheme:${v}`); },
        'onUpdate:richFontFamily': v => { props.richFontFamily = v; events.push(`richFont:${v}`); },
        onStepReaderZoom: (d: number) => events.push(`zoom:${d}`),
        onResetReaderZoom: () => events.push('resetZoom'),
        'onUpdate:pdfPresentation': v => { props.pdfPresentation = v; events.push(`pdfPres:${v}`); },
        'onUpdate:pdfReadingTheme': v => { props.pdfReadingTheme = v; events.push(`pdfTheme:${v}`); },
        'onUpdate:pdfTextFont': v => { props.pdfTextFont = v; events.push(`pdfFont:${v}`); },
        'onUpdate:pdfTextScale': v => { props.pdfTextScale = v; events.push(`pdfScale:${v}`); },
        'onUpdate:pdfLineSpacing': v => { props.pdfLineSpacing = v; events.push(`line:${v}`); },
        'onUpdate:pdfParagraphSpacing': v => { props.pdfParagraphSpacing = v; events.push(`para:${v}`); },
        'onUpdate:pdfHoverHighlight': v => { props.pdfHoverHighlight = v; events.push(`hover:${v}`); },
      }),
    });
    app.mount(fx.host);

    const trigger = fx.find('[data-testid="workspace-appearance-trigger"]');
    trigger.focus = vi.fn();
    await fx.click(trigger);
    expect(fx.find('[data-testid="workspace-appearance-popover"]')).toBeTruthy();

    // PDF layout mode controls
    const pdfPresBtns = fx.findAll('.fr-doc-appearance-seg button');
    await fx.click(pdfPresBtns[0]);
    await fx.click(pdfPresBtns[1]);
    await fx.click(fx.find('[data-theme-swatch="sepia"]'));
    const pdfFontBtns = fx.findAll('.fr-doc-appearance-seg button');
    await fx.click(pdfFontBtns[2]);
    await fx.click(pdfFontBtns[3]);
    const stepperBtns = fx.findAll('.fr-doc-stepper button');
    await fx.click(stepperBtns[0]);
    await fx.click(stepperBtns[1]);
    await fx.click(stepperBtns[2]);

    // Switch back to layout to exercise hover highlight toggle
    props.pdfPresentation = 'layout';
    await nextTick();
    await fx.check(fx.find('.fr-doc-switch-input'), false);

    // Readable PDF range sliders
    props.pdfPresentation = 'readable';
    await nextTick();
    const ranges = fx.findAll('input[type="range"]');
    await fx.input(ranges[0], '1.8');
    await fx.input(ranges[1], '1.1');

    // Inside click keeps popover open; non-Escape key keeps open; Escape closes and restores focus
    await fx.pointerdown(fx.find('[data-testid="workspace-appearance-popover"]'));
    await fx.pointerdown(fx.win, fx.find('[data-testid="workspace-appearance-popover"]'));
    expect(fx.find('[data-testid="workspace-appearance-popover"]')).toBeTruthy();
    await fx.keydown(fx.win, 'Enter');
    expect(fx.find('[data-testid="workspace-appearance-popover"]')).toBeTruthy();
    await fx.keydown(fx.win, 'Escape');
    expect(fx.find('[data-testid="workspace-appearance-popover"]')).toBeNull();
    expect(trigger.focus).toHaveBeenCalled();

    // Rich mode controls + outside click close
    props.isPdf = false;
    props.isRich = true;
    await fx.click(trigger);
    const richSegBtns = fx.findAll('.fr-doc-appearance-seg button');
    await fx.click(richSegBtns[0]);
    await fx.click(richSegBtns[1]);
    await fx.click(richSegBtns[2]);
    await fx.click(richSegBtns[3]);
    await fx.click(fx.find('[data-theme-swatch="dark"]'));
    const richStep = fx.findAll('.fr-doc-stepper button');
    await fx.click(richStep[0]);
    await fx.click(richStep[1]);
    await fx.pointerdown(fx.win, fx.document.body);
    expect(fx.find('[data-testid="workspace-appearance-popover"]')).toBeNull();

    // Reopen and unmount to exercise listener cleanup
    await fx.click(trigger);
    expect(events).toContain('pdfPres:readable');
    expect(events).toContain('hover:false');
    expect(events).toContain('line:1.8');
    expect(events).toContain('para:1.1');
    expect(events).toContain('richLayout:stacked');
    expect(events).toContain('richTheme:dark');
    expect(events).toContain('richFont:serif');
    expect(events).toContain('zoom:-1');
    expect(events).toContain('resetZoom');
    app.unmount();
  });
});

describe('DocumentActivityPill.vue', () => {
  it('renders single-slot summary, expands items & lazy evidence drawer, emits actions/dismiss, and closes cleanly', async () => {
    const fx = createFixture();
    const events: string[] = [];
    const sampleEvidence: DocumentRequestEvidenceState = {
      section: 'Sec 1',
      positions: ['P1'],
      segmentCount: 2,
      contextEnabled: true,
      contextItems: [{kind: 'neighbor-before' as any, blockId: 'b1', section: 'Sec 1', position: 'P1', source: 'Src', translation: '译文'}],
      glossaryOccurrences: 1,
      glossaryTermCount: 1,
      glossaryLibraryCount: 1,
      omittedGlossaryTerms: 0,
      glossaryTerms: [{library: 'Lib', source: 'GPU', target: '显卡', occurrences: 1}],
    };
    const state = reactive({
      items: [
        {id: 'err', tone: 'error', text: 'Failed: full detailed message', pillText: 'Error', detail: 'stack', testId: 'err-item', actionLabel: 'Retry', dismissible: true},
        {id: 'info', tone: 'info', text: 'Working'},
      ] as ActivityItem[],
      hasRawEvidence: true,
      evidence: sampleEvidence as DocumentRequestEvidenceState | null,
      evidenceKindLabel: ((k: string) => `kind:${k}`) as ((k: any) => string) | undefined,
    });
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentActivityPill, {
        items: state.items,
        hasRawEvidence: state.hasRawEvidence,
        evidence: state.evidence,
        evidenceSummary: '2 segs',
        evidenceKindLabel: state.evidenceKindLabel,
        labels: {
          activityLabel: 'Activity',
          empty: 'All clear',
          close: 'Close',
          dismiss: 'Dismiss',
          details: 'Details',
          evidenceTitle: 'Evidence',
          evidenceContextDisabled: 'Context off',
          evidenceContextEmpty: 'No context',
        },
        onAction: id => events.push(`action:${id}`),
        onDismiss: id => events.push(`dismiss:${id}`),
        onEvidenceOpenChange: (open: boolean) => events.push(`evidence:${open}`),
      }),
    });
    app.mount(fx.host);

    const pill = fx.find('[data-testid="document-activity-pill"]');
    pill.focus = vi.fn();
    expect(pill.textContent).toContain('Error');
    expect(pill.textContent).not.toContain('full detailed message');
    expect(pill.getAttribute('title')).toBe('Failed: full detailed message');
    expect(pill.textContent).toContain('+2');
    await fx.click(pill);
    expect(fx.find('[data-testid="document-activity-popover"]').textContent).toContain('Failed: full detailed message');
    await fx.click(fx.find('.fr-doc-activity-action'));
    await fx.click(fx.find('[data-testid="taskbar-toast-dismiss"]'));

    const details = fx.find('[data-testid="document-request-evidence"]');
    details.open = true;
    details.dispatchEvent(new fx.domWindow.Event('toggle', {bubbles: false}));
    await nextTick();

    // Branch without evidenceKindLabel, without context translation, and empty contextItems
    state.evidenceKindLabel = undefined;
    state.evidence = {...sampleEvidence, contextEnabled: false, contextItems: [], glossaryTerms: []};
    await nextTick();
    state.evidence = {...sampleEvidence, contextEnabled: true, contextItems: [{kind: 'neighbor-before' as any, blockId: 'b2', section: 'Sec 2', position: '', source: 'Src2'}]};
    await nextTick();
    state.evidence = {...sampleEvidence, contextEnabled: true, contextItems: []};
    await nextTick();

    // Inside click / non-Escape keep open; Escape closes with focus restore
    await fx.pointerdown(fx.find('[data-testid="document-activity-popover"]'));
    await fx.pointerdown(fx.win, fx.find('[data-testid="document-activity-popover"]'));
    await fx.keydown(fx.win, 'Tab');
    expect(fx.find('[data-testid="document-activity-popover"]')).toBeTruthy();
    await fx.keydown(fx.win, 'Escape');
    expect(fx.find('[data-testid="document-activity-popover"]')).toBeNull();
    expect(pill.focus).toHaveBeenCalled();

    // Open with only evidence (no items), click close button, then test empty state & outside click
    state.items = [];
    await fx.click(fx.find('[data-testid="document-activity-pill"]'));
    expect(fx.find('[data-testid="document-activity-pill"]').textContent).toContain('Evidence');
    await fx.click(fx.find('.fr-doc-activity-close'));
    state.hasRawEvidence = false;
    await nextTick();
    expect(fx.find('[data-testid="document-activity-pill"]')).toBeNull();

    // Open again without pillText (falls back to full text) and click outside
    state.items = [{id: 'ok', tone: 'success', text: 'Done'}];
    await nextTick();
    expect(fx.find('[data-testid="document-activity-pill"]').textContent).toContain('Done');
    expect(fx.find('[data-testid="document-activity-pill"]').getAttribute('title')).toBe('Done');
    await fx.click(fx.find('[data-testid="document-activity-pill"]'));
    await fx.pointerdown(fx.win, fx.document.body);
    expect(fx.find('[data-testid="document-activity-popover"]')).toBeNull();

    expect(events).toContain('action:err');
    expect(events).toContain('dismiss:err');
    expect(events).toContain('evidence:true');
    expect(events).toContain('evidence:false');
    app.unmount();
  });
});

describe('DocumentConfigPopover.vue', () => {
  it('renders all config controls, emits every update, clamps position, handles select popper & Escape/outside close', async () => {
    const fx = createFixture();
    const events: string[] = [];
    const anchor = fx.document.createElement('button');
    anchor.focus = vi.fn();
    anchor.contains = (target: any) => target === anchor;
    anchor.getBoundingClientRect = () => ({left: 100, right: 260, top: 20, bottom: 52, width: 160, height: 32, x: 100, y: 20, toJSON: () => ({})});
    fx.document.body.append(anchor);

    const state = reactive({
      open: false,
      anchorEl: anchor as HTMLElement | null,
      inWorkspace: true,
      isPdf: true,
      pdfPageCount: 5,
      pdfScopeMode: 'range' as 'all' | 'current' | 'range',
      pdfScopeRangeInput: 'bad',
      pdfScopeValid: false,
      pdfScopeSummary: '',
      isCustomOpenAIProvider: false,
      documentUsesModel: true,
      documentAIContextSupported: true,
      documentAIContextOverride: true as boolean | null,
      canEditPdfSource: true,
      canExtractGlossary: true,
      glossaryExtractLabel: '',
      credentialWarning: 'Missing key',
      settingsChanged: true,
      configSaveError: 'Save failed',
      config: {from: 'auto', to: 'zh-CN', documentService: 'legacy', documentTranslateImages: false},
    });

    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentConfigPopover, {
        ...state,
        serviceOptions: [{value: 'openai', label: 'OpenAI'}],
        sourceOptions: [{value: 'auto', label: 'Auto'}, {value: 'en', label: 'English'}],
        targetOptions: [{value: 'zh-CN', label: '简体中文 / Simplified Chinese'}, {value: 'ja', label: '日本語 / Japanese / 日语'}],
        followDefaultLabel: 'Follow default',
        unavailableServiceLabel: 'Legacy (unavailable)',
        modelSelection: '',
        modelOptions: ['gpt-4o-mini'],
        defaultModelLabel: 'Default model',
        onClose: () => { state.open = false; events.push('close'); },
        'onUpdate:from': v => { state.config.from = v; events.push(`from:${v}`); },
        'onUpdate:to': v => { state.config.to = v; events.push(`to:${v}`); },
        'onUpdate:service': v => { state.config.documentService = v; events.push(`svc:${v}`); },
        'onUpdate:modelSelection': v => events.push(`model:${v}`),
        'onUpdate:translateImages': v => { state.config.documentTranslateImages = v; events.push(`img:${v}`); },
        'onUpdate:pdfScopeMode': v => { state.pdfScopeMode = v; events.push(`scope:${v}`); },
        'onUpdate:pdfScopeRangeInput': v => { state.pdfScopeRangeInput = v; events.push(`range:${v}`); },
        'onUpdate:documentBatchTranslation': v => events.push(`batch:${v}`),
        'onUpdate:documentAIContextPreference': v => events.push(`ctx:${v}`),
        onInheritAiContext: () => events.push('inheritCtx'),
        onOpenGlobalSettings: () => events.push('global'),
        onExtractGlossary: () => events.push('glossary'),
        onOpenSourceEditor: () => events.push('sourceEdit'),
        onRerecognizePage: () => events.push('ocr'),
      }, {
        glossary: () => h('div', {'data-testid': 'glossary-slot'}, 'Glossary'),
      }),
    });
    app.mount(fx.host);

    // Open without anchor rect to hit fallback positioning branch
    state.anchorEl = null;
    state.open = true;
    await nextTick();
    // Switch to anchored element and re-open
    state.open = false;
    await nextTick();
    state.anchorEl = anchor;
    state.open = true;
    await nextTick();

    // Update all selects via UiSelectLite triggers/options
    const selectWraps = fx.findAll('.fr-select-lite');
    const targetTriggerBtn = selectWraps[1].querySelector('.fr-select-lite__trigger');
    expect(targetTriggerBtn.textContent).toBe('简体中文');
    expect(targetTriggerBtn.getAttribute('title')).toBe('简体中文 / Simplified Chinese');
    state.config.from = 'xx';
    await nextTick();
    expect(selectWraps[0].querySelector('.fr-select-lite__trigger').textContent).toBe('xx');
    state.config.from = 'auto';
    await nextTick();
    for (const [idx, optVal] of [[0, 'en'], [1, 'ja'], [2, 'openai'], [3, 'gpt-4o-mini']] as const) {
      await fx.click(selectWraps[idx].querySelector(`.fr-select-lite__option[data-value="${optVal}"]`));
    }

    // Inline links, glossary, PDF scope, range, switches, edit source, OCR, global settings
    const inlineLinks = fx.findAll('.fr-doc-popover-inline-link');
    await fx.click(inlineLinks[0]); // manage models
    await fx.click(inlineLinks[1]); // configure
    await fx.click(inlineLinks[2]); // inherit AI context

    const switches = fx.findAll('.fr-doc-switch-input');
    await fx.check(switches[0], false);
    await fx.check(switches[1], true);
    await fx.check(switches[2], true);

    await fx.input(fx.find('[data-testid="pdf-scope-range-input"]'), '1-3');
    const scopeBtns = fx.findAll('.fr-doc-mini-segmented button');
    await fx.click(scopeBtns[0]);
    await fx.click(scopeBtns[1]);
    await fx.click(scopeBtns[2]);

    // Valid range summary branch + unsupported AI context branch + custom OpenAI provider + non-PDF glossary-only tools
    state.pdfScopeValid = true;
    state.pdfScopeSummary = '3 pages';
    state.documentAIContextSupported = false;
    state.isCustomOpenAIProvider = true;
    state.pdfPageCount = 1;
    await nextTick();
    state.isPdf = false;
    state.inWorkspace = false;
    await nextTick();
    state.canExtractGlossary = false;
    await nextTick();
    state.canExtractGlossary = true;
    state.inWorkspace = true;
    state.isPdf = true;
    state.canEditPdfSource = false;
    await nextTick();
    state.canEditPdfSource = true;
    state.pdfPageCount = 5;
    await nextTick();

    const secBtns = fx.findAll('.fr-doc-popover-secondary-btn');
    for (const btn of secBtns) await fx.click(btn);
    await fx.click(fx.find('[data-testid="config-popover-global-settings"]'));

    // Outside click guard: null target, inside popover, inside anchor, inside select popper, real outside
    await fx.pointerdown(fx.find('[data-testid="document-config-popover"]'));
    await fx.pointerdown(fx.win, null);
    await fx.pointerdown(fx.win, fx.find('[data-testid="document-config-popover"]'));
    await fx.pointerdown(fx.win, anchor);
    const fakePopper = fx.document.createElement('div');
    fakePopper.setAttribute('class', 'fr-select-lite-popper');
    fakePopper.closest = (sel: string) => (sel === '.fr-select-lite-popper' ? fakePopper : null);
    fx.document.body.append(fakePopper);
    await fx.pointerdown(fx.win, fakePopper);
    await fx.keydown(fx.win, 'Enter');
    await fx.keydown(fx.win, 'Escape'); // blocked while fakePopper present
    expect(state.open).toBe(true);
    fakePopper.remove();

    // Real outside click closes without focus restore
    await fx.pointerdown(fx.win, fx.document.body);
    expect(state.open).toBe(false);

    // Reopen and close via Escape (focus restored), close btn, and done btn
    state.open = true;
    await nextTick();
    await fx.keydown(fx.win, 'Escape');
    expect(state.open).toBe(false);
    expect(anchor.focus).toHaveBeenCalled();

    state.open = true;
    await nextTick();
    await fx.click(fx.find('.fr-doc-popover-close'));
    state.open = true;
    await nextTick();
    await fx.click(fx.find('.fr-doc-popover-done-btn'));

    expect(events).toContain('from:en');
    expect(events).toContain('to:ja');
    expect(events).toContain('svc:openai');
    expect(events).toContain('model:gpt-4o-mini');
    expect(events).toContain('batch:false');
    expect(events).toContain('img:true');
    expect(events).toContain('ctx:true');
    expect(events).toContain('inheritCtx');
    expect(events).toContain('range:1-3');
    expect(events).toContain('scope:all');
    expect(events).toContain('glossary');
    expect(events).toContain('sourceEdit');
    expect(events).toContain('ocr');
    expect(events).toContain('global');
    app.unmount();
  });

  it('hides the more-tools disclosure when not PDF and without glossary slot or extract action', async () => {
    const fx = createFixture();
    const state = reactive({inWorkspace: false, isPdf: false});
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentConfigPopover, {
        open: true,
        anchorEl: null,
        inWorkspace: state.inWorkspace,
        isPdf: state.isPdf,
        canExtractGlossary: false,
        documentUsesModel: false,
        modelSelection: '',
        modelOptions: [],
        defaultModelLabel: 'Default',
        followDefaultLabel: 'Follow default',
        serviceOptions: [{value: 'openai', label: 'OpenAI'}],
        sourceOptions: [{value: 'auto', label: 'Auto'}],
        targetOptions: [{value: 'zh-CN', label: 'Chinese'}],
        config: {from: 'auto', to: 'zh-CN', documentService: ''},
      }),
    });
    app.mount(fx.host);
    await nextTick();
    expect(fx.find('[data-testid="config-popover-more"]')).toBeNull();
    state.inWorkspace = true;
    state.isPdf = true;
    await nextTick();
    expect(fx.find('[data-testid="config-popover-more"]')).toBeTruthy();
    app.unmount();
  });
});

describe('WorkspaceTopbar.vue', () => {
  it('handles every CTA state (idle/running/JIT/complete), menus, Escape/outside close, and overflow actions', async () => {
    const fx = createFixture();
    const events: string[] = [];
    const state = reactive({
      readerTab: 'read' as 'read' | 'edit',
      previewMode: 'bilingual' as 'source' | 'bilingual' | 'translated',
      canCompare: true,
      statusText: 'Ready',
      progress: 40,
      compactProgressText: '40/100',
      statusTooltip: 'Translated 40/100',
      ctaState: 'idle' as 'idle' | 'running' | 'complete',
      runState: 'ready' as 'ready' | 'paused' | 'failed',
      hasTranslation: true,
      jitActive: false,
      preparingDownload: false,
      queueCount: 2,
      articleSourceUrl: 'https://example.com',
      translatedMetaLabel: '1m ago',
      translatedMetaTooltip: 'Exact time',
      readAlongOpen: true,
    });
    const app = fx.renderer.createApp({
      setup: () => () => h(WorkspaceTopbar, {
        title: 'doc.pdf',
        statusText: state.statusText,
        progress: state.progress,
        showProgress: true,
        progressLabel: '40%',
        compactProgressText: state.compactProgressText,
        statusTooltip: state.statusTooltip,
        translatedMetaLabel: state.translatedMetaLabel,
        translatedMetaTooltip: state.translatedMetaTooltip,
        articleSourceUrl: state.articleSourceUrl,
        sidebarOpen: true,
        queueCount: state.queueCount,
        backDisabled: false,
        readerTab: state.readerTab,
        previewMode: state.previewMode,
        canCompare: state.canCompare,
        configOpen: false,
        presetStatus: 'ready',
        presetService: 'OpenAI',
        presetLanguages: 'EN → ZH',
        presetTooltip: 'OpenAI · gpt-5.4-mini · English → 简体中文',
        ctaState: state.ctaState,
        runState: state.runState,
        hasTranslation: state.hasTranslation,
        jitActive: state.jitActive,
        showPrimaryCta: true,
        translateLabel: 'Translate',
        translateDisabled: false,
        preparingDownload: state.preparingDownload,
        canDirectExport: true,
        canOpenExportMenu: true,
        showOriginalOption: true,
        isPdf: true,
        queueBusy: false,
        downloadPdfPresentation: 'layout',
        downloadPdfQualityPreset: 'balanced',
        downloadPdfQualityPresets: [{value: 'balanced', label: 'Balanced'}],
        showResume: true,
        showRetryFailed: true,
        showRetranslateAll: true,
        showPdfScope: true,
        pdfScopeMode: 'all',
        showRerecognizePage: true,
        showReadAlong: true,
        readAlongOpen: state.readAlongOpen,
        showSaveMaterial: true,
        saveMaterialDisabled: false,
        saveMaterialLabel: 'Save material',
        labels: TOPBAR_LABELS,
        exportMenuLabels: EXPORT_LABELS,
        onBack: () => events.push('back'),
        onToggleSidebar: () => events.push('sidebar'),
        'onUpdate:previewMode': v => { state.previewMode = v; events.push(`mode:${v}`); },
        'onUpdate:readerTab': v => { state.readerTab = v; events.push(`tab:${v}`); },
        onToggleConfig: () => events.push('config'),
        onStartTranslation: () => events.push('start'),
        onStartJitTranslation: () => events.push('jit'),
        onSwitchToFull: () => events.push('full'),
        onPauseTranslation: () => events.push('pause'),
        onResumeTranslation: () => events.push('resume'),
        onRetranslateAll: () => events.push('retranslate'),
        onSelectPdfScope: m => events.push(`scope:${m}`),
        onOpenPdfScopeSettings: () => events.push('scopeCustom'),
        onRerecognizePage: () => events.push('ocr'),
        onDirectDownload: m => events.push(`dl:${m}`),
        onDownloadOriginal: () => events.push('orig'),
        onExportArchive: () => events.push('archive'),
        'onUpdate:downloadPdfPresentation': v => events.push(`pres:${v}`),
        'onUpdate:downloadPdfQualityPreset': v => events.push(`qual:${v}`),
        onOpenDownload: () => events.push('openDl'),
        onSearch: () => events.push('search'),
        onEnterFocus: () => events.push('focus'),
        onToggleReadAlong: () => events.push('readAlong'),
        onSaveMaterial: () => events.push('saveMat'),
        onChangeDocument: () => events.push('changeDoc'),
        onOpenGlobalSettings: () => events.push('global'),
      }, {
        centerExtra: () => h('span', 'extra'),
      }),
    });
    app.mount(fx.host);

    await fx.click(fx.find('[data-testid="workspace-back-button"]'));
    await fx.click(fx.find('[data-testid="workspace-sidebar-toggle"]'));
    const presetPill = fx.find('[data-testid="workspace-config-pill"]');
    expect(presetPill.textContent).toContain('OpenAI');
    expect(presetPill.textContent).toContain('EN → ZH');
    expect(presetPill.getAttribute('title')).toBe('OpenAI · gpt-5.4-mini · English → 简体中文');
    await fx.click(presetPill);
    await fx.click(fx.find('[data-testid="workspace-search-button"]'));
    for (const seg of fx.findAll('.fr-doc-segmented-item')) await fx.click(seg);
    expect(fx.find('.fr-doc-status-dot')?.getAttribute('class')).toContain('is-idle');

    // Non-comparable idle progress=0 branch + empty status/tooltip fallback branches + edit tab switch
    state.canCompare = false;
    state.progress = 0;
    state.statusText = '';
    state.statusTooltip = '';
    state.translatedMetaTooltip = '';
    state.compactProgressText = '';
    state.hasTranslation = false;
    await nextTick();
    expect(fx.find('[data-testid="download-split-button"]')).toBeNull();
    // Toggle more menu when export split is hidden to exercise moreExportActions
    await fx.click(fx.find('[data-testid="workspace-more-button"]'));
    await fx.click(fx.findAll('[data-testid="workspace-more-menu"] .fr-doc-menu-item')[4]);

    state.translatedMetaLabel = '';
    state.articleSourceUrl = '';
    await nextTick();
    expect(fx.find('.fr-doc-status-dot')).toBeNull();

    state.canCompare = true;
    state.progress = 40;
    state.statusText = 'Ready';
    state.compactProgressText = '40/100';
    state.statusTooltip = 'Translated 40/100';
    state.translatedMetaLabel = '1m ago';
    state.translatedMetaTooltip = 'Exact time';
    state.articleSourceUrl = 'https://example.com';
    state.hasTranslation = true;
    state.runState = 'paused';
    await nextTick();
    expect(fx.find('.fr-doc-status-dot')?.getAttribute('class')).toContain('is-paused');
    state.runState = 'failed';
    await nextTick();
    expect(fx.find('.fr-doc-status-dot')?.getAttribute('class')).toContain('is-failed');
    state.runState = 'ready';
    state.readerTab = 'edit';
    await nextTick();
    // Partial idle state keeps secondary export split button alongside primary translate split button
    expect(fx.find('[data-testid="translate-split-button"]')?.getAttribute('data-emphasis')).toBe('primary');
    expect(fx.find('[data-testid="download-split-button"]')?.getAttribute('data-emphasis')).toBe('secondary');
    expect(fx.find('[data-testid="download-split-primary"]')?.textContent).toContain('Export');
    state.preparingDownload = true;
    await nextTick();
    expect(fx.find('[data-testid="download-split-primary"]')?.textContent).toContain('Exporting...');
    state.preparingDownload = false;
    await nextTick();
    await fx.click(fx.find('.fr-doc-segmented-item'));
    state.readerTab = 'read';
    await nextTick();

    // Idle CTA + every menu item + toggle close + outside/null click + Escape close
    await fx.click(fx.find('[data-testid="translate-split-primary"]'));
    const caret = fx.find('[data-testid="translate-split-caret"]');
    caret.focus = vi.fn();
    await fx.click(caret);
    await fx.click(caret); // toggles closed
    for (const sel of [
      '[data-testid="translate-menu-jit"]',
      '[data-testid="translate-menu-resume"]',
      '[data-testid="translate-menu-retry-failed"]',
      '[data-testid="translate-menu-retranslate-all"]',
      '[data-testid="translate-menu-scope-all"]',
      '[data-testid="translate-menu-scope-current"]',
      '[data-testid="translate-menu-scope-custom"]',
      '[data-testid="translate-menu-rerecognize-page"]',
    ]) {
      await fx.click(caret);
      await fx.click(fx.find(sel));
    }
    await fx.click(caret);
    await fx.pointerdown(fx.win, null);
    await fx.pointerdown(fx.win, fx.find('[data-testid="translate-split-menu"]'));
    await fx.keydown(fx.find('[data-testid="translate-split-menu"]'), 'Escape');
    expect(caret.focus).toHaveBeenCalled();

    // Running (non-JIT & JIT) CTA states hide export split
    state.ctaState = 'running';
    state.jitActive = false;
    await nextTick();
    expect(fx.find('.fr-doc-status-dot')?.getAttribute('class')).toContain('is-running');
    expect(fx.find('[data-testid="download-split-button"]')).toBeNull();
    await fx.click(fx.find('[data-testid="translate-split-primary"]'));
    await fx.click(fx.find('[data-testid="translate-split-caret"]'));
    await fx.click(fx.find('[data-testid="translate-menu-switch-jit"]'));
    state.jitActive = true;
    await nextTick();
    await fx.click(fx.find('[data-testid="translate-split-caret"]'));
    await fx.click(fx.find('[data-testid="translate-menu-switch-full"]'));
    await fx.click(fx.find('[data-testid="translate-split-caret"]'));
    await fx.click(fx.find('.fr-doc-cta-menu .fr-doc-menu-item'));

    // Complete state keeps secondary translate/retranslate split button alongside primary export split button
    state.ctaState = 'complete';
    state.preparingDownload = false;
    await nextTick();
    expect(fx.find('.fr-doc-status-dot')?.getAttribute('class')).toContain('is-complete');
    expect(fx.find('[data-testid="translate-split-button"]')?.getAttribute('data-emphasis')).toBe('secondary');
    expect(fx.find('[data-testid="download-split-button"]')?.getAttribute('data-emphasis')).toBe('primary');
    await fx.click(fx.find('[data-testid="translate-split-primary"]'));
    await fx.click(fx.find('[data-testid="download-split-primary"]'));
    const exportCaret = fx.find('[data-testid="download-split-caret"]');
    exportCaret.focus = vi.fn();
    for (const sel of [
      '[data-testid="download-menu-bilingual"]',
      '[data-testid="download-menu-original"]',
      '[data-testid="download-menu-archive"]',
      '[data-testid="download-menu-more"]',
    ]) {
      await fx.click(exportCaret);
      await fx.click(fx.find(sel));
    }
    await fx.click(exportCaret);
    await fx.pointerdown(fx.win, fx.find('[data-testid="download-split-menu"]'));
    await fx.click(fx.find('[data-testid="download-menu-presentation-readable"]'));
    await fx.click(fx.find('[data-testid="download-menu-quality-balanced"]'));
    await fx.click(fx.find('[data-testid="download-split-menu"]'));
    await fx.keydown(fx.find('[data-testid="download-split-menu"]'), 'Escape');
    expect(exportCaret.focus).toHaveBeenCalled();
    state.preparingDownload = true;
    await nextTick();

    // More menu actions + outside click + Escape close + focus restore
    const moreBtn = fx.find('[data-testid="workspace-more-button"]');
    moreBtn.focus = vi.fn();
    await fx.click(moreBtn);
    await fx.pointerdown(fx.win, fx.find('[data-testid="workspace-more-menu"]'));
    await fx.pointerdown(fx.win, fx.document.body);
    expect(fx.find('[data-testid="workspace-more-menu"]')).toBeNull();
    await fx.click(moreBtn);
    await fx.keydown(fx.find('[data-testid="workspace-more-menu"]'), 'Escape');
    expect(moreBtn.focus).toHaveBeenCalled();

    state.readerTab = 'edit';
    await nextTick();
    await fx.click(moreBtn);
    await fx.click(fx.find('[data-testid="more-toggle-editor"]'));
    const moreActions = [
      '[data-testid="more-toggle-editor"]',
      '[data-testid="read-along-open-button"]',
    ];
    for (const sel of moreActions) {
      await fx.click(moreBtn);
      await fx.click(fx.find(sel));
    }
    const clickMoreIndex = async (index: number) => {
      await fx.click(moreBtn);
      await fx.click(fx.findAll('[data-testid="workspace-more-menu"] .fr-doc-menu-item')[index]);
    };
    await clickMoreIndex(1); // focus
    await clickMoreIndex(3); // save material
    await clickMoreIndex(4); // change document (retranslate lives in topbar split button now)
    await clickMoreIndex(5); // global settings

    expect(events).toEqual(expect.arrayContaining([
      'back', 'sidebar', 'config', 'search', 'start', 'jit', 'full', 'pause',
      'resume', 'retranslate', 'scope:all', 'scope:current', 'scopeCustom', 'ocr',
      'dl:bilingual', 'orig', 'archive', 'openDl', 'pres:readable', 'qual:balanced',
      'focus', 'readAlong', 'saveMat', 'changeDoc', 'global',
    ]));
    app.unmount();
  });
});
