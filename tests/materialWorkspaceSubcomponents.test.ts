import './helpers/vueDomFixture';
import * as runtime from 'vue';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import type {MaterialSummary} from '@/src/features/vocabulary/materialSummary';
import type {MaterialDetailMetadata} from '@/src/features/vocabulary/materialDetailPage';
import type {MaterialRecord, MaterialReference} from '@/src/features/vocabulary/materialProtocol';
import {VOCABULARY_BOOK_MESSAGE} from '@/src/features/vocabulary/protocol';
import MaterialListItem from '@/src/features/vocabulary/ui/MaterialListItem.vue';
import MaterialReferenceCard from '@/src/features/vocabulary/ui/MaterialReferenceCard.vue';
import MaterialDetailPane from '@/src/features/vocabulary/ui/MaterialDetailPane.vue';
import MaterialBackupDialog, {type MaterialBackupSharedBridge} from '@/src/features/vocabulary/ui/MaterialBackupDialog.vue';
import MaterialBackupAlerts from '@/src/features/vocabulary/ui/MaterialBackupAlerts.vue';
import MaterialWorkspace from '@/src/features/vocabulary/ui/MaterialWorkspace.vue';
import {materialPageFixture} from './helpers/materialPageFixture';

const KEY = '__fluentreadMaterialSubcomponentsTest';
const disposers: Array<() => void> = [];

afterEach(() => {
  for (const stop of disposers.splice(0).reverse()) stop();
  delete (globalThis as any)[KEY];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

vi.mock('element-plus', () => {
  const passThrough = {setup: (_: unknown, {slots}: any) => () => runtime.h('span', slots.default?.())};
  return {
    ElOption: {props: ['value', 'label'], setup: (props: any) => () => runtime.h('option', {value: props.value}, props.label)},
    ElTooltip: passThrough,
  };
});

vi.mock('@/src/ui/components/UiSelect.vue', () => ({
  default: {
    inheritAttrs: false,
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue', 'change'],
    setup: (props: any, {attrs, emit, slots}: any) => () => runtime.h('span', [
      runtime.h('select', {
        ...attrs,
        value: props.modelValue,
        disabled: props.disabled,
        onChange: (event: any) => {
          emit('update:modelValue', event.target.value);
          emit('change', event.target.value);
        },
      }, slots.default?.()),
    ]),
  },
}));

vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({language: runtime.ref('zh-CN'), t: (key: string) => key})}));
vi.mock('@/src/ui/dateFormat', () => ({useRenderDateFormatter: () => () => '12/05'}));
vi.mock('@/src/features/reading-assistant/ui/answer/public', () => ({
  ReadingAnswer: {props: ['text'], setup: (props: any) => () => runtime.h('div', {'data-reading-answer': ''}, props.text)},
}));
vi.mock('webextension-polyfill', () => ({
  default: {get runtime() {return (globalThis as any)[KEY].runtime;}},
}));
vi.mock('@/src/features/reading-assistant/public', () => ({
  getHarnessSession: (...args: unknown[]) => (globalThis as any)[KEY].getSession(...args),
  getHarnessSessionsBatch: (...args: unknown[]) => (globalThis as any)[KEY].getSessionsBatch(...args),
  listLearningMemories: (...args: unknown[]) => (globalThis as any)[KEY].listMemories(...args),
}));
vi.mock('@/src/features/vocabulary/materialClient', () => ({
  workspaceMaterialCapture: vi.fn(),
  workspaceMaterialUpdate: vi.fn(),
  workspaceMaterialArchive: vi.fn(),
  workspaceMaterialRestore: vi.fn(),
  workspaceMaterialRemoveReference: vi.fn(),
  materialClear: (...args: unknown[]) => (globalThis as any)[KEY].materialClear(...args),
  materialImport: vi.fn(async () => ({inserted: 1, updated: 0, skipped: 0})),
  materialGeneration: vi.fn(async () => 0),
}));
vi.mock('@/src/features/vocabulary/materialPageClient', async () => ({
  MaterialPageClientError: (await import('./helpers/materialPageFixture')).FixturePageError,
  requestMaterialPage: (...args: any[]) => (globalThis as any)[KEY].pages.page(...args),
  requestMaterialDetail: (...args: any[]) => (globalThis as any)[KEY].pages.detail(...args),
  requestMaterialTopics: (...args: any[]) => (globalThis as any)[KEY].pages.topics(...args),
}));
vi.mock('@/src/features/vocabulary/materialBackupBrowserSave', () => ({
  beginFirefoxMaterialBackup: vi.fn(async () => ({status: 'unavailable'})),
  beginFirefoxRecoveredMaterialBackup: vi.fn(async () => ({status: 'unavailable'})),
  createMaterialBackupFallbackTarget: vi.fn(),
  supportsMaterialBackupTemporaryFiles: () => false,
  listMaterialBackupLeftoversInBrowser: vi.fn(async () => ({items: [], truncated: false, failed: 0})),
  removeMaterialBackupLeftoverInBrowser: vi.fn(async () => undefined),
  prepareFirefoxMaterialBackupContext: vi.fn(async () => true),
}));

