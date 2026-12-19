import {describe, expect, it, vi} from 'vitest';
import {createGlossaryEntry, createGlossaryLibrary, findGlossaryMatches, resolveGlossary} from '@/src/core/glossary';

type Term = {source: string; target: string; caseSensitive: boolean};

const term = (source: string, caseSensitive = false): Term => ({source, target: `${source}→`, caseSensitive});

/** 追加不会命中任何文本的占位词条，使词库越过多词条阈值（走 Aho-Corasick / 折叠自动机），而不改变既有词条的编号与优先级。 */
function padToMultiMatcher(entries: readonly Term[]): Term[] {
    const filler = Array.from({length: 10}, (_, index) => term(`qzxfiller${index}`, index % 2 === 0));
    return [...entries, ...filler];
}

const summarize = (matches: ReturnType<typeof findGlossaryMatches<Term>>) =>
    matches.map(match => [match.start, match.end, match.entry.source] as const);

/** 少于 8 个词条走逐词条 /iu 正则路径；补齐后走多模式路径，两者必须逐项一致。 */
function expectEquivalent(entries: readonly Term[], text: string) {
    expect(entries.length).toBeLessThan(8);
    const reference = findGlossaryMatches(text, entries);
    const fast = findGlossaryMatches(text, padToMultiMatcher(entries));
    expect(summarize(fast)).toEqual(summarize(reference));
    return summarize(fast);
}

describe('compiled multi-pattern glossary matcher equivalence', () => {
    it('overlapping terms resolve longest-first with identical ranges', () => {
        const entries = [term('New York'), term('York'), term('New York City'), term('city')];
        expect(expectEquivalent(entries, 'Welcome to New York City, New Yorker, york and CITY.')).toEqual([
            [11, 24, 'New York City'], [38, 42, 'York'], [47, 51, 'city'],
        ]);
    });

    it('keeps case-sensitive and case-insensitive entries independent', () => {
        const entries = [term('API', true), term('api', false), term('Cat', true)];
        expect(expectEquivalent(entries, 'API api Api cat Cat CAT')).toEqual([
            [0, 3, 'API'], [4, 7, 'api'], [8, 11, 'api'], [16, 19, 'Cat'],
        ]);
    });

    it('applies whole-word rules for Latin and relaxed boundaries around CJK', () => {
        const entries = [term('AI'), term('人工智能'), term('GPT-4'), term('C++'), term('C#'), term('Go')];
        expect(expectEquivalent(entries, '使用AI和GPT-4，C++与C#，人工智能AIx，ai Gopher Go Go+')).toEqual([
            [2, 4, 'AI'], [5, 10, 'GPT-4'], [11, 14, 'C++'], [15, 17, 'C#'], [18, 22, '人工智能'],
            [26, 28, 'AI'], [36, 38, 'Go'], [39, 41, 'Go'],
        ]);
    });

    it('treats regular-expression metacharacters literally', () => {
        const entries = [term('a.b'), term('(x)'), term('[y]'), term('c|d'), term('^start$'), term('1+1=2'), term('\\path')];
        expect(expectEquivalent(entries, 'a.b axb (x) [y] c|d ^start$ 1+1=2 \\path cd').map(item => item[2])).toEqual(
            ['a.b', '(x)', '[y]', 'c|d', '^start$', '1+1=2', '\\path'],
        );
    });

    it('matches accented, Cyrillic and Greek terms case-insensitively', () => {
        const entries = [term('Éclair'), term('Привет'), term('ΣΟΦΟΣ'), term('straße'), term('ǅ'), term('İstanbul')];
        const text = 'ÉCLAIR éclair ПРИВЕТ привет σοφος ΣΟΦΟΣ STRASSE STRAßE ǆ Ǆ İSTANBUL istanbul';
        expect(expectEquivalent(entries, text)).toEqual([
            [0, 6, 'Éclair'], [7, 13, 'Éclair'], [14, 20, 'Привет'], [21, 27, 'Привет'],
            [28, 33, 'ΣΟΦΟΣ'], [34, 39, 'ΣΟΦΟΣ'], [48, 54, 'straße'], [55, 56, 'ǅ'], [57, 58, 'ǅ'], [59, 67, 'İstanbul'],
        ]);
    });

    it('handles characters whose simple lowercase differs from /iu folding (Kelvin, long s, dotted I)', () => {
        const entries = [term('key'), term('last'), term('istanbul'), term('Ωmega'), term('ß'), term('ﬃ')];
        const text = 'Key \u212Aey ſtraße last ŀast İSTANBUL ISTANBUL istanbul ΩMEGA ωmega ẞ ﬃ';
        expect(expectEquivalent(entries, text)).toEqual([
            [0, 3, 'key'], [4, 7, 'key'], [15, 19, 'last'], [34, 42, 'istanbul'], [43, 51, 'istanbul'],
            [52, 57, 'Ωmega'], [58, 63, 'Ωmega'], [64, 65, 'ß'], [66, 67, 'ﬃ'],
        ]);
    });

    it('handles astral-plane scripts, emoji terms and lone surrogates', () => {
        const entries = [term('\u{10428}\u{10429}'), term('🙂'), term('😀 smile'), term('a')];
        const text = '\u{10400}\u{10401} \u{10428}\u{10429} 🙂🙂 😀 SMILE \ud800 a \udc00a';
        expect(expectEquivalent(entries, text)).toEqual([
            [0, 4, '\u{10428}\u{10429}'], [5, 9, '\u{10428}\u{10429}'], [10, 12, '🙂'], [12, 14, '🙂'],
            [15, 23, '😀 smile'], [26, 27, 'a'], [29, 30, 'a'],
        ]);
    });

    it('does not match decomposed text in the raw matcher but does after the NFC normalisation of resolveGlossary', () => {
        const composed = 'caf\u00e9';
        const decomposed = 'cafe\u0301';
        const entries = [term(composed), term('na\u00efve')];
        expect(expectEquivalent(entries, `${decomposed} ${composed} nai\u0308ve`)).toEqual([[6, 10, composed]]);

        const library = {
            ...createGlossaryLibrary([]),
            entries: padToMultiMatcher(entries).map((item, index) => ({
                ...createGlossaryEntry([]), id: `entry-${index}`, source: item.source, target: item.target, caseSensitive: item.caseSensitive,
            })),
        };
        const resolved = resolveGlossary([library], {text: `${decomposed} nai\u0308ve`, sourceLanguage: 'en', targetLanguage: 'zh-Hans'});
        expect(resolved.terms.map(item => item.source).sort()).toEqual([composed, 'na\u00efve'].sort());
    });

    it('is stable across repeated scans of the same compiled glossary', () => {
        const padded = padToMultiMatcher([term('Alpha Beta'), term('Alpha'), term('Beta')]);
        const text = 'alpha beta ALPHA BETA';
        const first = summarize(findGlossaryMatches(text, padded));
        expect(summarize(findGlossaryMatches(text, padded))).toEqual(first);
        expect(first).toEqual([[0, 10, 'Alpha Beta'], [11, 21, 'Alpha Beta']]);
    });

    it('reuses compiled folded automata without leaking state between texts', () => {
        const entries = padToMultiMatcher([term('Éclair'), term('Ünïcode')]);
        expect(summarize(findGlossaryMatches('ÉCLAIR', entries))).toEqual([[0, 6, 'Éclair']]);
        expect(summarize(findGlossaryMatches('nothing here', entries))).toEqual([]);
        expect(summarize(findGlossaryMatches('ünïcode ÉCLAIR', entries))).toEqual([[0, 7, 'Ünïcode'], [8, 14, 'Éclair']]);
    });

    it('never records a folded candidate that the case-insensitive regex rejects', () => {
        // ı（无点 i）与 i 在折叠键上相遇，但 /iu 不认可，必须被粘性正则复核剔除。
        const entries = [term('Ünï'), term('is')];
        expect(expectEquivalent(entries, 'ı\u017f \u0131s ſ is IS')).toEqual([[8, 10, 'is'], [11, 13, 'is']]);
    });

    it('keeps offsets aligned when an engine fold would change UTF-16 length', () => {
        const toLowerCase = String.prototype.toLowerCase;
        const spy = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (this: string) {
            return this.valueOf() === '\u0182' ? '\u{10428}' : toLowerCase.call(this);
        });
        try {
            // 伪造的折叠改变长度时回退为原字符：只失去跨大小写召回，绝不能让偏移错位。
            const entries = padToMultiMatcher([term('\u0182x')]);
            expect(summarize(findGlossaryMatches('\u0182x \u0183x', entries))).toEqual([[0, 2, '\u0182x']]);
        } finally {
            spy.mockRestore();
        }
    });

    it('evicts the bounded fold-key cache cleanly after more than 4096 distinct code points', () => {
        const entries = padToMultiMatcher([term('Éclair')]);
        const wideText = Array.from({length: 4120}, (_, index) => String.fromCharCode(0x4e00 + index)).join('') + ' ÉCLAIR';
        const result = summarize(findGlossaryMatches(wideText, entries));
        expect(result).toEqual([[4121, 4127, 'Éclair']]);
    });
});

