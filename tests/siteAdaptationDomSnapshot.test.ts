import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
import {
    createRedactedDomSnapshot,
    sanitizeSnapshotUrl,
    SNAPSHOT_ALLOWED_ATTRIBUTES,
} from '@/src/core/site-adaptation/domSnapshot';
import {startDiagnosticElementPicker} from '@/src/features/self-help/content/elementPicker';
import {collectSiteDiagnosticSnapshot} from '@/src/features/self-help/content/snapshotCollector';
import {
    buildSiteAdaptationDiagnosticBundle,
    formatSiteSnapshotIssueMarkdown,
} from '@/src/services/diagnostics/siteSnapshotReport';

describe('Four-layer local redacted DOM snapshot engine', () => {
    it('sanitizes URLs by stripping query/hash, non-http(s) paths, UUIDs, handles, long IDs, opaque tokens, and PII', () => {
        const cleaned = sanitizeSnapshotUrl(
            'https://app.example.com/users/alice@corp.test/@alice_dev/orders/9823412/items/550e8400-e29b-41d4-a716-446655440000/token/AbCdEfGhIjKlMnOpQrStUvWxYz12/%E0%A4%A/long.readable.article.' + 'word.'.repeat(10) + '?session=secret#private',
        );
        expect(cleaned.sanitizedOrigin).toBe('https://app.example.com');
        expect(cleaned.sanitizedPathname).toContain('/users/:redacted/:@handle/orders/:id/items/:uuid/token/:id/');
        expect(cleaned.sanitizedPathname).toContain('...');
        expect(cleaned.sanitizedPathname).not.toMatch(/alice|9823412|550e8400|secret|private/);
        expect(cleaned.redactedSegments).toBeGreaterThanOrEqual(7);

        expect(sanitizeSnapshotUrl('file:///Users/alice/private.html')).toEqual({
            sanitizedOrigin: 'file',
            sanitizedPathname: '/',
            redactedSegments: 1,
        });
        expect(sanitizeSnapshotUrl('about:blank')).toEqual({
            sanitizedOrigin: 'about',
            sanitizedPathname: '/',
            redactedSegments: 1,
        });
        expect(sanitizeSnapshotUrl('chrome://')).toEqual({
            sanitizedOrigin: 'chrome',
            sanitizedPathname: '/',
            redactedSegments: 0,
        });
        expect(sanitizeSnapshotUrl('not a valid url')).toEqual({
            sanitizedOrigin: 'unknown',
            sanitizedPathname: '/',
            redactedSegments: 0,
        });
    });

    it('redacts all 6 PII categories + custom terms in both lorem and pii-masked-only modes without mutating host DOM', () => {
        const {document} = parseHTML(`<!doctype html><html><body>
            <header class="top-nav"><a href="https://evil.example/?token=abc">External</a></header>
            <main role="main" data-secret="drop-me" style="background:url(https://leak.test/a.png)" onclick="alert(1)">
                <article id="post-alice@corp.test" data-testid="card" aria-label="Contact 13800138000">
                    <script>window.__secret = "sk-proj-THIS_IS_A_SYNTHETIC_EXAMPLE_123456";</script>
                    <!-- comment ignored -->
                    <a id="rel-link" aria-label="" href="/profiles/12345678?auth=xyz">Profile</a>
                    <a id="proto-rel" href="//cdn.example.com/file.js">CDN</a>
                    <p id="target" class="prose">
                        Contact alice@corp.test 13800138000, IP 10.20.30.40,
                        token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue1234,
                        project CodenameApollo in private discussion.
                        <span class="handle">@alice_dev</span>
                        <code>const secretKey = 42;</code>
                        <br>
                        <span>这是一段包含私密内容的中文段落正文。</span>
                    </p>
                </article>
            </main>
        </body></html>`);

        const target = document.getElementById('target')!;
        const htmlBefore = document.body.innerHTML;

        const loremSnapshot = createRedactedDomSnapshot(target, {
            url: 'https://example.com/inbox/98765432?token=secret#frag',
            textMode: 'structural-lorem',
            customTerms: ['CodenameApollo'],
            readComputedStyle: () => ({
                display: 'block',
                overflow: 'hidden',
                'font-size': '14px',
                'background-image': 'url(https://should-not-appear.test/x.png)',
                'line-height': 'url(https://evil.test/font)',
            }),
        });

        // Host DOM is strictly untouched.
        expect(document.body.innerHTML).toBe(htmlBefore);
        expect(SNAPSHOT_ALLOWED_ATTRIBUTES).toContain('aria-label');
        expect(loremSnapshot.textMode).toBe('structural-lorem');
        expect(loremSnapshot.targetSelector).toBe('[data-fr-snapshot-target="true"]');
        expect(loremSnapshot.minimalHtml).toContain('data-fr-snapshot-target="true"');
        expect(loremSnapshot.minimalHtml).toContain('CODE_TOKEN');
        expect(loremSnapshot.minimalHtml).toContain('@user_handle');
        expect(loremSnapshot.minimalHtml).toContain('<!-- sibling -->');
        expect(loremSnapshot.minimalHtml).toContain('href="/profiles/:id"');
        expect(loremSnapshot.minimalHtml).not.toMatch(/alice@corp\.test|13800138000|10\.20\.30\.40|eyJhbGci|CodenameApollo|secretKey|drop-me|onclick|evil\.example|cdn\.example|私密内容|private discussion/);
        expect(loremSnapshot.redactionSummary.piiHits).toBeGreaterThanOrEqual(5);
        expect(loremSnapshot.redactionSummary.droppedAttributes).toBeGreaterThanOrEqual(4);
        expect(loremSnapshot.redactionSummary.truncatedNodes).toBeGreaterThanOrEqual(1); // <script> skipped
        expect(loremSnapshot.computedStyleSummary).toEqual({
            display: 'block',
            overflow: 'hidden',
            'font-size': '14px',
        });

        // Raw structural + PII-masked-only mode preserves non-sensitive prose while still masking every PII item.
        const piiOnlySnapshot = createRedactedDomSnapshot(target, {
            url: 'https://example.com/inbox/98765432',
            textMode: 'pii-masked-only',
            customTerms: ['CodenameApollo'],
            readComputedStyle: () => ({
                getPropertyValue: (prop: string) => (prop === 'display' ? 'flex' : ''),
            }),
        });
        expect(piiOnlySnapshot.textMode).toBe('pii-masked-only');
        expect(piiOnlySnapshot.minimalHtml).toContain('private discussion');
        expect(piiOnlySnapshot.minimalHtml).toContain('这是一段包含私密内容的中文段落正文。');
        expect(piiOnlySnapshot.minimalHtml).not.toMatch(/alice@corp\.test|13800138000|10\.20\.30\.40|eyJhbGci|CodenameApollo/);
        expect(piiOnlySnapshot.computedStyleSummary).toEqual({display: 'flex'});
    });

    it('enforces maxAncestorDepth, maxNodes, maxHtmlBytes, open Shadow DOM host chain, and faulty style reader guards', () => {
        const {document} = parseHTML('<!doctype html><html><body><div id="outer-host"></div></body></html>');
        const outerHost = document.getElementById('outer-host')!;
        const outerShadow = outerHost.attachShadow({mode: 'open'});
        const innerHost = document.createElement('section');
        outerShadow.appendChild(innerHost);
        const innerShadow = innerHost.attachShadow({mode: 'open'});

        // Deep nested container with many child nodes and very long text.
        const container = document.createElement('div');
        for (let i = 0; i < 30; i += 1) {
            const p = document.createElement('p');
            p.textContent = i === 0 ? 'A'.repeat(2500) : `Paragraph content item ${i} with extra text for truncation testing.`;
            container.appendChild(p);
        }
        innerShadow.appendChild(container);

        const snapshot = createRedactedDomSnapshot(container, {
            url: 'https://shadow.example.com/feed',
            maxAncestorDepth: 2,
            maxNodes: 10,
            maxHtmlBytes: 600,
            readComputedStyle: () => { throw new Error('blocked'); },
        });

        expect(snapshot.page.isInOpenShadowDom).toBe(true);
        expect(snapshot.page.shadowHostChain).toEqual(['div', 'section']);
        expect(snapshot.redactionSummary.truncatedNodes).toBeGreaterThan(0);
        expect(new TextEncoder().encode(snapshot.minimalHtml).byteLength).toBeLessThanOrEqual(600);
        expect(snapshot.minimalHtml.endsWith('<!-- truncated -->')).toBe(true);
        expect(snapshot.computedStyleSummary).toEqual({});

        // Non-finite limits fall back to safe defaults; null computedStyle returns {}.
        const fallbackSnapshot = createRedactedDomSnapshot(outerHost, {
            url: 'https://shadow.example.com/',
            maxAncestorDepth: Number.NaN,
            maxNodes: Number.POSITIVE_INFINITY,
            maxHtmlBytes: Number.NaN,
            readComputedStyle: () => null,
        });
        expect(fallbackSnapshot.computedStyleSummary).toEqual({});
    });

    it('builds allowlisted SiteAdaptationDiagnosticBundle, formats Issue Markdown, and collects from content DOM', () => {
        const {document} = parseHTML('<!doctype html><html><body><article><p id="p1">Readable content block.</p></article></body></html>');
        const target = document.getElementById('p1')!;

        // Collector with defaultView.getComputedStyle and location.
        Object.defineProperty(document, 'defaultView', {
            configurable: true,
            value: {
                getComputedStyle: () => ({getPropertyValue: (p: string) => (p === 'display' ? 'block' : '')}),
            },
        });
        Object.defineProperty(document, 'location', {
            configurable: true,
            value: {href: 'https://news.example.com/story/123456?ref=nav'},
        });

        const bundle = collectSiteDiagnosticSnapshot(target, {
            extensionVersion: '0.0.44',
            browser: 'firefox',
            manifestVersion: 2,
            officialRuleRevision: 42,
            translationScope: 'all',
            displayMode: 'translation-only',
            symptom: 'over-translated-ui',
            matchedRuleIds: ['news-site', 'news-site', 'invalid id!'],
            degradedRuleIds: ['flaky-rule'],
            customRuleOverrideActive: true,
            targetDecisionKind: 'keep-original',
            targetDecisionReason: 'news-site:protect',
        });

        expect(bundle.schemaVersion).toBe(2);
        expect(bundle.kind).toBe('site-adaptation-snapshot');
        expect(bundle.environment).toEqual({
            extensionVersion: '0.0.44',
            browser: 'firefox',
            manifestVersion: 2,
            officialRuleRevision: 42,
            translationScope: 'all',
            displayMode: 'translation-only',
        });
        expect(bundle.issueReport).toEqual({symptom: 'over-translated-ui', expectedBehavior: 'keep-original'});
        expect(bundle.adaptationTrace.matchedRuleIds).toEqual(['news-site']);
        expect(bundle.adaptationTrace.degradedRuleIds).toEqual(['flaky-rule']);
        expect(bundle.sanitizedDom.computedStyleSummary).toEqual({display: 'block'});

        const markdown = formatSiteSnapshotIssueMarkdown(bundle);
        expect(markdown).toContain('`https://news.example.com/story/:id`');
        expect(markdown).toContain('`news-site`');
        expect(markdown).toContain('`flaky-rule`');
        expect(markdown).toContain('rev.42');

        // Untrusted / missing metadata falls back to safe allowlisted defaults.
        const fallbackBundle = buildSiteAdaptationDiagnosticBundle({
            snapshot: createRedactedDomSnapshot(target, {url: 'https://example.com/'}),
            extensionVersion: 'bad-version',
            browser: 'unknown' as never,
            officialRuleRevision: 0,
            symptom: 'layout-broken',
            expectedBehavior: 'invalid' as never,
            targetDecisionKind: 'invalid' as never,
            targetDecisionReason: '   ',
        });
        expect(fallbackBundle.environment).toEqual({
            extensionVersion: '0.0.0',
            browser: 'chrome',
            manifestVersion: 3,
            officialRuleRevision: null,
            translationScope: 'content',
            displayMode: 'bilingual',
        });
        expect(fallbackBundle.issueReport).toEqual({symptom: 'layout-broken', expectedBehavior: 'fix-layout'});
        expect(fallbackBundle.adaptationTrace.targetDecision).toEqual({kind: 'generic-candidate', reason: 'unspecified'});

        const emptyMarkdown = formatSiteSnapshotIssueMarkdown(fallbackBundle);
        expect(emptyMarkdown).toContain('None (generic candidate detection)');
        expect(emptyMarkdown).toContain('builtin');

        // Explicit valid expectedBehavior overrides symptom default.
        const explicitExpected = buildSiteAdaptationDiagnosticBundle({
            snapshot: createRedactedDomSnapshot(target, {url: 'https://example.com/'}),
            symptom: 'missing-content',
            expectedBehavior: 'translate',
        });
        expect(explicitExpected.issueReport).toEqual({symptom: 'missing-content', expectedBehavior: 'translate'});

        // Collector works even when defaultView & location are missing.
        Object.defineProperty(document, 'defaultView', {configurable: true, value: null});
        Object.defineProperty(document, 'location', {configurable: true, value: null});
        const minimalBundle = collectSiteDiagnosticSnapshot(target);
        expect(minimalBundle.page.sanitizedOrigin).toBe('https://unknown.invalid');
    });

    it('highlights elements, selects target on click, cancels on Escape, and cleans up picker resources completely', () => {
        const {document} = parseHTML('<!doctype html><html><body><p id="pick-me">Pickable</p><span id="zero"></span></body></html>');
        const target = document.getElementById('pick-me')!;
        const zero = document.getElementById('zero')!;
        target.getBoundingClientRect = () => ({top: 10, left: 20, width: 100, height: 30} as DOMRect);
        zero.getBoundingClientRect = () => ({top: 0, left: 0, width: 0, height: 0} as DOMRect);

        const listeners = new Map<string, Set<(event: Event) => void>>();
        const origAdd = document.addEventListener.bind(document);
        const origRemove = document.removeEventListener.bind(document);
        document.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn as (event: Event) => void);
            origAdd(type, fn);
        }) as typeof document.addEventListener;
        document.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
            listeners.get(type)?.delete(fn as (event: Event) => void);
            origRemove(type, fn);
        }) as typeof document.removeEventListener;

        const dispatch = (type: string, event: Partial<Event & KeyboardEvent>) => {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(event as Event);
        };

        // Selection flow.
        const onSelect = vi.fn();
        const onCancel = vi.fn();
        const session = startDiagnosticElementPicker({document, onSelect, onCancel});
        expect(session.isActive()).toBe(true);
        const overlay = document.querySelector<HTMLElement>('[data-fr-snapshot-picker="true"]')!;
        expect(overlay).not.toBeNull();

        // Pointer move over valid element, zero-size element, own overlay, and non-element target.
        dispatch('pointermove', {target});
        expect(overlay.style.display).toBe('block');
        expect(overlay.style.width).toBe('100px');
        dispatch('pointermove', {target: zero});
        expect(overlay.style.display).toBe('none');
        dispatch('pointermove', {target: overlay});
        expect(overlay.style.display).toBe('none');
        dispatch('pointermove', {target: document.createTextNode('txt')});
        expect(overlay.style.display).toBe('none');

        // Non-Escape key, click on own overlay, and click on non-element text node are ignored.
        dispatch('keydown', {key: 'Enter', preventDefault: vi.fn(), stopPropagation: vi.fn()});
        dispatch('click', {target: overlay, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        dispatch('click', {target: document.createTextNode('txt'), preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(onSelect).not.toHaveBeenCalled();

        // Click on valid target selects and cleans up.
        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        dispatch('click', {target, preventDefault, stopPropagation});
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(stopPropagation).toHaveBeenCalledOnce();
        expect(onSelect).toHaveBeenCalledWith(target);
        expect(session.isActive()).toBe(false);
        expect(document.querySelector('[data-fr-snapshot-picker="true"]')).toBeNull();
        expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);

        // Repeated cancel/dispose after completion is a safe no-op.
        session.cancel();
        session.dispose();
        expect(onCancel).not.toHaveBeenCalled();

        // Escape cancellation flow.
        const onCancelEsc = vi.fn();
        const escSession = startDiagnosticElementPicker({document, onSelect: vi.fn(), onCancel: onCancelEsc});
        dispatch('keydown', {key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(onCancelEsc).toHaveBeenCalledOnce();
        expect(escSession.isActive()).toBe(false);

        // Explicit cancel() and dispose() flows.
        const onCancelManual = vi.fn();
        const manualSession = startDiagnosticElementPicker({document, onSelect: vi.fn(), onCancel: onCancelManual});
        manualSession.cancel();
        expect(onCancelManual).toHaveBeenCalledOnce();
        const disposeSession = startDiagnosticElementPicker({document, onSelect: vi.fn()});
        disposeSession.dispose();
        expect(disposeSession.isActive()).toBe(false);

        // Fallback to documentElement when document.body is null.
        Object.defineProperty(document, 'body', {configurable: true, get: () => null});
        const headlessSession = startDiagnosticElementPicker({document, onSelect: vi.fn()});
        expect(document.documentElement.querySelector('[data-fr-snapshot-picker="true"]')).not.toBeNull();
        headlessSession.dispose();
        expect(document.documentElement.querySelector('[data-fr-snapshot-picker="true"]')).toBeNull();
    });
});
