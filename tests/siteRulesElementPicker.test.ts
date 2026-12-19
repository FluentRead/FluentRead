import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {countSelectorMatches, generateStableSelector} from '@/src/features/site-rules/content/stableSelector';
import {
    buildPickSelectorPatch,
    isRuleElementPickerActive,
    RULE_ELEMENT_PICKER_HOST_ATTRIBUTE,
    RULE_ELEMENT_PICKER_MAX_VISITED,
    startRuleElementPicker,
    type RuleElementPickResult,
} from '@/src/features/site-rules/content/ruleElementPicker';

type ListenerRecord = {type: string; listener: (event: any) => void; signal?: AbortSignal};

function rect(left: number, top: number, width: number, height: number): DOMRect {
    return {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})} as DOMRect;
}

function createPickerHarness(html = `<html><body>
    <main id="article-main">
        <p data-testid="lead-para" class="flex p-4 text-sm css-1a2b3c article-lead">Hello world</p>
        <div id="hidden-box">Hidden</div>
        <div id="transparent-box">Transparent</div>
        <div id="zero-box">Zero</div>
        <div id="own-ui" data-fluent-read-ui="floating-ball"><span>UI</span></div>
        <div id="owned-node" data-fr-translation-owned="true"><span>Owned</span></div>
        <section class="card-body"><span aria-label="Author bio">Bio</span></section>
    </main>
</body></html>`) {
    const {document} = parseHTML(html);
    const windowListeners: ListenerRecord[] = [];
    const styles = new WeakMap<Element, {visibility: string; opacity: string}>();
    const rects = new WeakMap<Element, DOMRect>();
    const hitStack: {current: Element[]} = {current: []};
    let shadowRoot: ShadowRoot | null = null;
    let hostElement: HTMLElement | null = null;

    const fakeWindow = {
        innerWidth: 1000,
        innerHeight: 600,
        addEventListener: (type: string, listener: (event: any) => void, init?: {signal?: AbortSignal}) => {
            windowListeners.push({type, listener, signal: init?.signal});
        },
        getComputedStyle: (element: Element) => styles.get(element) ?? {visibility: 'visible', opacity: '1'},
    };

    const docRecord = document as unknown as Record<string, unknown>;
    Object.defineProperty(document, 'defaultView', {configurable: true, get: () => fakeWindow});
    docRecord.elementsFromPoint = () => hitStack.current;

    const origCreateElement = document.createElement.bind(document);
    docRecord.createElement = (tag: string) => {
        const el = origCreateElement(tag) as HTMLElement;
        el.focus = vi.fn();
        const origAdd = el.addEventListener.bind(el);
        el.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, init?: boolean | AddEventListenerOptions) => {
            origAdd(type, listener, init);
            if (typeof init === 'object' && init.signal) {
                init.signal.addEventListener('abort', () => el.removeEventListener(type, listener, init), {once: true});
            }
        }) as typeof el.addEventListener;
        if (tag === 'fluent-read-rule-picker') {
            hostElement = el;
            const origAttach = el.attachShadow.bind(el);
            el.attachShadow = (init: ShadowRootInit) => {
                shadowRoot = origAttach(init);
                return shadowRoot;
            };
        }
        return el;
    };

    for (const element of document.querySelectorAll('*')) {
        element.getBoundingClientRect = () => rects.get(element) ?? rect(40, 80, 300, 40);
    }

    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', document);

    const emit = (type: string, extra: Record<string, unknown> = {}) => {
        const event = {
            type,
            clientX: 50,
            clientY: 90,
            key: '',
            preventDefault: vi.fn(),
            stopImmediatePropagation: vi.fn(),
            composedPath: () => [] as EventTarget[],
            ...extra,
        };
        for (const record of [...windowListeners]) {
            if (record.type === type && !record.signal?.aborted) record.listener(event);
        }
        return event;
    };

    return {
        document,
        fakeWindow,
        styles,
        rects,
        hitStack,
        windowListeners,
        emit,
        host: () => hostElement,
        shadow: () => shadowRoot!,
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('stableSelector generation and matching', () => {
    it('prefers data-testid, semantic id, aria-label, stable class, and nth-of-type fallback while filtering volatile classes', () => {
        const {document} = parseHTML(`<html><body>
            <div id="root-shell">
                <p data-testid="hero-title" class="p-4 flex css-abc123">Hero</p>
                <section id="content-main">
                    <span id="react-12345" class="flex p-2 bg-red-500 hover:bg-red-600 css-1x2y3z Card__title__a1b2c3 fr-injected a1b2c3d4 semantic-card">A</span>
                    <div aria-label='Quote "main"'>Q</div>
                    <ul class="item-list">
                        <li class="p-2">First</li>
                        <li class="p-2">Second</li>
                    </ul>
                </section>
            </div>
        </body></html>`);

        const hero = document.querySelector('[data-testid="hero-title"]')!;
        expect(generateStableSelector(hero)).toBe('[data-testid="hero-title"]');

        const main = document.getElementById('content-main')!;
        expect(generateStableSelector(main)).toBe('#content-main');

        // Volatile id (react-12345) and utility/hash/fr- classes are skipped; semantic-card is kept
        const card = document.getElementById('react-12345')!;
        expect(generateStableSelector(card)).toBe('span.semantic-card');

        // aria-label quotes escaped
        const quoted = document.querySelector('[aria-label]')!;
        expect(generateStableSelector(quoted)).toBe('div[aria-label="Quote \\"main\\""]');

        // Ambiguous siblings fall back to :nth-of-type
        const secondLi = document.querySelectorAll('li')[1]!;
        expect(generateStableSelector(secondLi)).toBe('li:nth-of-type(2)');
        expect(countSelectorMatches('li', document)).toBe(2);
        expect(countSelectorMatches(':::invalid', document)).toBe(0);
    });

    it('handles detached elements, duplicate testids, control-char attributes, and deep trees', () => {
        const {document} = parseHTML(`<html><body>
            <div class="dup"><p data-testid="same">1</p></div>
            <div class="dup"><p data-testid="same">2</p></div>
            <div id="ctl" aria-label="bad\u0007label"></div>
        </body></html>`);

        // Detached element with no parent and non-word char in stable class exercises escapeIdentifier
        const detached = document.createElement('section');
        detached.className = 'standalone.box';
        expect(generateStableSelector(detached)).toBe('section.standalone\\.box');

        // Duplicate data-testid climbs parent chain until unique
        const secondSame = document.querySelectorAll('[data-testid="same"]')[1]!;
        expect(generateStableSelector(secondSame)).toBe('div.dup:nth-of-type(2) > [data-testid="same"]');

        // Control char in aria-label is rejected, falling back to id
        expect(generateStableSelector(document.getElementById('ctl')!)).toBe('#ctl');

        // Non-unique deeply nested tree (> MAX_DEPTH) terminates cleanly without hanging
        const root = document.createElement('div');
        let cursor = root;
        for (let i = 0; i < 30; i += 1) {
            const child = document.createElement('div');
            cursor.appendChild(child);
            cursor = child;
        }
        expect(generateStableSelector(cursor).split(' > ')).toHaveLength(24);
    });
});

describe('ruleElementPicker ShadowDOM visual picker', () => {
    it('builds include and exclude selector patches symmetrically', () => {
        expect(buildPickSelectorPatch('include', '.lead')).toEqual({
            content: ['+ .lead'],
            exclude: ['- .lead'],
        });
        expect(buildPickSelectorPatch('exclude', '.ad')).toEqual({
            exclude: ['+ .ad'],
            content: ['- .ad'],
        });
    });

    it('highlights pickable elements, skips own UI/invisible/transparent/over-budget elements, and picks include/exclude', () => {
        const harness = createPickerHarness();
        const lead = harness.document.querySelector('[data-testid="lead-para"]')!;
        const hidden = harness.document.getElementById('hidden-box')!;
        const transparent = harness.document.getElementById('transparent-box')!;
        const zero = harness.document.getElementById('zero-box')!;
        const ownUi = harness.document.querySelector('#own-ui span')!;
        const owned = harness.document.querySelector('#owned-node span')!;

        harness.styles.set(hidden, {visibility: 'hidden', opacity: '1'});
        harness.styles.set(transparent, {visibility: 'visible', opacity: '0'});
        harness.rects.set(zero, rect(0, 0, 0, 0));

        const onPick = vi.fn<(result: RuleElementPickResult) => void>();
        const onCancel = vi.fn();

        expect(isRuleElementPickerActive()).toBe(false);
        const handle = startRuleElementPicker({onPick, onCancel});
        expect(isRuleElementPickerActive()).toBe(true);
        // Re-entrant start returns existing handle
        expect(startRuleElementPicker({onPick: vi.fn()})).toBe(handle);
        expect(harness.host()!.getAttribute('data-fluent-read-ui')).toBe(RULE_ELEMENT_PICKER_HOST_ATTRIBUTE);
        expect(harness.host()!.isConnected).toBe(true);

        // Skips documentElement, body, own UI, owned translation node, hidden, transparent, zero-size, and finds lead
        harness.hitStack.current = [harness.document.documentElement, harness.document.body, ownUi, owned, hidden, transparent, zero, lead];
        harness.emit('pointermove');
        // Second identical pointermove hits early return
        harness.emit('pointermove');

        const box = harness.shadow().querySelector('.fr-rule-picker-box') as HTMLElement;
        expect(box.classList.contains('is-visible')).toBe(true);
        expect(box.style.width).toBe('304px');

        // Over-budget elementsFromPoint (> 500 unpickable elements) returns null safely
        harness.hitStack.current = Array.from({length: RULE_ELEMENT_PICKER_MAX_VISITED + 5}, () => zero);
        harness.emit('pointermove');
        expect(box.classList.contains('is-visible')).toBe(false);

        // Pointer events outside own UI are blocked; inside own UI are allowed
        const blockedDown = harness.emit('pointerdown');
        expect(blockedDown.preventDefault).toHaveBeenCalledOnce();
        const ownDown = harness.emit('pointerdown', {composedPath: () => [harness.host()!]});
        expect(ownDown.preventDefault).not.toHaveBeenCalled();

        // Click on nothing does not select
        harness.hitStack.current = [zero];
        harness.emit('click');
        expect(harness.shadow().querySelector('.fr-rule-picker-panel')!.classList.contains('is-visible')).toBe(false);

        // Click on lead selects it, shows selector & compact match badge + icon action buttons, places panel
        harness.hitStack.current = [lead];
        const panel = harness.shadow().querySelector('.fr-rule-picker-panel') as HTMLElement;
        Object.defineProperty(panel, 'offsetWidth', {configurable: true, value: 260});
        Object.defineProperty(panel, 'offsetHeight', {configurable: true, value: 40});
        harness.emit('click');
        expect(panel.classList.contains('is-visible')).toBe(true);
        expect(harness.shadow().querySelector('.fr-rule-picker-selector')!.textContent).toBe('[data-testid="lead-para"]');
        expect(harness.shadow().querySelector('.fr-rule-picker-count')!.textContent).toBe('×1');
        expect(harness.shadow().querySelector('[data-picker-action="include"]')!.getAttribute('aria-label')).toBe('纳入翻译');
        expect(harness.shadow().querySelector('[data-picker-action="exclude"]')!.getAttribute('aria-label')).toBe('排除翻译');
        expect(harness.shadow().querySelector('[data-picker-action="cancel"]')!.getAttribute('aria-label')).toBe('取消');

        // Pointermove while selected or from own UI is ignored
        harness.emit('pointermove');
        harness.emit('click', {composedPath: () => [harness.host()!]});

        // Scroll updates box/panel position (including placing panel above when near bottom of viewport)
        harness.rects.set(lead, rect(40, 560, 300, 40));
        harness.emit('scroll');
        expect(panel.style.transform).toContain('translate(40px,');

        // Clicking include emits include patch and disposes cleanly
        const buttons = harness.shadow().querySelectorAll('button');
        buttons[0]!.click();
        expect(onPick).toHaveBeenCalledWith({
            action: 'include',
            selector: '[data-testid="lead-para"]',
            matchCount: 1,
            patch: {content: ['+ [data-testid="lead-para"]'], exclude: ['- [data-testid="lead-para"]']},
        });
        expect(isRuleElementPickerActive()).toBe(false);
        expect(harness.host()!.isConnected).toBe(false);
        // Repeated dispose is a no-op
        handle.dispose();
        expect(onCancel).not.toHaveBeenCalled();
    });

    it('supports exclude pick, Escape cancel, contextmenu cancel, cancel button, detached selected target, and pagehide cleanup', () => {
        const harness = createPickerHarness();
        const bio = harness.document.querySelector('[aria-label="Author bio"]')!;
        harness.hitStack.current = [bio];

        // 1. Exclude pick
        const onPick = vi.fn();
        startRuleElementPicker({onPick});
        harness.emit('click');
        const excludeBtn = harness.shadow().querySelectorAll('button')[1]!;
        excludeBtn.click();
        expect(onPick).toHaveBeenCalledWith(expect.objectContaining({
            action: 'exclude',
            selector: 'span[aria-label="Author bio"]',
            patch: {exclude: ['+ span[aria-label="Author bio"]'], content: ['- span[aria-label="Author bio"]']},
        }));

        // 2. Non-Escape key ignored; Escape cancels
        const onCancel = vi.fn();
        startRuleElementPicker({onPick: vi.fn(), onCancel});
        const enter = harness.emit('keydown', {key: 'Enter'});
        expect(enter.preventDefault).not.toHaveBeenCalled();
        const esc = harness.emit('keydown', {key: 'Escape'});
        expect(esc.preventDefault).toHaveBeenCalledOnce();
        expect(onCancel).toHaveBeenCalledOnce();
        expect(isRuleElementPickerActive()).toBe(false);

        // 3. Right-click (contextmenu) cancels
        const onCancel2 = vi.fn();
        startRuleElementPicker({onPick: vi.fn(), onCancel: onCancel2});
        const ctx = harness.emit('contextmenu');
        expect(ctx.preventDefault).toHaveBeenCalledOnce();
        expect(onCancel2).toHaveBeenCalledOnce();

        // 4. Cancel button cancels; detached selected element clears selection on resize
        const onCancel3 = vi.fn();
        startRuleElementPicker({onPick: vi.fn(), onCancel: onCancel3});
        harness.emit('click');
        bio.remove();
        harness.emit('resize');
        expect(harness.shadow().querySelector('.fr-rule-picker-panel')!.classList.contains('is-visible')).toBe(false);
        harness.shadow().querySelectorAll('button')[2]!.click();
        expect(onCancel3).toHaveBeenCalledOnce();

        // 5. pagehide disposes without calling onCancel
        const onCancel4 = vi.fn();
        startRuleElementPicker({onPick: vi.fn(), onCancel: onCancel4});
        harness.emit('pagehide');
        expect(isRuleElementPickerActive()).toBe(false);
        expect(onCancel4).not.toHaveBeenCalled();
    });
});
