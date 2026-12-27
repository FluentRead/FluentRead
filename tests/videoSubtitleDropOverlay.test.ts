import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    SubtitleDropOverlay,
    detectSubtitleFormat,
    isSupportedSubtitleFileName,
    parseDroppedSubtitleText,
} from '@/src/features/video-subtitle/content/subtitleDropOverlay';

let currentEventCtor: typeof Event = Event;

function makeDragEvent(
    type: string,
    options: {
        isTrusted?: boolean;
        files?: Array<{name: string; text: () => Promise<string>}>;
        types?: string[];
        readOnlyDropEffect?: boolean;
        noDataTransfer?: boolean;
    } = {},
): DragEvent {
    const event = new currentEventCtor(type, {cancelable: true, bubbles: true}) as unknown as DragEvent;
    Object.defineProperty(event, 'isTrusted', {value: options.isTrusted ?? true, configurable: true});
    if (!options.noDataTransfer) {
        const dt: Record<string, unknown> = {
            files: options.files ?? [],
            types: options.types ?? (options.files?.length ? ['Files'] : []),
        };
        if (options.readOnlyDropEffect) {
            Object.defineProperty(dt, 'dropEffect', {
                get: () => 'none',
                set: () => { throw new Error('readonly'); },
            });
        } else {
            dt.dropEffect = 'none';
        }
        Object.defineProperty(event, 'dataTransfer', {value: dt, configurable: true});
    }
    return event;
}

