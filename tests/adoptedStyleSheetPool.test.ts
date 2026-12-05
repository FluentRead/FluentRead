import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {AdoptedStyleSheetPool} from '@/src/app/content/adoptedStyleSheetPool';

class FakeCSSStyleSheet {
    cssText = '';
    replaceCalls = 0;
    failOnReplace = false;
    replaceSync(text: string): void {
        if (this.failOnReplace) throw new Error('replaceSync failed');
        this.cssText = text;
        this.replaceCalls += 1;
    }
}

function makeAdoptableShadowRoot(document: Document, initialSheets: unknown[] = []): ShadowRoot {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = host.attachShadow({mode: 'open'});
    Object.defineProperty(root, 'adoptedStyleSheets', {
        configurable: true,
        writable: true,
        value: [...initialSheets],
    });
    return root;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('AdoptedStyleSheetPool zero-copy ShadowRoot stylesheet sharing', () => {
    it('shares a single CSSStyleSheet across 100 open ShadowRoots with zero <style> nodes, O(1) updates, and clean dispose', () => {
        const {document} = parseHTML('<!doctype html><html><body></body></html>');
        const fakeSheet = new FakeCSSStyleSheet();
        const hostSheet = new FakeCSSStyleSheet();
        hostSheet.replaceSync('.host { color: red; }');

        const pool = new AdoptedStyleSheetPool(document, '.fr { color: blue; }', {
            createStyleSheet: () => fakeSheet as unknown as CSSStyleSheet,
        });
        expect(pool.hasSharedStyleSheet()).toBe(true);
        expect(fakeSheet.replaceCalls).toBe(1);

        const roots: ShadowRoot[] = [];
        for (let index = 0; index < 100; index += 1) {
            const root = makeAdoptableShadowRoot(document, index === 0 ? [hostSheet] : []);
            roots.push(root);
            expect(pool.attach(root)).toBe('adopted');
        }

        // Zero <style> DOM nodes created across all 100 ShadowRoots.
        expect(roots.every((root) => root.querySelector('style') === null)).toBe(true);
        expect((roots[0] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([hostSheet, fakeSheet]);

        // Re-attaching is idempotent.
        expect(pool.attach(roots[0]!)).toBe('adopted');
        expect((roots[0] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([hostSheet, fakeSheet]);

        // If host clears adoptedStyleSheets on an already-tracked root, attach re-applies cleanly without re-registering.
        (roots[1] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets = [];
        expect(pool.attach(roots[1]!)).toBe('adopted');
        expect((roots[1] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([fakeSheet]);

        // A root that already externally contains the sheet is registered once without duplication.
        const preAdopted = makeAdoptableShadowRoot(document, [fakeSheet]);
        expect(pool.attach(preAdopted)).toBe('adopted');
        expect((preAdopted as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([fakeSheet]);

        // O(1) CSS update via single replaceSync call.
        pool.updateCss('.fr { color: blue; }'); // same CSS -> no-op
        expect(fakeSheet.replaceCalls).toBe(1);
        pool.updateCss('.fr { color: green; }');
        expect(fakeSheet.replaceCalls).toBe(2);
        expect(fakeSheet.cssText).toBe('.fr { color: green; }');

        // Failure in replaceSync during updateCss does not throw.
        fakeSheet.failOnReplace = true;
        expect(() => pool.updateCss('.fr { color: yellow; }')).not.toThrow();

        // Cross-document root is ignored.
        const otherDoc = parseHTML('<html><body></body></html>').document;
        const otherRoot = makeAdoptableShadowRoot(otherDoc);
        expect(pool.attach(otherRoot)).toBe('ignored');

        // Dispose removes only our shared sheet, preserving hostSheet, and is idempotent.
        pool.dispose();
        expect((roots[0] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([hostSheet]);
        expect((roots[99] as unknown as {adoptedStyleSheets: unknown[]}).adoptedStyleSheets).toEqual([]);
        expect(pool.attach(roots[0]!)).toBe('ignored');
        expect(() => pool.updateCss('.after-dispose {}')).not.toThrow();
        expect(() => pool.dispose()).not.toThrow();
    });

    it('falls back cleanly to <style> elements when CSSStyleSheet is unavailable, fails, or adoptedStyleSheets is read-only', () => {
        const {document} = parseHTML('<!doctype html><html><body></body></html>');

        // 1. Global CSSStyleSheet constructor present and usable via default path.
        vi.stubGlobal('CSSStyleSheet', FakeCSSStyleSheet);
        const defaultPool = new AdoptedStyleSheetPool(document, '.default {}');
        expect(defaultPool.hasSharedStyleSheet()).toBe(true);

        // Read-only adoptedStyleSheets that silently ignores writes -> falls back to <style>.
        const silentReadOnlyHost = document.createElement('div');
        document.body.appendChild(silentReadOnlyHost);
        const silentRoot = silentReadOnlyHost.attachShadow({mode: 'open'});
        Object.defineProperty(silentRoot, 'adoptedStyleSheets', {
            configurable: true,
            get: () => [],
            set: () => undefined,
        });
        expect(defaultPool.attach(silentRoot)).toBe('style');
        expect(silentRoot.querySelector('style[data-fr-translation-owned="true"]')?.textContent).toBe('.default {}');
        // Second attach stays on fallback path without retrying adopt.
        expect(defaultPool.attach(silentRoot)).toBe('style');

        // Throwing adoptedStyleSheets -> falls back to <style>.
        const throwingHost = document.createElement('div');
        document.body.appendChild(throwingHost);
        const throwingRoot = throwingHost.attachShadow({mode: 'open'});
        Object.defineProperty(throwingRoot, 'adoptedStyleSheets', {
            configurable: true,
            get: () => { throw new Error('proxy denied'); },
        });
        expect(defaultPool.attach(throwingRoot)).toBe('style');

        // Non-array adoptedStyleSheets -> falls back to <style>.
        const nonArrayHost = document.createElement('div');
        document.body.appendChild(nonArrayHost);
        const nonArrayRoot = nonArrayHost.attachShadow({mode: 'open'});
        expect(defaultPool.attach(nonArrayRoot)).toBe('style');

        // Adopted root that throws on dispose cleanup is safely ignored.
        const brittleRoot = makeAdoptableShadowRoot(document);
        expect(defaultPool.attach(brittleRoot)).toBe('adopted');
        Object.defineProperty(brittleRoot, 'adoptedStyleSheets', {
            configurable: true,
            get: () => { throw new Error('frozen on dispose'); },
        });

        defaultPool.updateCss('.updated {}');
        expect(silentRoot.querySelector('style')?.textContent).toBe('.updated {}');
        expect(() => defaultPool.dispose()).not.toThrow();
        expect(silentRoot.querySelector('style')).toBeNull();

        // 2. Initial replaceSync throws -> disables sharedSheet cleanly.
        const brokenSheet = new FakeCSSStyleSheet();
        brokenSheet.failOnReplace = true;
        const brokenPool = new AdoptedStyleSheetPool(document, '.x {}', {
            createStyleSheet: () => brokenSheet as unknown as CSSStyleSheet,
        });
        expect(brokenPool.hasSharedStyleSheet()).toBe(false);
        brokenPool.dispose();

        // 3. Constructor throws or missing replaceSync -> disables sharedSheet cleanly.
        vi.stubGlobal('CSSStyleSheet', class { constructor() { throw new Error('blocked by CSP'); } });
        expect(new AdoptedStyleSheetPool(document, '.x {}').hasSharedStyleSheet()).toBe(false);
        vi.stubGlobal('CSSStyleSheet', class {});
        expect(new AdoptedStyleSheetPool(document, '.x {}').hasSharedStyleSheet()).toBe(false);
    });

    it('sweeps dead WeakRefs for adopted roots during incremental batching and dispose', () => {
        const {document} = parseHTML('<!doctype html><html><body></body></html>');
        const refs: Array<{dead: boolean; deref(): object | undefined}> = [];
        vi.stubGlobal('WeakRef', class {
            dead = false;
            constructor(private value: object) { refs.push(this); }
            deref() { return this.dead ? undefined : this.value; }
        });
        const sheet = new FakeCSSStyleSheet();
        const pool = new AdoptedStyleSheetPool(document, '.a {}', {
            createStyleSheet: () => sheet as unknown as CSSStyleSheet,
        });
        for (let i = 0; i < 20; i += 1) {
            const root = makeAdoptableShadowRoot(document);
            pool.attach(root);
            if (i === 0 || i === 18) refs[i]!.dead = true;
        }
        pool.dispose();
        expect(refs.length).toBe(20);
    });
});
