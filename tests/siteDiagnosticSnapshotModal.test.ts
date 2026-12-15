import * as runtime from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as i18n from '@/src/core/i18n';
import {UI_LANGUAGE_BUNDLES} from '@/src/core/i18n/bundles';
import {siteDiagnosticChineseMessages, siteDiagnosticMessages} from '@/src/core/i18n/messages/siteDiagnostic';
import type {UiLanguage} from '@/src/core/i18n';
import type {SnapshotTextMode} from '@/src/core/site-adaptation/domSnapshot';
import DiagnosticNotice from '@/src/features/self-help/ui/DiagnosticNotice.vue';
import SiteDiagnosticSnapshotModal from '@/src/features/self-help/ui/SiteDiagnosticSnapshotModal.vue';
import type {SiteAdaptationDiagnosticBundle, SiteDiagnosticSymptom} from '@/src/services/diagnostics/siteSnapshotReport';

const loadLanguage = async (language: UiLanguage) => {
    if (language !== 'zh-CN') i18n.registerUiLanguageBundle(language, UI_LANGUAGE_BUNDLES[language]);
    return true;
};
const ensureUiLanguageBundle = vi.fn(loadLanguage);
vi.mock('@/src/platform/i18n/uiLanguageBundles', () => ({
    ensureUiLanguageBundle: (language: UiLanguage) => ensureUiLanguageBundle(language),
}));

interface Host {
    tag: string;
    text: string;
    props: Record<string, any>;
    children: Host[];
    parent: Host | null;
    focus: ReturnType<typeof vi.fn>;
}

const node = (tag: string, text = ''): Host => runtime.markRaw({
    tag,
    text,
    props: {},
    children: [],
    parent: null,
    focus: vi.fn(),
});

function all(root: Host, predicate: (value: Host) => boolean): Host[] {
    return [...(predicate(root) ? [root] : []), ...root.children.flatMap((child) => all(child, predicate))];
}

function contents(root: Host): string {
    return root.text + root.children.map(contents).join('');
}

async function settle() {
    for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        await runtime.nextTick();
    }
}

function createBundle(overrides: {
    textMode?: SnapshotTextMode;
    symptom?: SiteDiagnosticSymptom;
    matchedRuleIds?: string[];
    degradedRuleIds?: string[];
    officialRuleRevision?: number | null;
    isInOpenShadowDom?: boolean;
    computedStyleSummary?: Record<string, string>;
} = {}): SiteAdaptationDiagnosticBundle {
    const textMode = overrides.textMode ?? 'structural-lorem';
    const symptom = overrides.symptom ?? 'missing-content';
    return {
        schemaVersion: 2,
        kind: 'site-adaptation-snapshot',
        environment: {
            extensionVersion: '0.0.44',
            browser: 'chrome',
            manifestVersion: 3,
            officialRuleRevision: overrides.officialRuleRevision !== undefined ? overrides.officialRuleRevision : 18,
            translationScope: 'content',
            displayMode: 'bilingual',
        },
        page: {
            sanitizedOrigin: 'https://example.com',
            sanitizedPathname: '/articles/:id',
            isInOpenShadowDom: overrides.isInOpenShadowDom ?? false,
            shadowHostChain: overrides.isInOpenShadowDom ? ['article-shell'] : [],
        },
        issueReport: {
            symptom,
            expectedBehavior: symptom === 'over-translated-ui' ? 'keep-original' : symptom === 'layout-broken' ? 'fix-layout' : 'translate',
        },
        adaptationTrace: {
            matchedRuleIds: overrides.matchedRuleIds ?? ['example-news'],
            degradedRuleIds: overrides.degradedRuleIds ?? ['legacy-card'],
            customRuleOverrideActive: false,
            targetDecision: {kind: 'prune-subtree', reason: 'example-news:exclude'},
        },
        sanitizedDom: {
            textMode,
            redactionSummary: {
                piiHits: 3,
                piiByCategory: {email: 1, phone: 1, secret: 1},
                droppedAttributes: 4,
                truncatedNodes: 2,
                urlSegmentsRedacted: 2,
            },
            minimalHtml: textMode === 'structural-lorem'
                ? '<article><p data-fr-snapshot-target="true">Lorem ipsum dolor</p></article>'
                : '<article><p data-fr-snapshot-target="true">Original structure a***@c***.com</p></article>',
            targetSelector: '[data-fr-snapshot-target="true"]',
            computedStyleSummary: overrides.computedStyleSummary ?? {display: 'block', overflow: 'hidden'},
        },
    };
}

