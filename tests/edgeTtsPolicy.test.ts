import {describe, expect, it} from 'vitest';
import {
    buildEdgeTtsSsml,
    concatEdgeTtsAudio,
    createOrderedChunkEmitter,
    edgeTtsLimits,
    edgeTtsTokenExpiry,
    edgeTtsVoiceCandidatesForLanguage,
    normalizeEdgeTtsLanguage,
    splitAdaptiveOnlineTtsText,
    splitEdgeTtsText,
    type OnlineTtsStreamChunk,
} from '@/src/features/selection-translation/services/edgeTtsPolicy';

function base64UrlJson(value: unknown): string {
    return btoa(JSON.stringify(value))
        .replace(/\+/gu, '-')
        .replace(/\//gu, '_')
        .replace(/=+$/gu, '');
}

describe('Edge TTS pure policy', () => {
    it('normalizes supported translation language aliases without guessing unknown locales', () => {
        expect(normalizeEdgeTtsLanguage(undefined as unknown as string)).toBe('en-US');
        expect(normalizeEdgeTtsLanguage('auto')).toBe('en-US');
        expect(normalizeEdgeTtsLanguage('detect')).toBe('en-US');
        expect(normalizeEdgeTtsLanguage('ZH-HANS')).toBe('zh-CN');
        expect(normalizeEdgeTtsLanguage('zh_hant')).toBe('zh-TW');
        expect(normalizeEdgeTtsLanguage('zh-HK')).toBe('zh-TW');
        expect(normalizeEdgeTtsLanguage('zh-Hant-CN')).toBe('zh-TW');
        expect(normalizeEdgeTtsLanguage('EN')).toBe('en-US');
        expect(normalizeEdgeTtsLanguage(' fr_CA ')).toBe('fr-CA');
        expect(normalizeEdgeTtsLanguage('xx-ZZ')).toBe('xx-ZZ');
    });

    it('keeps same-locale user voices first, then stable automatic fallbacks', () => {
        expect(edgeTtsVoiceCandidatesForLanguage('en-US', [
            'en-US-JennyNeural',
            'en-US-JennyNeural',
            'en-GB-SoniaNeural',
        ])).toEqual([
            'en-US-JennyNeural',
            'en-US-AvaMultilingualNeural',
            'en-US-AriaNeural',
            'en-US-GuyNeural',
        ]);
        expect(edgeTtsVoiceCandidatesForLanguage('fr-CA')).toEqual(['fr-FR-RemyMultilingualNeural']);
        expect(edgeTtsVoiceCandidatesForLanguage('xx-ZZ', 'not-an-array')).toEqual([]);
        expect(edgeTtsVoiceCandidatesForLanguage('zh-Hans')[0]).toBe('zh-CN-XiaoxiaoMultilingualNeural');
        expect(edgeTtsVoiceCandidatesForLanguage('zh-Hant')[0]).toBe('zh-TW-YunJheMultilingualNeural');
        expect(edgeTtsVoiceCandidatesForLanguage('xx-ZZ')).toEqual([]);
    });

    it('accepts Mandarin detection aliases without losing configured Chinese voices or traditional locales', () => {
        for (const language of ['cmn', ' ZHO ', 'CHI']) {
            expect(normalizeEdgeTtsLanguage(language)).toBe('zh-CN');
            const candidates = edgeTtsVoiceCandidatesForLanguage(language, ['zh-CN-XiaoyiNeural', 'zh-TW-HsiaoYuNeural']);
            expect(candidates[0]).toBe('zh-CN-XiaoyiNeural');
            expect(candidates).toContain('zh-CN-XiaoxiaoMultilingualNeural');
            expect(candidates).not.toContain('zh-TW-HsiaoYuNeural');
        }
        expect(normalizeEdgeTtsLanguage('zh-Hant')).toBe('zh-TW');
        expect(edgeTtsVoiceCandidatesForLanguage('zh-Hant')[0]).toBe('zh-TW-YunJheMultilingualNeural');
    });

    it('escapes all SSML-controlled values and applies defaults', () => {
        const ssml = buildEdgeTtsSsml(
            `  A < B & C > D "quoted" 'single'  `,
            'en-US-Ava&Neural',
            '"fast"',
            '<high>',
            "'loud'",
        );
        expect(ssml).toContain('xml:lang="en-US"');
        expect(ssml).toContain('name="en-US-Ava&amp;Neural"');
        expect(ssml).toContain('rate="&quot;fast&quot;"');
        expect(ssml).toContain('pitch="&lt;high&gt;"');
        expect(ssml).toContain('volume="&apos;loud&apos;"');
        expect(ssml).toContain('A &lt; B &amp; C &gt; D &quot;quoted&quot; &apos;single&apos;');

        expect(buildEdgeTtsSsml(' text ', '')).toContain('xml:lang="en-US"');
        expect(buildEdgeTtsSsml('text', 'en-US-Test')).toContain('rate="+0%" pitch="+0Hz" volume="+0%"');
    });

    it('splits by UTF-8 budget, prefers readable boundaries, and rejects excessive text', () => {
        expect(splitEdgeTtsText('   ')).toEqual([]);
        expect(splitEdgeTtsText(' short text ')).toEqual(['short text']);

        const sentenceBoundary = `${'a'.repeat(1_200)}. ${'b'.repeat(900)}`;
        const sentenceChunks = splitEdgeTtsText(sentenceBoundary);
        expect(sentenceChunks).toHaveLength(2);
        expect(sentenceChunks[0]?.endsWith('.')).toBe(true);
        expect(sentenceChunks.join(' ')).toBe(sentenceBoundary);

        const multibyte = `${'é'.repeat(300)}${'中'.repeat(600)}${'😀'.repeat(200)}`;
        const multibyteChunks = splitEdgeTtsText(multibyte);
        expect(multibyteChunks.length).toBeGreaterThan(1);
        expect(multibyteChunks.join('')).toBe(multibyte);
        expect(multibyteChunks.every((chunk) => new TextEncoder().encode(chunk).byteLength <= edgeTtsLimits.chunkBytes)).toBe(true);

        expect(() => splitEdgeTtsText('x'.repeat(edgeTtsLimits.chunkBytes * (edgeTtsLimits.chunks + 2))))
            .toThrow('Edge TTS text is too long');
    });

    it('concatenates audio chunks without changing byte order', () => {
        expect(new Uint8Array(concatEdgeTtsAudio([]))).toEqual(new Uint8Array());
        expect(new Uint8Array(concatEdgeTtsAudio([
            new Uint8Array([1, 2]).buffer,
            new Uint8Array([3]).buffer,
        ]))).toEqual(new Uint8Array([1, 2, 3]));
    });

    it('uses JWT expiry when safe and a short fallback for malformed tokens', () => {
        const now = 1_000;
        expect(edgeTtsTokenExpiry(`header.${base64UrlJson({exp: 123})}.signature`, now)).toBe(123_000);
        expect(edgeTtsTokenExpiry(`header.${base64UrlJson({exp: '123'})}.signature`, now))
            .toBe(now + edgeTtsLimits.fallbackTokenLifetimeMs);
        expect(edgeTtsTokenExpiry('opaque-token', now)).toBe(now + edgeTtsLimits.fallbackTokenLifetimeMs);
        expect(edgeTtsTokenExpiry('header.%%%invalid.signature', now)).toBe(now + edgeTtsLimits.fallbackTokenLifetimeMs);
        expect(edgeTtsTokenExpiry('opaque-token')).toBeGreaterThan(Date.now());
    });

    it('adaptively splits a single long chunk on natural sentence or clause boundaries without exceeding maxChunks', () => {
        // Already multi-chunk, maxChunks < 2, or short text stays untouched.
        expect(splitAdaptiveOnlineTtsText(['a', 'b'], 8)).toEqual(['a', 'b']);
        expect(splitAdaptiveOnlineTtsText(['a'.repeat(200)], 1)).toEqual(['a'.repeat(200)]);
        expect(splitAdaptiveOnlineTtsText(['Short text.'], 8)).toEqual(['Short text.']);

        // English sentence boundary inside default 32-140 char window.
        const enText = `${'Hello world '.repeat(5)}done. ${'Continuation sentence '.repeat(6).trim()}`;
        const enChunks = splitAdaptiveOnlineTtsText([enText], 8);
        expect(enChunks).toHaveLength(2);
        expect(enChunks[0]?.endsWith('.')).toBe(true);
        expect(enChunks[0]!.length).toBeGreaterThanOrEqual(32);
        expect(enChunks[0]!.length).toBeLessThanOrEqual(140);
        expect(enChunks.join(' ')).toBe(enText);

        // CJK clause boundary fallback when no sentence terminator exists in window.
        const zhText = `${'甲'.repeat(60)}，${'乙'.repeat(130)}`;
        const zhChunks = splitAdaptiveOnlineTtsText([zhText], 3, {triggerChars: 150, minFirstChunkChars: 30, maxFirstChunkChars: 100});
        expect(zhChunks).toHaveLength(2);
        expect(zhChunks[0]).toBe(`${'甲'.repeat(60)}，`);
        expect(zhChunks.join('')).toBe(zhText);

        // No natural boundary inside window keeps original chunk untouched.
        const unbroken = 'x'.repeat(200);
        expect(splitAdaptiveOnlineTtsText([unbroken], 8)).toEqual([unbroken]);

        // Trailing whitespace after punctuation at maxChars - 1 must not emit an empty second chunk.
        const trailingWs = `${'a'.repeat(139)}.   `;
        expect(splitAdaptiveOnlineTtsText([trailingWs], 8)).toEqual([trailingWs]);

        // Leading whitespace-only prefix before a newline boundary must not emit an empty first chunk.
        const leadingWs = `${' '.repeat(40)}\n${'b'.repeat(120)}`;
        expect(splitAdaptiveOnlineTtsText([leadingWs], 8)).toEqual([leadingWs]);
    });

    it('flushes ordered stream chunks strictly in index order only for multi-chunk synthesis', () => {
        expect(createOrderedChunkEmitter(2, 'audio/mpeg', 'v')).toBeNull();
        expect(createOrderedChunkEmitter(1, 'audio/mpeg', 'v', () => undefined)).toBeNull();

        const received: OnlineTtsStreamChunk[] = [];
        const emitter = createOrderedChunkEmitter(3, 'audio/mpeg', 'en-US-AriaNeural', (chunk) => {
            received.push(chunk);
        })!;
        emitter.push(2, new Uint8Array([3]).buffer);
        expect(received).toHaveLength(0);
        emitter.push(0, new Uint8Array([1]).buffer);
        expect(received.map((c) => c.index)).toEqual([0]);
        emitter.push(1, new Uint8Array([2]).buffer);
        expect(received.map((c) => [c.index, c.total, c.contentType, c.voice, Array.from(new Uint8Array(c.audio))])).toEqual([
            [0, 3, 'audio/mpeg', 'en-US-AriaNeural', [1]],
            [1, 3, 'audio/mpeg', 'en-US-AriaNeural', [2]],
            [2, 3, 'audio/mpeg', 'en-US-AriaNeural', [3]],
        ]);
    });
});