function createDomHost() {
  const {window, document} = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement']) {
    vi.stubGlobal(key, key === 'window' ? window : key === 'document' ? document : (window as any)[key]);
  }
  const renderer = runtime.createRenderer<any, any>({
    createElement: (tag, ns) => runtime.markRaw(ns === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)),
    createText: text => document.createTextNode(text),
    createComment: text => document.createComment(text),
    insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
    remove: node => node.remove(),
    setText: (node, text) => {node.nodeValue = text;},
    setElementText: (node, text) => {node.textContent = text;},
    parentNode: node => node.parentNode,
    nextSibling: node => node.nextSibling,
    setScopeId: (node, id) => node.setAttribute(id, ''),
    patchProp(node, key, old, value) {
      if (/^on[A-Z]/u.test(key)) {
        const event = key.slice(2).toLowerCase();
        if (old) node.removeEventListener(event, old);
        if (value) node.addEventListener(event, value);
      } else if (key === 'value') {
        node._value = value;
        if (node.tagName !== 'SELECT') node.value = value ?? '';
      } else if (key === 'style') Object.assign(node.style, value || {});
      else if (value == null || (key === 'disabled' && value === false)) node.removeAttribute(key);
      else node.setAttribute(key, String(value));
    },
    insertStaticContent(html, parent, anchor) {
      const box = document.createElement('div');
      box.innerHTML = html;
      const first = box.firstChild!;
      const last = box.lastChild!;
      while (box.firstChild) parent.insertBefore(box.firstChild, anchor || null);
      return [first, last];
    },
  });
  const flush = async () => {
    for (let index = 0; index < 10; index++) {
      await Promise.resolve();
      await runtime.nextTick();
    }
  };
  return {window, document, renderer, flush};
}