function createDomFixture(withShadow = true) {
    const {document, window} = parseHTML('<html><body><video id="v"></video></body></html>');
    currentEventCtor = window.Event as unknown as typeof Event;
    const video = document.getElementById('v') as unknown as HTMLVideoElement;
    let rect = {top: 10, left: 20, width: 640, height: 360};
    video.getBoundingClientRect = () => rect as DOMRect;
    if (withShadow) {
        const origCreateElement = document.createElement.bind(document);
        document.createElement = ((tag: string) => {
            const el = origCreateElement(tag);
            if (tag === 'div') {
                (el as unknown as {attachShadow: (init: ShadowRootInit) => HTMLElement}).attachShadow = () => {
                    const shadow = origCreateElement('div');
                    shadow.setAttribute('data-fake-shadow', 'true');
                    el.appendChild(shadow);
                    return shadow;
                };
            }
            return el;
        }) as typeof document.createElement;
    }
    return {
        document: document as unknown as Document,
        window: window as unknown as Window,
        video,
        setRect: (next: typeof rect) => { rect = next; },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('subtitleDropOverlay parsers', () => {
    it('detects supported subtitle file names and formats from extension or content', () => {
        expect(isSupportedSubtitleFileName('movie.srt')).toBe(true);
        expect(isSupportedSubtitleFileName('movie.VTT')).toBe(true);
        expect(isSupportedSubtitleFileName('anime.ass')).toBe(true);
        expect(isSupportedSubtitleFileName('anime.ssa')).toBe(true);
        expect(isSupportedSubtitleFileName('readme')).toBe(false);
        expect(isSupportedSubtitleFileName('notes.txt')).toBe(false);

        expect(detectSubtitleFormat('a.srt')).toBe('srt');
        expect(detectSubtitleFormat('a.vtt')).toBe('vtt');
        expect(detectSubtitleFormat('a.ass')).toBe('ass');
        expect(detectSubtitleFormat('a.ssa')).toBe('ass');
        expect(detectSubtitleFormat('', 'WEBVTT\n\n00:01.000 --> 00:02.000\nHi')).toBe('vtt');
        expect(detectSubtitleFormat('', '[Script Info]\nTitle: Test')).toBe('ass');
        expect(detectSubtitleFormat('', 'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi')).toBe('ass');
        expect(detectSubtitleFormat('', '00:00:01,000 --> 00:00:02,000\nHello')).toBe('srt');
        expect(detectSubtitleFormat('unknown.txt', 'plain text')).toBeNull();
    });

    it('parses SRT, WebVTT, and ASS/SSA cues cleanly and rejects invalid blocks', () => {
        expect(parseDroppedSubtitleText('   ')).toEqual([]);
        expect(parseDroppedSubtitleText('not a subtitle', 'plain.txt')).toEqual([]);

        const srt = [
            '\uFEFF2',
            '00:00:05,000 --> 00:00:07,500',
            '<i>Second</i> &amp; &lt;b&gt;line&lt;/b&gt;<br/>&quot;quoted&quot; &#39;ok&#39;&nbsp;!',
            '',
            '1',
            '00:00:01,000 --> 00:00:03,000',
            'First line',
            '',
            'bad-block-without-arrow',
            '',
            '00:00:04,000 --> 00:00:02,000',
            'Reversed timing',
            '',
            'bad --> 00:00:02,000',
            'Bad start',
            '',
            '-00:00:01,000 --> 00:00:02,000',
            'Negative',
            '',
            '00:-01:01,000 --> 00:00:02,000',
            'Negative minutes',
            '',
            '00:ab:01,000 --> 00:00:02,000',
            'Non-numeric minutes',
            '',
            '00:00:08,000 --> 00:00:09,000',
            '<i>   </i>',
        ].join('\r\n');
        const srtCues = parseDroppedSubtitleText(srt, 'sample.srt');
        expect(srtCues).toEqual([
            {startMs: 1000, durationMs: 2000, text: 'First line'},
            {startMs: 5000, durationMs: 2500, text: 'Second & <b>line</b>\n"quoted" \'ok\' !'},
        ]);

        const vtt = [
            'WEBVTT',
            '',
            'NOTE comment block',
            '',
            'STYLE',
            '::cue { color: white; }',
            '',
            'REGION',
            'id:top',
            '',
            '00:01.250 --> 00:03.750 align:start',
            '<v Speaker>Hello <c>VTT</c>',
            '',
            '01:00:00.000 --> 01:00:02.000',
            'Hour mark',
        ].join('\n');
        const vttCues = parseDroppedSubtitleText(vtt, 'sample.vtt');
        expect(vttCues).toEqual([
            {startMs: 1250, durationMs: 2500, text: 'Hello VTT'},
            {startMs: 3_600_000, durationMs: 2000, text: 'Hour mark'},
        ]);

        const ass = [
            '[Script Info]',
            '; comment line',
            'Title: Demo',
            '[Events]',
            'Format: Layer, Start, End, Style, Text',
            'Dialogue: 0,0:00:01.5,0:00:03.25,Default,{\\an8}Hello,\\Nworld\\h!',
            'Dialogue: 0,0:00:04.000,0:00:05,Default,Exact seconds',
            'Dialogue: 0,bad,0:00:06.00,Default,Bad time',
            'Dialogue: 0,0:00:07.00,0:00:06.00,Default,Reversed',
            'Dialogue: 0,0:00:08.00,0:00:09.00,Default,{\\an8}',
            'Dialogue: incomplete',
            'NotDialogue: ignored',
        ].join('\n');
        const assCues = parseDroppedSubtitleText(ass, 'demo.ass');
        expect(assCues).toEqual([
            {startMs: 1500, durationMs: 1750, text: 'Hello,\nworld !'},
            {startMs: 4000, durationMs: 1000, text: 'Exact seconds'},
        ]);

        // Format line missing required columns falls back to default indices
        const assFallbackFormat = [
            '[Events]',
            'Format: Layer, Foo',
            'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Fallback works',
        ].join('\n');
        expect(parseDroppedSubtitleText(assFallbackFormat, 'fallback.ass')).toEqual([
            {startMs: 1000, durationMs: 1000, text: 'Fallback works'},
        ]);

        // Non-standard Format where Text appears before Start/End preserves commas inside Text
        const assTextBeforeTiming = [
            '[Events]',
            'Format: Layer, Text, Start, End',
            'Dialogue: 0,Hello, world,0:00:01.00,0:00:02.50',
            'Dialogue: 0,0:00:03.00',
            'Dialogue: 0,',
            'Dialogue: 0,MissingEnd',
            'Format: Text, Start, End',
            'Dialogue: Only, two,0:00:04.00,0:00:05.00',
        ].join('\n');
        expect(parseDroppedSubtitleText(assTextBeforeTiming, 'reordered.ass')).toEqual([
            {startMs: 1000, durationMs: 1500, text: 'Hello, world'},
            {startMs: 4000, durationMs: 1000, text: 'Only, two'},
        ]);
    });
});

describe('SubtitleDropOverlay DOM lifecycle & security guard', () => {
    it('shows ShadowDOM drop zone over video, enforces event.isTrusted, parses dropped file, and cleans up', async () => {
        const fixture = createDomFixture(true);
        const onLoadSubtitles = vi.fn();
        const onError = vi.fn();
        let enabled = true;

        const overlay = new SubtitleDropOverlay({
            getVideo: () => fixture.video,
            isEnabled: () => enabled,
            onLoadSubtitles,
            onError,
            document: fixture.document,
            window: fixture.window,
        });

        // Non-file dragenter or no dataTransfer is ignored
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {noDataTransfer: true}));
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['text/plain']}));
        expect(overlay.isVisible()).toBe(false);

        // Disabled or 0x0 video rect is ignored
        enabled = false;
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(overlay.isVisible()).toBe(false);
        enabled = true;
        fixture.setRect({top: 0, left: 0, width: 0, height: 0});
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(overlay.isVisible()).toBe(false);

        // Valid dragenter shows overlay and positions over video
        fixture.setRect({top: 10, left: 20, width: 640, height: 360});
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(overlay.isVisible()).toBe(true);
        const host = fixture.document.querySelector('.fr-subtitle-drop-host')!;
        expect(host).toBeTruthy();
        expect(host.parentElement).toBe(fixture.document.documentElement);
        expect(host.getAttribute('data-theme')).toBe('auto');
        expect(host.getAttribute('translate')).toBe('no');
        const zone = host.querySelector('.fr-subtitle-drop-zone') as HTMLElement;
        expect(zone.style.width).toBe('640px');
        expect(zone.style.height).toBe('360px');
        const icon = zone.querySelector('.fr-subtitle-drop-icon');
        expect(icon).toBeTruthy();
        expect(icon?.querySelectorAll('path, rect').length).toBe(3);
        expect(zone.querySelector('.fr-subtitle-drop-pill')?.textContent).toBe('SRT · VTT · ASS');
        const fallbackStyle = host.querySelector('style')?.textContent ?? '';
        expect(fallbackStyle).toContain('all: initial !important');
        expect(fallbackStyle).toContain('--fr-color-surface');

        // Re-entering increments depth and reuses existing zone
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {files: [{name: 'a.srt', text: async () => ''}]}));
        fixture.document.dispatchEvent(makeDragEvent('dragover', {readOnlyDropEffect: true}));
        fixture.document.dispatchEvent(makeDragEvent('dragover'));
        fixture.document.dispatchEvent(makeDragEvent('dragleave'));
        expect(overlay.isVisible()).toBe(true); // depth 2 -> 1

        // Untrusted synthetic drop MUST be rejected
        const fakeDrop = makeDragEvent('drop', {
            isTrusted: false,
            files: [{name: 'evil.srt', text: async () => '1\n00:00:01,000 --> 00:00:02,000\nInjected'}],
        });
        fixture.document.dispatchEvent(fakeDrop);
        expect(fakeDrop.defaultPrevented).toBe(false);
        expect(onLoadSubtitles).not.toHaveBeenCalled();

        // Trusted drop loads and parses subtitle file
        const validDrop = makeDragEvent('drop', {
            isTrusted: true,
            files: [{name: 'ep1.srt', text: async () => '1\n00:00:01,000 --> 00:00:03,000\nHello'}],
        });
        fixture.document.dispatchEvent(validDrop);
        expect(validDrop.defaultPrevented).toBe(true);
        expect(overlay.isVisible()).toBe(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(onLoadSubtitles).toHaveBeenCalledWith({
            fileName: 'ep1.srt',
            format: 'srt',
            cues: [{startMs: 1000, durationMs: 2000, text: 'Hello'}],
        });

        // Trusted drop when not visible is ignored
        fixture.document.dispatchEvent(makeDragEvent('drop', {isTrusted: true, files: []}));
        expect(onError).not.toHaveBeenCalled();

        // Dispose removes host & is idempotent
        overlay.dispose();
        overlay.dispose();
        expect(fixture.document.querySelector('.fr-subtitle-drop-host')).toBeNull();
    });

    it('handles error branches, dragleave/dragend, non-shadow fallback, and disposal during async read', async () => {
        const fixture = createDomFixture(false);
        const onLoadSubtitles = vi.fn();
        const onError = vi.fn();
        const overlay = new SubtitleDropOverlay({
            getVideo: () => fixture.video,
            onLoadSubtitles,
            onError,
            document: fixture.document,
            window: fixture.window,
        });

        // dragover / dragleave / dragend while hidden are noops
        fixture.document.dispatchEvent(makeDragEvent('dragover'));
        fixture.document.dispatchEvent(makeDragEvent('dragleave'));
        fixture.document.dispatchEvent(makeDragEvent('dragend'));

        // dragenter -> dragleave to depth 0 hides
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(overlay.isVisible()).toBe(true);
        fixture.document.dispatchEvent(makeDragEvent('dragleave'));
        expect(overlay.isVisible()).toBe(false);

        // dragenter -> dragend hides
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('dragend'));
        expect(overlay.isVisible()).toBe(false);

        // dragenter -> video disappears during resize -> syncPosition hides overlay
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.setRect({top: 0, left: 0, width: 0, height: 0});
        fixture.window.dispatchEvent(new currentEventCtor('resize'));
        expect(overlay.isVisible()).toBe(false);
        fixture.setRect({top: 0, left: 0, width: 320, height: 180});

        // Drop with no files
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {isTrusted: true, files: []}));
        expect(onError).toHaveBeenCalledWith('no-subtitle-file');

        // Drop with unsupported file
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {isTrusted: true, files: [{name: 'a.pdf', text: async () => ''}]}));
        expect(onError).toHaveBeenCalledWith('unsupported-subtitle-file');

        // Drop with oversized file is rejected before calling file.text()
        const oversizedTextSpy = vi.fn(async () => '1\n00:00:01,000 --> 00:00:02,000\nToo big');
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {
            isTrusted: true,
            files: [{name: 'huge.srt', size: 10 * 1024 * 1024 + 1, text: oversizedTextSpy} as unknown as {name: string; text: () => Promise<string>}],
        }));
        await Promise.resolve();
        expect(oversizedTextSpy).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledWith('subtitle-file-too-large');

        // Drop with empty subtitle file
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {isTrusted: true, files: [{name: 'empty.vtt', text: async () => 'WEBVTT'}]}));
        await Promise.resolve();
        await Promise.resolve();
        expect(onError).toHaveBeenCalledWith('empty-subtitle-file');

        // Drop where file.text() rejects
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {isTrusted: true, files: [{name: 'bad.srt', text: async () => { throw new Error('io'); }}]}));
        await Promise.resolve();
        await Promise.resolve();
        expect(onError).toHaveBeenCalledWith('subtitle-read-failed');

        // Dispose while file.text() is still pending ignores both resolve and reject
        let resolvePending!: (value: string) => void;
        let rejectPending!: (reason: unknown) => void;
        const overlay2 = new SubtitleDropOverlay({
            getVideo: () => fixture.video,
            onLoadSubtitles,
            onError,
            document: fixture.document,
            window: fixture.window,
        });
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {
            isTrusted: true,
            files: [{name: 'late.srt', text: () => new Promise<string>(r => { resolvePending = r; })}],
        }));
        overlay2.dispose();
        resolvePending('1\n00:00:01,000 --> 00:00:02,000\nLate');
        await Promise.resolve();
        expect(onLoadSubtitles).not.toHaveBeenCalled();

        const overlay3 = new SubtitleDropOverlay({
            getVideo: () => fixture.video,
            onLoadSubtitles,
            onError,
            document: fixture.document,
            window: fixture.window,
        });
        const errorCountBefore = onError.mock.calls.length;
        fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        fixture.document.dispatchEvent(makeDragEvent('drop', {
            isTrusted: true,
            files: [{name: 'late2.srt', text: () => new Promise<string>((_r, rej) => { rejectPending = rej; })}],
        }));
        overlay3.dispose();
        rejectPending(new Error('late io'));
        await Promise.resolve();
        expect(onError.mock.calls.length).toBe(errorCountBefore);

        overlay.dispose();

        // Cover remaining defensive branches: missing transfer.types, null video, hidden resize, no-dataTransfer dragover, global doc/win & missing body fallback
        const noBodyFixture = createDomFixture(false);
        const origCreateEl = noBodyFixture.document.createElement.bind(noBodyFixture.document);
        noBodyFixture.document.createElement = ((tag: string) => {
            const el = origCreateEl(tag);
            Object.defineProperty(el, 'attachShadow', {value: undefined, configurable: true});
            return el;
        }) as typeof noBodyFixture.document.createElement;
        Object.defineProperty(noBodyFixture.document, 'body', {value: null, configurable: true});
        let activeVideo: HTMLVideoElement | null = null;
        vi.stubGlobal('document', noBodyFixture.document);
        vi.stubGlobal('window', noBodyFixture.window);
        const globalOverlay = new SubtitleDropOverlay({
            getVideo: () => activeVideo,
            onLoadSubtitles,
            onError,
        });
        noBodyFixture.window.dispatchEvent(new currentEventCtor('resize'));
        const noTypesEvt = makeDragEvent('dragenter', {types: []});
        Object.defineProperty(noTypesEvt.dataTransfer, 'types', {value: undefined});
        noBodyFixture.document.dispatchEvent(noTypesEvt);
        noBodyFixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        activeVideo = noBodyFixture.video;
        noBodyFixture.document.documentElement.appendChild(noBodyFixture.video);
        noBodyFixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        noBodyFixture.document.dispatchEvent(makeDragEvent('dragover', {noDataTransfer: true}));
        expect(globalOverlay.isVisible()).toBe(true);
        globalOverlay.dispose();
        vi.unstubAllGlobals();
    });

    it('shares constructable CSSStyleSheets across overlays per document and falls back to <style> on unsupported or throwing environments', () => {
        const makeShadowFixture = (mode: 'ok' | 'non-array' | 'throw') => {
            const fixture = createDomFixture(false);
            const shadows: Array<Record<string, unknown>> = [];
            const origCreate = fixture.document.createElement.bind(fixture.document);
            fixture.document.createElement = ((tag: string) => {
                const el = origCreate(tag);
                if (tag === 'div') {
                    (el as unknown as {attachShadow: () => HTMLElement}).attachShadow = () => {
                        const shadow = origCreate('div') as unknown as HTMLElement & Record<string, unknown>;
                        if (mode === 'ok') {
                            Object.defineProperty(shadow, 'adoptedStyleSheets', {value: [], writable: true, configurable: true});
                        } else if (mode === 'non-array') {
                            Object.defineProperty(shadow, 'adoptedStyleSheets', {value: null, writable: true, configurable: true});
                        } else {
                            Object.defineProperty(shadow, 'adoptedStyleSheets', {
                                get() { throw new Error('readonly adoptedStyleSheets'); },
                                configurable: true,
                            });
                        }
                        el.appendChild(shadow);
                        shadows.push(shadow);
                        return shadow;
                    };
                }
                return el;
            }) as typeof fixture.document.createElement;
            return {fixture, shadows};
        };

        // 1. Shares [tokens, overlay] sheets across repeated mounts in the same document
        let constructed = 0;
        class FakeSheet {
            css = '';
            constructor() { constructed += 1; }
            replaceSync(css: string) { this.css = css; }
        }
        const ok = makeShadowFixture('ok');
        Object.defineProperty(ok.fixture.document.defaultView, 'CSSStyleSheet', {value: FakeSheet, configurable: true});
        const first = new SubtitleDropOverlay({getVideo: () => ok.fixture.video, onLoadSubtitles: vi.fn(), document: ok.fixture.document, window: ok.fixture.window});
        ok.fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        first.dispose();
        const second = new SubtitleDropOverlay({getVideo: () => ok.fixture.video, onLoadSubtitles: vi.fn(), document: ok.fixture.document, window: ok.fixture.window});
        ok.fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(constructed).toBe(2);
        const firstSheets = ok.shadows[0].adoptedStyleSheets as FakeSheet[];
        const secondSheets = ok.shadows[1].adoptedStyleSheets as FakeSheet[];
        expect(firstSheets).toHaveLength(2);
        expect(firstSheets[0].css).toContain('--fr-color-surface');
        expect(firstSheets[1].css).toContain('all: initial !important');
        expect(secondSheets[0]).toBe(firstSheets[0]);
        expect(secondSheets[1]).toBe(firstSheets[1]);
        expect(ok.fixture.document.querySelector('.fr-subtitle-drop-host style')).toBeNull();
        second.dispose();

        // 2. Non-array / throwing adoptedStyleSheets fall back to <style>
        for (const mode of ['non-array', 'throw'] as const) {
            const degraded = makeShadowFixture(mode);
            Object.defineProperty(degraded.fixture.document.defaultView, 'CSSStyleSheet', {value: FakeSheet, configurable: true});
            const instance = new SubtitleDropOverlay({getVideo: () => degraded.fixture.video, onLoadSubtitles: vi.fn(), document: degraded.fixture.document, window: degraded.fixture.window});
            degraded.fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
            expect(degraded.fixture.document.querySelector('.fr-subtitle-drop-host style')?.textContent).toContain('--fr-color-surface');
            instance.dispose();
        }

        // 3. Missing replaceSync, throwing replaceSync, and null defaultView fall back to <style>
        for (const ctor of [class NoReplace {}, class ThrowReplace { replaceSync() { throw new Error('csp'); } }]) {
            const degraded = makeShadowFixture('ok');
            Object.defineProperty(degraded.fixture.document.defaultView, 'CSSStyleSheet', {value: ctor, configurable: true});
            const instance = new SubtitleDropOverlay({getVideo: () => degraded.fixture.video, onLoadSubtitles: vi.fn(), document: degraded.fixture.document, window: degraded.fixture.window});
            degraded.fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
            expect(degraded.fixture.document.querySelector('.fr-subtitle-drop-host style')?.textContent).toContain('all: initial !important');
            instance.dispose();
        }

        const nullView = makeShadowFixture('ok');
        Object.defineProperty(nullView.fixture.document, 'defaultView', {value: null, configurable: true});
        const nullViewOverlay = new SubtitleDropOverlay({getVideo: () => nullView.fixture.video, onLoadSubtitles: vi.fn(), document: nullView.fixture.document, window: nullView.fixture.window});
        nullView.fixture.document.dispatchEvent(makeDragEvent('dragenter', {types: ['Files']}));
        expect(nullView.fixture.document.querySelector('.fr-subtitle-drop-host style')?.textContent).toContain('all: initial !important');
        nullViewOverlay.dispose();
    });
});