let dispose: (() => void) | undefined;

afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    ensureUiLanguageBundle.mockReset().mockImplementation(loadLanguage);
});

async function mountModal(initialProps: Record<string, unknown> = {}) {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {onLine: true, clipboard: {writeText: clipboardWrite}});
    const createdAnchor = {href: '', download: '', click: vi.fn()};
    vi.stubGlobal('document', {createElement: vi.fn(() => createdAnchor)});
    const createObjectURL = vi.fn(() => 'blob:snapshot-1');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, {createObjectURL, revokeObjectURL}));

    const onClose = vi.fn();
    const onMode = vi.fn();
    const onSymptom = vi.fn();
    const props = runtime.shallowReactive({
        open: true,
        bundle: createBundle(),
        language: 'zh-CN',
        ...initialProps,
    });

    const remove = (value: Host) => {
        if (value.parent) value.parent.children.splice(value.parent.children.indexOf(value), 1);
        value.parent = null;
    };
    const renderer = runtime.createRenderer<Host, Host>({
        patchProp(value, key, _old, next) { value.props[key] = next; },
        insert(value, parent, anchor) {
            remove(value);
            const at = anchor ? parent.children.indexOf(anchor) : -1;
            parent.children.splice(at < 0 ? parent.children.length : at, 0, value);
            value.parent = parent;
        },
        remove,
        createElement: (tag) => node(tag),
        createText: (text) => node('#text', text),
        createComment: (text) => node('#comment', text),
        setText(value, text) { value.text = text; },
        setElementText(value, text) { value.text = text; value.children = []; },
        parentNode: (value) => value.parent,
        nextSibling: (value) => value.parent?.children[value.parent.children.indexOf(value) + 1] ?? null,
        setScopeId() {},
        insertStaticContent(content, parent, anchor) {
            const value = node('#static', content);
            const at = anchor ? parent.children.indexOf(anchor) : -1;
            parent.children.splice(at < 0 ? parent.children.length : at, 0, value);
            value.parent = parent;
            return [value, value];
        },
    });

    const app = renderer.createApp({
        setup: () => () => runtime.h(SiteDiagnosticSnapshotModal as runtime.Component, {
            ...props,
            onClose,
            'onUpdate:textMode': onMode,
            'onUpdate:symptom': onSymptom,
        }),
    });
    const root = node('root');
    app.mount(root);
    dispose = () => app.unmount();
    await settle();

    const findByAttr = (attr: string, value?: string) => all(root, (el) =>
        attr in el.props && (value === undefined || el.props[attr] === value))[0];

    return {
        root,
        props,
        onClose,
        onMode,
        onSymptom,
        clipboardWrite,
        createdAnchor,
        createObjectURL,
        revokeObjectURL,
        findByAttr,
    };
}