describe('MaterialListItem SFC', () => {
  it('renders domain-only host with full URL tooltip, max 2 topic tags + overflow tooltip, and emits select', async () => {
    const host = createDomHost();
    const onSelect = vi.fn();
    const item: MaterialSummary = {
      id: 'mat-1',
      kind: 'article',
      title: 'Attention Architecture & Reading Craft',
      sourceUrl: 'https://example.org/essays/very/long/path?utm_source=test&ref=123',
      topics: ['信息架构', '交互设计', '认知科学', '排版'],
      referenceCount: 7,
      lastReadAt: 1000,
      updatedAt: 1000,
      archivedAt: null,
      preview: 'A concise excerpt preview.',
    };
    const app = host.renderer.createApp({
      render: () => runtime.h(MaterialListItem, {
        item,
        selected: true,
        compact: false,
        dateLabel: '12/05',
        kindLabel: '文章',
        itemCountLabel: '7 条',
        localFileLabel: '本地文件',
        sourceMissingLabel: '来源待恢复',
        onSelect,
      }),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    const button = host.document.querySelector<HTMLButtonElement>('[data-material-id="mat-1"]')!;
    expect(button.classList.contains('selected')).toBe(true);
    expect(button.getAttribute('aria-current')).toBe('true');
    const hostSpan = button.querySelector('.fr-material-host')!;
    expect(hostSpan.textContent).toBe('example.org');
    expect(hostSpan.getAttribute('title')).toBe(item.sourceUrl);
    const kindBadge = button.querySelector('.fr-material-kind-badge')!;
    expect(kindBadge.getAttribute('title')).toBe('文章');
    const pills = [...button.querySelectorAll('.fr-material-topic-pill')].map(el => el.textContent);
    expect(pills).toEqual(['信息架构', '交互设计']);
    const overflow = button.querySelector('.fr-material-topic-overflow')!;
    expect(overflow.textContent).toBe('+2');
    expect(overflow.getAttribute('title')).toBe('认知科学 · 排版');

    button.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    expect(onSelect).toHaveBeenCalledWith('mat-1');
  });

  it('handles local files and invalid URLs gracefully', async () => {
    const host = createDomHost();
    const localDoc: MaterialSummary = {
      id: 'doc-1',
      kind: 'document',
      title: 'Local PDF',
      sourceUrl: '',
      topics: [],
      referenceCount: 2,
      lastReadAt: 1000,
      updatedAt: 1000,
      archivedAt: null,
      preview: '',
    };
    const broken: MaterialSummary = {...localDoc, id: 'broken-1', kind: 'video', sourceUrl: 'not-a-valid-url'};
    const app = host.renderer.createApp({
      render: () => runtime.h('div', [
        runtime.h(MaterialListItem, {
          item: localDoc, dateLabel: '12/05', kindLabel: '文档', itemCountLabel: '2 条',
          localFileLabel: '本地文件', sourceMissingLabel: '来源待恢复',
        }),
        runtime.h(MaterialListItem, {
          item: broken, dateLabel: '12/05', kindLabel: '视频', itemCountLabel: '2 条',
          localFileLabel: '本地文件', sourceMissingLabel: '来源待恢复',
        }),
      ]),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    expect(host.document.querySelector('[data-material-id="doc-1"] .fr-material-host')?.textContent).toBe('本地文件');
    expect(host.document.querySelector('[data-material-id="broken-1"] .fr-material-host')?.textContent).toBe('来源待恢复');
  });
});

describe('MaterialReferenceCard SFC', () => {
  it('renders distinct reference cards, collapsed Q&A turns, missing tooltip icon, and note actions', async () => {
    const host = createDomHost();
    const onEditNote = vi.fn();
    const onRemoveNote = vi.fn();
    const sessionRef: MaterialReference = {kind: 'session', id: 's-1'};
    const noteRef: MaterialReference = {kind: 'note', id: 'n-1', note: 'My material takeaway'};
    const missingRef: MaterialReference = {kind: 'vocabulary', id: 'v-gone', excerpt: 'Retained sentence.'};

    const app = host.renderer.createApp({
      render: () => runtime.h('div', [
        runtime.h(MaterialReferenceCard, {
          reference: sessionRef,
          resolved: {
            session: {
              id: 's-1', text: 'Original sentence', context: '', intent: 'meaning',
              createdAt: 1, updatedAt: 1,
              turns: [{id: 't-1', question: 'Why use shallowRef?', answer: 'Avoid deep proxy overhead.', intent: 'meaning', status: 'completed', createdAt: 1, service: 'test', model: 'test'}],
            },
          },
          kindLabel: '阅读问答',
          missingTip: '原记录已删除或过期',
          editLabel: '编辑',
          deleteLabel: '删除',
        }),
        runtime.h(MaterialReferenceCard, {
          reference: noteRef,
          kindLabel: '材料笔记',
          missingTip: '原记录已删除或过期',
          editLabel: '编辑',
          deleteLabel: '删除',
          onEditNote,
          onRemoveNote,
        }),
        runtime.h(MaterialReferenceCard, {
          reference: missingRef,
          resolved: {missing: true},
          kindLabel: '收藏原文',
          missingTip: '原记录已删除或过期，保留这段原句供查找',
          editLabel: '编辑',
          deleteLabel: '删除',
        }),
      ]),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    const details = host.document.querySelector<HTMLDetailsElement>('.fr-material-turn')!;
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.querySelector('summary')?.textContent?.trim()).toBe('Why use shallowRef?');
    expect(host.document.querySelector('[data-reading-answer]')?.textContent).toBe('Avoid deep proxy overhead.');

    const missingBadge = host.document.querySelector('.fr-material-ref-missing')!;
    expect(missingBadge.getAttribute('aria-label')).toContain('原记录已删除或过期');
    expect(host.document.querySelector('.fr-material-reference.is-vocabulary small')).toBeNull();

    const editBtn = host.document.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
    const deleteBtn = host.document.querySelector<HTMLButtonElement>('button[aria-label="删除"]')!;
    editBtn.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    deleteBtn.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    expect(onEditNote).toHaveBeenCalledWith(noteRef);
    expect(onRemoveNote).toHaveBeenCalledWith(noteRef);
  });
});

describe('MaterialDetailPane SFC', () => {
  it('filters references by chip category and resets filter when switching material', async () => {
    const host = createDomHost();
    const lc = getLearningCenterMessages('zh-CN');
    const makeMaterial = (id: string): MaterialDetailMetadata & {references: MaterialReference[]} => ({
      id,
      kind: 'article',
      title: `Title ${id}`,
      source: {kind: 'article', url: `https://example.org/${id}`},
      locator: {kind: 'text', quote: 'A quote'},
      topics: ['架构', '性能'],
      createdAt: 1,
      updatedAt: 2,
      lastReadAt: 2,
      archivedAt: null,
      references: [
        {kind: 'vocabulary', id: 'v1', excerpt: 'word'},
        {kind: 'session', id: 's1'},
        {kind: 'note', id: 'n1', note: 'local note'},
        {kind: 'memory', id: 'm1'},
      ],
    });
    const current = runtime.ref(makeMaterial('m-1'));
    const app = host.renderer.createApp({
      render: () => runtime.h(MaterialDetailPane, {
        material: current.value,
        resolved: {},
        resume: {href: 'https://example.org/m-1', label: '继续阅读'},
        archived: false,
        busy: false,
        editing: false,
        draft: {title: '', topics: '', url: ''},
        topics: ['架构'],
        note: '',
        editingNoteId: '',
        detailLoading: false,
        detailError: '',
        referenceNext: null,
        messages: lc,
      }),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    expect(host.document.querySelectorAll('.fr-material-reference')).toHaveLength(4);
    const chips = [...host.document.querySelectorAll<HTMLButtonElement>('.fr-material-filter-chip')];
    expect(chips.map(c => c.textContent?.replace(/\s+/gu, ''))).toEqual(['全部4', '收藏1', '问答1', '笔记2']);

    chips[3].dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    expect(host.document.querySelectorAll('.fr-material-reference')).toHaveLength(2);

    current.value = makeMaterial('m-2');
    await host.flush();
    expect(host.document.querySelectorAll('.fr-material-reference')).toHaveLength(4);
  });
});

describe('MaterialBackupDialog SFC', () => {
  it('supports Escape close, clear confirmation, and KeepAlive visibility invalidation', async () => {
    const host = createDomHost();
    const lc = getLearningCenterMessages('zh-CN');
    const materialClear = vi.fn(async () => true);
    (globalThis as any)[KEY] = {materialClear};

    const open = runtime.ref(true);
    const viewVisible = runtime.ref(true);
    const onClose = vi.fn(() => {open.value = false;});
    const afterClear = vi.fn();
    const shared: MaterialBackupSharedBridge = {
      fallbackDownloadUrl: runtime.ref(''),
      fallbackDownloadPending: runtime.ref(false),
      fallbackDownloadUncertain: runtime.ref(false),
      fallbackReleasing: runtime.ref(false),
      lateBackupWarnings: runtime.ref([]),
      lateBackupStatuses: runtime.ref([]),
      getFallbackFile: () => ({name: ''}),
      setFallbackFile: () => undefined,
    };

    const app = host.renderer.createApp({
      render: () => runtime.h(MaterialBackupDialog, {
        open: open.value,
        initialSection: 'clear',
        busy: false,
        viewVisible: viewVisible.value,
        messages: lc,
        shared,
        beginExclusive: () => ({ticket: 1, isCurrent: () => true}),
        endExclusive: () => undefined,
        setError: () => undefined,
        setFeedback: () => undefined,
        refreshAfterImport: async () => true,
        afterClear,
        isActive: () => true,
        onClose,
      }),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    expect(host.document.body.textContent).toContain('清空全部材料？');
    viewVisible.value = false;
    await host.flush();
    expect(host.document.body.textContent).not.toContain('确认清空');

    viewVisible.value = true;
    await host.flush();
    const openClearBtn = [...host.document.querySelectorAll('button')].find(b => b.textContent?.trim() === '清空全部材料')!;
    openClearBtn.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    const confirmBtn = [...host.document.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认清空')!;
    confirmBtn.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    expect(materialClear).toHaveBeenCalledTimes(1);
    expect(afterClear).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('focuses dialog on open, closes on Escape when idle, respects busy guard, and cleans up keydown listener', async () => {
    const host = createDomHost();
    const lc = getLearningCenterMessages('zh-CN');
    (globalThis as any)[KEY] = {materialClear: vi.fn(async () => true)};

    let focused: Element | null = null;
    vi.spyOn(host.window.HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
      focused = this;
    });

    const open = runtime.ref(true);
    const busy = runtime.ref(true);
    const viewVisible = runtime.ref(true);
    const onClose = vi.fn(() => {open.value = false;});
    const shared: MaterialBackupSharedBridge = {
      fallbackDownloadUrl: runtime.ref(''),
      fallbackDownloadPending: runtime.ref(false),
      fallbackDownloadUncertain: runtime.ref(false),
      fallbackReleasing: runtime.ref(false),
      lateBackupWarnings: runtime.ref([]),
      lateBackupStatuses: runtime.ref([]),
      getFallbackFile: () => ({name: ''}),
      setFallbackFile: () => undefined,
    };

    const app = host.renderer.createApp({
      render: () => runtime.h(MaterialBackupDialog, {
        open: open.value,
        busy: busy.value,
        viewVisible: viewVisible.value,
        messages: lc,
        shared,
        beginExclusive: () => ({ticket: 1, isCurrent: () => true}),
        endExclusive: () => undefined,
        setError: () => undefined,
        setFeedback: () => undefined,
        refreshAfterImport: async () => true,
        afterClear: () => undefined,
        isActive: () => true,
        onClose,
      }),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    const dialog = host.document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(focused).toBe(dialog);

    const makeEscEvent = () => Object.assign(new host.window.Event('keydown', {bubbles: true, cancelable: true}), {key: 'Escape'});

    // Busy guard prevents Escape close while operation is in progress
    host.window.dispatchEvent(makeEscEvent());
    await host.flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(open.value).toBe(true);

    // Idle Escape on window closes dialog cleanly
    busy.value = false;
    await host.flush();
    host.window.dispatchEvent(makeEscEvent());
    await host.flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(open.value).toBe(false);

    // After close, window keydown listener is cleaned up
    host.window.dispatchEvent(makeEscEvent());
    await host.flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('MaterialBackupAlerts SFC', () => {
  it('renders every backup alert branch and forwards all action events cleanly', async () => {
    const host = createDomHost();
    const events: string[] = [];
    const state = runtime.reactive({
      backupWarning: '磁盘空间不足',
      largeRestoreRunning: true,
      exportRunning: true,
      exportKeepOpen: true,
      exportBuffered: true,
      exportCapacityPrompt: {recordTooLarge: true, tooManyFrames: true} as {recordTooLarge: boolean; tooManyFrames: boolean} | null,
      fallbackDownloadPending: true,
      fallbackDownloadUncertain: true,
      fallbackReleasing: false,
      lateBackupWarning: '迟到警告',
      lateBackupStatus: '迟到完成',
      hasPendingImport: true,
      canForgetPending: true,
      busy: false,
    });

    const app = host.renderer.createApp({
      render: () => runtime.h(MaterialBackupAlerts, {
        ...state,
        onCancelLargeRestore: () => events.push('cancelLargeRestore'),
        onAbortExport: () => events.push('abortExport'),
        onAnswerExportCapacity: (proceed: boolean) => events.push(`answerExportCapacity:${proceed}`),
        onRetryFallbackDownload: () => events.push('retryFallbackDownload'),
        onReleaseFallbackDownload: () => events.push('releaseFallbackDownload'),
        onClearLateBackupWarning: () => events.push('clearLateBackupWarning'),
        onClearLateBackupStatus: () => events.push('clearLateBackupStatus'),
        onCheckPendingImport: () => events.push('checkPendingImport'),
        onEndPendingImport: () => events.push('endPendingImport'),
        onForgetPendingImport: () => events.push('forgetPendingImport'),
      }),
    });
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    const clickButton = async (label: string, ariaLabel?: string) => {
      const btn = [...host.document.querySelectorAll('button')].find(node =>
        ariaLabel ? node.getAttribute('aria-label') === ariaLabel : node.textContent?.trim() === label,
      );
      expect(btn, `button ${ariaLabel ?? label}`).toBeTruthy();
      btn!.dispatchEvent(new host.window.Event('click', {bubbles: true}));
      await host.flush();
    };

    expect(host.document.body.textContent).toContain('磁盘空间不足');
    expect(host.document.body.textContent).toContain('下载完成前请保持此页面打开。');
    expect(host.document.body.textContent).toContain('正在为下载准备备份。');
    expect(host.document.body.textContent).toContain('超过 128 MiB');
    expect(host.document.body.textContent).toContain('超过 20,000 个恢复分片');
    expect(host.document.body.textContent).toContain('无法确认下载是否开始');
    expect(host.document.body.textContent).not.toContain('检查恢复结果');

    await clickButton('取消恢复');
    await clickButton('取消导出');
    await clickButton('仍然保存备份');
    const capacityCancelBtn = host.document.querySelector('.fr-material-capacity-box .fr-material-dialog-btn')!;
    capacityCancelBtn.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();
    await clickButton('重新下载');
    await clickButton('下载已完成，释放临时数据');
    await clickButton('知道了');
    await clickButton('知道了', '关闭保存结果提示');

    // Toggle secondary branches: certain fallback download + pendingImport visible when restore is idle
    state.largeRestoreRunning = false;
    state.exportRunning = false;
    state.exportCapacityPrompt = null;
    state.fallbackDownloadUncertain = false;
    await host.flush();

    expect(host.document.body.textContent).toContain('下载已发起，关闭页面可能中断下载。');
    await clickButton('检查恢复结果');
    await clickButton('结束未完成恢复');
    await clickButton('不再查询');

    expect(events).toEqual([
      'cancelLargeRestore',
      'abortExport',
      'answerExportCapacity:true',
      'answerExportCapacity:false',
      'retryFallbackDownload',
      'releaseFallbackDownload',
      'clearLateBackupWarning',
      'clearLateBackupStatus',
      'checkPendingImport',
      'endPendingImport',
      'forgetPendingImport',
    ]);

    // Clear all alerts -> renders empty
    Object.assign(state, {
      backupWarning: '',
      fallbackDownloadPending: false,
      lateBackupWarning: '',
      lateBackupStatus: '',
      hasPendingImport: false,
      canForgetPending: false,
    });
    await host.flush();
    expect(host.document.querySelectorAll('.fr-material-alert').length).toBe(0);
  });
});

describe('MaterialWorkspace batch IPC reference loading', () => {
  it('resolves 10 vocabulary refs and 10 session refs in 2 total batch IPC calls instead of 20', async () => {
    const host = createDomHost();
    const refs: MaterialReference[] = [
      ...Array.from({length: 10}, (_, index) => ({kind: 'vocabulary' as const, id: `v-${index}`})),
      ...Array.from({length: 10}, (_, index) => ({kind: 'session' as const, id: `s-${index}`})),
    ];
    const item: MaterialRecord = {
      id: 'batch-mat',
      identityKey: 'article:https://example.org/batch',
      kind: 'article',
      title: 'Batch IPC Material',
      source: {kind: 'article', url: 'https://example.org/batch'},
      topics: ['Perf'],
      references: refs,
      createdAt: 1,
      updatedAt: 2,
      lastReadAt: 2,
      archivedAt: null,
    };
    const sendMessage = vi.fn(async (msg: any) => {
      if (msg.type === VOCABULARY_BOOK_MESSAGE && msg.action === 'getBatch') {
        const entries = Object.fromEntries(msg.ids.map((id: string) => [id, {
          id, term: `Term ${id}`, translations: {'zh-CN': {text: `译文 ${id}`}},
        }]));
        return {success: true, data: {entries}};
      }
      throw new Error(`Unexpected sendMessage: ${JSON.stringify(msg)}`);
    });
    const getSessionsBatch = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, {
      id, text: `Quote ${id}`, context: '', intent: 'meaning', createdAt: 1, updatedAt: 1, oldestTurnAt: 1, turns: [],
    }])));
    const getSession = vi.fn();
    const api = {materialList: vi.fn(async () => [item])};
    (globalThis as any)[KEY] = {
      pages: materialPageFixture(api),
      getSession,
      getSessionsBatch,
      listMemories: vi.fn(async () => []),
      materialClear: vi.fn(async () => true),
      runtime: {
        getURL: (p: string) => `chrome-extension://fixture/${p}`,
        sendMessage,
        onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
      },
    };

    const app = host.renderer.createApp({render: () => runtime.h(MaterialWorkspace)});
    app.mount(host.document.querySelector('main')!);
    disposers.push(() => app.unmount());
    await host.flush();

    const card = host.document.querySelector<HTMLButtonElement>('[data-material-id="batch-mat"]')!;
    card.dispatchEvent(new host.window.Event('click', {bubbles: true}));
    await host.flush();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      type: VOCABULARY_BOOK_MESSAGE,
      action: 'getBatch',
      ids: Array.from({length: 10}, (_, index) => `v-${index}`),
    });
    expect(getSessionsBatch).toHaveBeenCalledTimes(1);
    expect(getSessionsBatch).toHaveBeenCalledWith(Array.from({length: 10}, (_, index) => `s-${index}`));
    expect(getSession).not.toHaveBeenCalled();
    expect(host.document.body.textContent).toContain('Term v-0');
    expect(host.document.body.textContent).toContain('Quote s-9');
  });
});