describe('large glossary performance', () => {
    const LETTERS = 'abcdefghijklmnopqrstuvwxyzéèêàüöäñçøåíóú';
    function buildTerms(count: number): Term[] {
        let seed = 7;
        const next = (limit: number) => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
            return seed % limit;
        };
        const word = () => Array.from({length: 4 + next(7)}, () => LETTERS[next(LETTERS.length)]).join('');
        const seen = new Set<string>();
        const terms: Term[] = [];
        while (terms.length < count) {
            const source = next(3) ? `${word()} ${word()}` : word();
            if (seen.has(source)) continue;
            seen.add(source);
            terms.push(term(source, next(5) === 0));
        }
        return terms;
    }

    it.each([5000, 20000])('compiles %i mixed ASCII/accented terms once and then scans in milliseconds', count => {
        const terms = buildTerms(count);
        const present = terms.filter(item => !item.caseSensitive).slice(0, 40);
        const body = Array.from({length: 400}, (_, index) => `filler${index % 13}`).join(' ');
        const text = `${body} ${present.map(item => item.source.toUpperCase()).join(' | ')}`;
        const startedCompile = performance.now();
        const first = findGlossaryMatches(text, terms);
        const compileAndScanMs = performance.now() - startedCompile;
        const startedWarm = performance.now();
        for (let round = 0; round < 20; round += 1) findGlossaryMatches(text, terms);
        const warmMs = (performance.now() - startedWarm) / 20;
        const matched = new Set(first.map(match => match.entry.source.toLowerCase()));
        for (const item of present) expect(matched.has(item.source.toLowerCase())).toBe(true);
        // 宽松上限只用于发现退化为逐词条正则扫描（此前需数百毫秒到数秒），不依赖具体机器速度。
        expect(compileAndScanMs).toBeLessThan(3000);
        expect(warmMs).toBeLessThan(150);
    });
});