describe('SiteDiagnosticSnapshotModal & 8-locale site-diagnostic i18n', () => {
    it('provides complete 8-locale translations with identical keys and zero scaffold placeholders', () => {
        const expectedKeys = Object.keys(siteDiagnosticChineseMessages).sort();
        expect(expectedKeys.length).toBeGreaterThanOrEqual(30);
        for (const [locale, catalog] of Object.entries(siteDiagnosticMessages)) {
            expect(Object.keys(catalog).sort(), locale).toEqual(expectedKeys);
            for (const [key, value] of Object.entries(catalog)) {
                expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
                expect(value, `${locale}:${key}`).not.toContain(`[${locale}]`);
            }
        }
    });

    it('renders matched rules, redaction badges, mode/symptom switching, tabs, copy/download, keyboard close, and cleanup', async () => {
        vi.useFakeTimers();
        const rebuild = vi.fn(({textMode, symptom}: {textMode: SnapshotTextMode; symptom: SiteDiagnosticSymptom}) =>
            createBundle({textMode, symptom}));
        const m = await mountModal({rebuild});

        // Renders dialog with ARIA, 4-column redaction KPI strip, URL/decision tooltips, matched/degraded rules, and DOM preview.
        const dialog = m.findByAttr('data-site-diagnostic-modal')!;
        expect(dialog.props.role).toBe('dialog');
        expect(dialog.props['aria-modal']).toBe('true');
        expect(m.findByAttr('data-snapshot-url')!.props.title).toBe('https://example.com/articles/:id');
        expect(m.findByAttr('data-snapshot-decision')!.props.title).toBe('prune-subtree · example-news:exclude');
        expect(contents(m.findByAttr('data-snapshot-pii-count')!)).toContain('敏感信息 3 处');
        expect(contents(m.findByAttr('data-snapshot-attrs-count')!)).toContain('已移除属性 4 项');
        expect(contents(m.findByAttr('data-snapshot-url-count')!)).toContain('已清洗路径 2 段');
        expect(contents(m.findByAttr('data-snapshot-nodes-count')!)).toContain('已裁剪节点 2 个');
        expect(contents(m.root)).toContain('example-news');
        expect(contents(m.root)).toContain('legacy-card');
        expect(contents(m.root)).toContain('Lorem ipsum dolor');

        // Clicking already-active mode is a no-op; switching mode invokes rebuild and updates DOM preview.
        m.findByAttr('data-snapshot-mode', 'structural-lorem')!.props.onClick();
        await settle();
        expect(m.onMode).not.toHaveBeenCalled();

        m.findByAttr('data-snapshot-mode', 'pii-masked-only')!.props.onClick();
        await settle();
        expect(m.onMode).toHaveBeenCalledWith('pii-masked-only');
        expect(rebuild).toHaveBeenCalledWith({textMode: 'pii-masked-only', symptom: 'missing-content'});
        expect(contents(m.root)).toContain('Original structure a***@c***.com');

        // Switching symptom pills works with rebuild; clicking same symptom is a no-op.
        m.findByAttr('data-snapshot-symptom', 'missing-content')!.props.onClick();
        await settle();
        expect(m.onSymptom).not.toHaveBeenCalled();

        m.findByAttr('data-snapshot-symptom', 'over-translated-ui')!.props.onClick();
        await settle();
        expect(m.onSymptom).toHaveBeenCalledWith('over-translated-ui');
        expect(rebuild).toHaveBeenLastCalledWith({textMode: 'pii-masked-only', symptom: 'over-translated-ui'});

        // Switch preview tab to JSON and back to DOM.
        m.findByAttr('data-snapshot-tab', 'json')!.props.onClick();
        await settle();
        const jsonPreview = m.findByAttr('data-snapshot-json-preview')!;
        expect(contents(jsonPreview)).toContain('"schemaVersion": 2');
        expect(contents(jsonPreview)).toContain('"over-translated-ui"');
        m.findByAttr('data-snapshot-tab', 'dom')!.props.onClick();
        await settle();
        expect(m.findByAttr('data-snapshot-dom-preview')).toBeDefined();

        // Copy JSON & Copy Issue template with auto-clearing feedback.
        m.findByAttr('data-snapshot-copy-json')!.props.onClick();
        await settle();
        expect(m.clipboardWrite).toHaveBeenCalledTimes(1);
        expect(m.findByAttr('data-snapshot-status')).toBeDefined();

        m.findByAttr('data-snapshot-copy-issue')!.props.onClick();
        await settle();
        expect(m.clipboardWrite).toHaveBeenCalledTimes(2);
        expect(m.clipboardWrite.mock.calls[1]![0]).toContain('### Site Adaptation Diagnostic Snapshot');
        vi.advanceTimersByTime(3000);
        await settle();
        expect(m.findByAttr('data-snapshot-status')).toBeUndefined();

        // Copy failure shows alert.
        m.clipboardWrite.mockRejectedValueOnce(new Error('denied'));
        m.findByAttr('data-snapshot-copy-json')!.props.onClick();
        await settle();
        expect(m.findByAttr('data-snapshot-error')).toBeDefined();

        // Download JSON creates & revokes Blob URL, and handles failures gracefully.
        m.findByAttr('data-snapshot-download')!.props.onClick();
        await settle();
        expect(m.createdAnchor.click).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(1000);
        expect(m.revokeObjectURL).toHaveBeenCalledWith('blob:snapshot-1');

        m.createObjectURL.mockImplementationOnce(() => { throw new Error('disk full'); });
        m.findByAttr('data-snapshot-download')!.props.onClick();
        await settle();
        expect(m.findByAttr('data-snapshot-error')).toBeDefined();

        // Trigger another download so unmount clears pending timer & revokes URL.
        m.findByAttr('data-snapshot-download')!.props.onClick();
        await settle();

        // Escape and close button emit close.
        const backdrop = m.findByAttr('data-site-diagnostic-backdrop')!;
        const escEvent = {key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn()};
        backdrop.props.onKeydown(escEvent);
        await settle();
        expect(escEvent.preventDefault).toHaveBeenCalledOnce();
        expect(m.onClose).toHaveBeenCalledTimes(1);

        m.findByAttr('data-snapshot-close')!.props.onClick();
        await settle();
        expect(m.onClose).toHaveBeenCalledTimes(2);

        // Backdrop self click emits close.
        backdrop.props.onClick({target: backdrop, currentTarget: backdrop});
        await settle();
        expect(m.onClose).toHaveBeenCalledTimes(3);

        // Unmount clears pending download timers cleanly.
        dispose?.();
        dispose = undefined;
        expect(m.revokeObjectURL).toHaveBeenCalledTimes(2);
    });

    it('handles closed state, empty rules, shadow badge, builtin revision, non-rebuild symptom updates, and locale switching', async () => {
        const m = await mountModal({
            open: true,
            bundle: null,
            language: 'en-US',
        });
        expect(m.findByAttr('data-site-diagnostic-modal')).toBeUndefined();

        m.props.open = false;
        await settle();
        m.props.bundle = createBundle({
            matchedRuleIds: [],
            degradedRuleIds: [],
            officialRuleRevision: null,
            isInOpenShadowDom: true,
            computedStyleSummary: {},
        });
        m.props.open = true;
        await settle();

        expect(m.findByAttr('data-snapshot-shadow-badge')).toBeDefined();
        expect(contents(m.root)).toContain('Built-in baseline rules');
        expect(contents(m.root)).toContain('No site-specific rule matched');

        // Without rebuild prop, symptom updates activeBundle issueReport reactively.
        m.findByAttr('data-snapshot-symptom', 'layout-broken')!.props.onClick();
        await settle();
        m.findByAttr('data-snapshot-tab', 'json')!.props.onClick();
        await settle();
        expect(contents(m.findByAttr('data-snapshot-json-preview')!)).toContain('"fix-layout"');

        m.findByAttr('data-snapshot-symptom', 'over-translated-ui')!.props.onClick();
        await settle();
        expect(contents(m.findByAttr('data-snapshot-json-preview')!)).toContain('"keep-original"');

        m.findByAttr('data-snapshot-symptom', 'spa-not-updating')!.props.onClick();
        await settle();
        expect(contents(m.findByAttr('data-snapshot-json-preview')!)).toContain('"translate"');

        // Switching mode without rebuild still emits update:textMode cleanly.
        m.findByAttr('data-snapshot-mode', 'pii-masked-only')!.props.onClick();
        await settle();
        expect(m.onMode).toHaveBeenCalledWith('pii-masked-only');

        // Switching language while a previous bundle request is pending ignores stale completion, and loaded=false is handled.
        let resolveStale!: (value: boolean) => void;
        ensureUiLanguageBundle.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveStale = resolve; }));
        m.props.language = 'fr-FR';
        await settle();
        ensureUiLanguageBundle.mockResolvedValueOnce(false);
        m.props.language = 'ko-KR';
        await settle();
        resolveStale(true);
        await settle();

        // Switching language to zh-TW refreshes localized UI labels; bundle load errors do not throw.
        m.props.language = 'zh-TW';
        await settle();
        expect(contents(m.root)).toContain('去識別化 DOM 故障快照');

        ensureUiLanguageBundle.mockRejectedValueOnce(new Error('offline bundle'));
        m.props.language = 'ja-JP';
        await settle();

        // Closing modal clears feedback cleanly.
        m.props.open = false;
        await settle();
        expect(m.findByAttr('data-site-diagnostic-modal')).toBeUndefined();
    });

    it('renders the redacted DOM snapshot trigger inside DiagnosticNotice when snapshotAvailable is enabled', async () => {
        vi.stubGlobal('navigator', {onLine: true});
        vi.stubGlobal('document', {
            activeElement: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        });
        vi.stubGlobal('window', {
            innerHeight: 700,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        });

        const onSnapshot = vi.fn();
        const remove = (value: Host) => {
            if (value.parent) value.parent.children.splice(value.parent.children.indexOf(value), 1);
            value.parent = null;
        };
        const renderer = runtime.createRenderer<Host, Host>({
            patchProp(value, key, _old, next) { value.props[key] = next; },
            insert(value, parent, anchor) {
                remove(value);
                const at = anchor ? parent.children.indexOf(anchor) : -1;
                parent.children.splice(at < 0 ? parent.children.length : at, 0, value);
                value.parent = parent;
            },
            remove,
            createElement: (tag) => node(tag),
            createText: (text) => node('#text', text),
            createComment: (text) => node('#comment', text),
            setText(value, text) { value.text = text; },
            setElementText(value, text) { value.text = text; value.children = []; },
            parentNode: (value) => value.parent,
            nextSibling: (value) => value.parent?.children[value.parent.children.indexOf(value) + 1] ?? null,
            setScopeId() {},
            insertStaticContent(content, parent, anchor) {
                const value = node('#static', content);
                const at = anchor ? parent.children.indexOf(anchor) : -1;
                parent.children.splice(at < 0 ? parent.children.length : at, 0, value);
                value.parent = parent;
                return [value, value];
            },
        });
        const app = renderer.createApp({
            setup: () => () => runtime.h(DiagnosticNotice as runtime.Component, {
                diagnostic: {code: 'no-content'},
                language: 'zh-CN',
                snapshotAvailable: true,
                onSnapshot,
            }),
        });
        const root = node('root');
        app.mount(root);
        dispose = () => app.unmount();
        await settle();

        // Open details popover, click snapshot trigger, verify 'snapshot' event emitted.
        const detailsBtn = all(root, (el) => 'data-diagnostic-details-toggle' in el.props)[0]!;
        detailsBtn.props.onClick();
        await settle();
        const snapshotBtn = all(root, (el) => 'data-diagnostic-snapshot' in el.props)[0]!;
        expect(contents(snapshotBtn)).toContain('生成脱敏 DOM 快照');
        snapshotBtn.props.onClick();
        await settle();
        expect(onSnapshot).toHaveBeenCalledOnce();
    });

    it('按语言真实复数规则渲染单数/复数指标，并支持 radiogroup 与 tablist 方向键导航', async () => {
        const singleBundle = createBundle();
        singleBundle.sanitizedDom.redactionSummary = {
            piiHits: 1,
            piiByCategory: {email: 1},
            droppedAttributes: 1,
            truncatedNodes: 1,
            urlSegmentsRedacted: 1,
        };
        const m = await mountModal({bundle: singleBundle, language: 'en-US'});
        expect(contents(m.findByAttr('data-snapshot-attrs-count')!)).toBe('1 attribute stripped');
        expect(contents(m.findByAttr('data-snapshot-nodes-count')!)).toBe('1 node trimmed');
        expect(contents(m.findByAttr('data-snapshot-url-count')!)).toBe('1 URL segment masked');

        // radiogroup 方向键切换并跳过无关按键
        const loremRadio = m.findByAttr('data-snapshot-mode', 'structural-lorem')!;
        const piiRadio = m.findByAttr('data-snapshot-mode', 'pii-masked-only')!;
        expect(loremRadio.props.tabindex).toBe(0);
        expect(piiRadio.props.tabindex).toBe(-1);
        const noopMode = {key: 'a', preventDefault: vi.fn()};
        loremRadio.props.onKeydown(noopMode);
        expect(noopMode.preventDefault).not.toHaveBeenCalled();
        const rightMode = {key: 'ArrowRight', preventDefault: vi.fn()};
        loremRadio.props.onKeydown(rightMode);
        await settle();
        expect(rightMode.preventDefault).toHaveBeenCalledOnce();
        expect(m.onMode).toHaveBeenCalledWith('pii-masked-only');
        expect(piiRadio.props.tabindex).toBe(0);

        // tablist 方向键切换并跳过无关按键
        const domTab = m.findByAttr('data-snapshot-tab', 'dom')!;
        const jsonTab = m.findByAttr('data-snapshot-tab', 'json')!;
        expect(domTab.props.tabindex).toBe(0);
        expect(jsonTab.props.tabindex).toBe(-1);
        const noopTab = {key: 'a', preventDefault: vi.fn()};
        domTab.props.onKeydown(noopTab);
        expect(noopTab.preventDefault).not.toHaveBeenCalled();
        const rightTab = {key: 'ArrowRight', preventDefault: vi.fn()};
        domTab.props.onKeydown(rightTab);
        await settle();
        expect(rightTab.preventDefault).toHaveBeenCalledOnce();
        expect(m.findByAttr('data-snapshot-json-preview')).toBeDefined();
        expect(jsonTab.props.tabindex).toBe(0);
    });
});
