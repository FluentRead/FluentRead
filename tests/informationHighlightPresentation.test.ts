/**
 * @file tests/informationHighlightPresentation.test.ts
 * 文件职责：验证智能高亮共享色板、深浅模式对比度、跨段 TF-IDF 语料与词项热力呈现规则，保护原始评分和 Unicode 坐标。
 * 主要内容：覆盖八档透明度与深色强浓度 5/6/7 档分离、跨段 TF-IDF 语料去重/LRU 驱逐/里程碑代次、跨段停用与独特概念加权、驼峰/引号/拉丁重音/段首句/日韩虚词特征、参考上限热力校准、单调密度与无 Intl.Segmenter 后备。
 * 模块边界：只执行纯算法与呈现函数，不操作用户网页或网络；视觉效果由独立生产浏览器验证。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {alignInformationWordSpans, informationWordSpans, scoreInformationDocument, scoreInformationKeywords, selectInformationSpans} from '@/src/features/information-highlight/domain/keywords';
import {createInformationDocumentCorpus} from '@/src/features/information-highlight/domain/corpus';
import {informationGraphemeBoundaries} from '@/src/features/information-highlight/domain/textBoundaries';
import {INFORMATION_HIGHLIGHT_COLORS, INFORMATION_HIGHLIGHT_LEVELS, INFORMATION_HIGHLIGHT_PALETTES, informationHighlightOpacity, presentInformationHeatmap} from '@/src/features/information-highlight/domain/public';

afterEach(() => vi.unstubAllGlobals());
const sample = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa';
function sampleScores(text = sample) {return informationWordSpans(text).map((word, index) => ({start: word.start, end: word.end, score: index + 1}));}

describe('共享阅读色板与深浅透明度', () => {
    it('六套色板的十六进制预览和真实 CSS RGB 完全一致，所有常量不可改写', () => {
        expect(INFORMATION_HIGHLIGHT_COLORS).toEqual(['rose', 'amber', 'mint', 'blue', 'violet', 'slate']);
        expect(Object.isFrozen(INFORMATION_HIGHLIGHT_COLORS)).toBe(true);
        expect(Object.isFrozen(INFORMATION_HIGHLIGHT_PALETTES)).toBe(true);
        for (const color of INFORMATION_HIGHLIGHT_COLORS) {
            const palette = INFORMATION_HIGHLIGHT_PALETTES[color];
            expect(palette.rgb.split(' ').map(Number)).toEqual([1, 3, 5].map(index => parseInt(palette.swatch.slice(index, index + 2), 16)));
            expect(Object.isFrozen(palette)).toBe(true);
        }
    });
    it('八档热力逐步加深且深色强浓度在 5/6/7 档保持清晰分层与 0.62 上限', () => {
        expect(INFORMATION_HIGHLIGHT_LEVELS).toBe(8);
        const ramp = Array.from({length: INFORMATION_HIGHLIGHT_LEVELS}, (_, level) => informationHighlightOpacity('heatmap', level));
        expect(ramp).toEqual([0.04, 0.07, 0.11, 0.16, 0.22, 0.30, 0.39, 0.50]);
        expect(informationHighlightOpacity('heatmap')).toBe(ramp[7]);
        expect(informationHighlightOpacity('heatmap', -9)).toBe(ramp[0]);
        expect(informationHighlightOpacity('heatmap', 99)).toBe(ramp[7]);
        expect(informationHighlightOpacity('heatmap', 2.6)).toBe(ramp[3]);
        for (const value of [NaN, Infinity, -Infinity]) expect(informationHighlightOpacity('heatmap', value)).toBe(ramp[3]);
        expect(informationHighlightOpacity('background')).toBe(0.28);
        for (let level = 0; level < INFORMATION_HIGHLIGHT_LEVELS; level++) {
            const [soft, standard, strong] = (['soft', 'standard', 'strong'] as const).map(intensity => informationHighlightOpacity('heatmap', level, intensity));
            expect(soft).toBeLessThan(standard); expect(strong).toBeGreaterThan(standard); expect(strong).toBeLessThanOrEqual(0.74);
        }
        expect(informationHighlightOpacity('heatmap', 7, 'strong')).toBe(0.74); expect(informationHighlightOpacity('heatmap', 7, 'soft')).toBe(0.3);
        expect(informationHighlightOpacity('background', 0, 'strong')).toBe(0.448); expect(informationHighlightOpacity('background', 0, 'soft')).toBe(0.168);
        expect(informationHighlightOpacity('underline', 0, 'strong')).toBe(1); expect(informationHighlightOpacity('underline', 0, 'soft')).toBe(0.48);
        expect(informationHighlightOpacity('underline')).toBe(0.8);
        // 深色强浓度：0..7 全程严格递增且不超过 0.62，彻底消除原 5/6/7 档全裁到 0.8 的问题。
        const darkStrong = Array.from({length: INFORMATION_HIGHLIGHT_LEVELS}, (_, level) => informationHighlightOpacity('heatmap', level, 'strong', true));
        for (let level = 1; level < INFORMATION_HIGHLIGHT_LEVELS; level++) {
            expect(darkStrong[level]).toBeGreaterThan(darkStrong[level - 1]);
            expect(darkStrong[level]).toBeLessThanOrEqual(0.62);
        }
        expect(darkStrong[5]).toBeLessThan(darkStrong[6]);
        expect(darkStrong[6]).toBeLessThan(darkStrong[7]);
        expect(informationHighlightOpacity('heatmap', 0, 'standard', true)).toBe(0.053);
        expect(informationHighlightOpacity('background', undefined, 'strong', true)).toBeLessThanOrEqual(0.62);
        expect(informationHighlightOpacity('underline', undefined, 'strong', true)).toBe(1);
    });
});

describe('跨段 TF-IDF 语料与词项热力呈现', () => {
    it('默认热力广泛柔和覆盖，三档只增加完整词项，并保留每个词的原分数和层次', () => {
        const raw = sampleScores(), snapshot = structuredClone(raw);
        const results = ['low', 'medium', 'high'].map(density => presentInformationHeatmap(sample, raw, density as 'low' | 'medium' | 'high'));
        expect(results.map(result => result.length)).toEqual([4, 8, 16]);
        const medium = new Map(results[1].map(span => [span.start, span])), high = new Map(results[2].map(span => [span.start, span]));
        for (const span of results[0]) expect(medium.get(span.start)).toEqual(span);
        for (const span of results[1]) expect(high.get(span.start)).toEqual(span);
        expect(results.map(result => Math.min(...result.map(span => span.level)))).toEqual([5, 3, 3]);
        expect(results[2].map(span => span.score)).toEqual(raw.map(span => span.score));
        expect(new Set(results[2].map(span => span.level)).size).toBe(5);
        expect(results[2].map(span => sample.slice(span.start, span.end))).toEqual(sample.split(' '));
        expect(raw).toEqual(snapshot);
        expect(selectInformationSpans(sample, raw, 'high').reduce((size, span) => size + span.end - span.start, 0)).toBeLessThan(results[1].reduce((size, span) => size + span.end - span.start, 0));
    });
    it('跨段参考上限收敛低信息过渡段的最高层次，同时保持离群免疫与预对齐快路径一致', () => {
        const raw = sampleScores();
        const lowInfo = raw.map((span, index) => ({...span, score: 1 + index * 0.1}));
        const uncalibrated = presentInformationHeatmap(sample, lowInfo, 'high');
        const calibrated = presentInformationHeatmap(sample, lowInfo, 'high', {referenceCeiling: 10}, true);
        expect(Math.max(...uncalibrated.map(span => span.level))).toBe(7);
        expect(Math.max(...calibrated.map(span => span.level))).toBe(5);
        // 极端离群值在有 referenceCeiling 时仍保持与普通样本相同层次。
        const extreme = raw.map((span, index) => ({...span, score: index === raw.length - 1 ? 1e200 : span.score}));
        expect(presentInformationHeatmap(sample, extreme, 'high', {referenceCeiling: 10}).map(span => span.level))
            .toEqual(presentInformationHeatmap(sample, raw, 'high', {referenceCeiling: 10}).map(span => span.level));
        // 无效 referenceCeiling 或零峰值退回无缩放。
        expect(presentInformationHeatmap(sample, raw, 'high', {referenceCeiling: 0}).map(span => span.level))
            .toEqual(presentInformationHeatmap(sample, raw, 'high').map(span => span.level));
        expect(selectInformationSpans(sample, raw, 'medium', true)).toEqual(selectInformationSpans(sample, raw, 'medium'));
    });
    it('文档语料维护去重 DF、里程碑 epoch、LRU 驱逐与 p85 参考上限', () => {
        const corpus = createInformationDocumentCorpus(3);
        expect(corpus.ingest('', new Set(['a']))).toBe(false);
        expect(corpus.ingest('p1', new Set())).toBe(false);
        expect(corpus.ingest('p1', new Set(['shared', 'only1']))).toBe(true);
        expect(corpus.ingest('p1', new Set(['shared', 'only1']))).toBe(false);
        expect(corpus.snapshot()).toMatchObject({documentCount: 1, epoch: 0});
        expect(corpus.snapshot().referenceCeiling).toBeUndefined();
        corpus.recordParagraphPeak('missing', 5);
        corpus.recordParagraphPeak('p1', -1);
        corpus.recordParagraphPeak('p1', NaN);
        corpus.recordParagraphPeak('p1', 4);
        corpus.ingest('p2', new Set(['shared', 'only2']));
        corpus.recordParagraphPeak('p2', 6);
        corpus.ingest('p3', new Set(['shared', 'only3']));
        corpus.recordParagraphPeak('p3', 9);
        const snap3 = corpus.snapshot();
        expect(snap3.documentCount).toBe(3);
        expect(snap3.epoch).toBe(1);
        expect(snap3.documentFrequency.get('shared')).toBe(3);
        expect(snap3.referenceCeiling).toBe(6);
        // 第 4 段触发 LRU 驱逐最老的 p1（only1 归零删除，shared 减 1 保留）。
        corpus.ingest('p4', new Set(['shared', 'only4']));
        const snap4 = corpus.snapshot();
        expect(snap4.documentCount).toBe(3);
        expect(snap4.documentFrequency.has('only1')).toBe(false);
        expect(snap4.documentFrequency.get('shared')).toBe(3);
        corpus.clear();
        expect(corpus.snapshot()).toMatchObject({documentCount: 0, epoch: 0});
    });
    it('跨段 TF-IDF 在 N=1/2/20 场景下平滑收缩：压制每段重复的泛化词并突出段落独特概念', () => {
        const filler = (index: number, unique: string) =>
            `Section overview discusses platform workflow details and introduces ${unique} during milestone ${index}.`;
        // N = 1: 单段无 IDF 偏移
        const single = scoreInformationDocument([filler(1, 'backpropagation')]);
        expect(single.results).toHaveLength(1);
        expect(single.referenceCeiling).toBeUndefined();
        // N = 2: 温和收缩区分跨段泛词与独有词
        const pair = scoreInformationDocument([filler(1, 'backpropagation'), filler(2, 'quantization')]);
        const pairMap = new Map(pair.results[0].spans.map(s => [filler(1, 'backpropagation').slice(s.start, s.end), s.score]));
        expect(pairMap.get('backpropagation')!).toBeGreaterThan(pairMap.get('platform')!);
        // N = 20: 满强度 IDF 显著拉开独特术语与每段都出现的泛词
        const docs = Array.from({length: 20}, (_, i) => filler(i + 1, `concept${i}x`));
        const docScored = scoreInformationDocument(docs);
        expect(docScored.referenceCeiling).toBeGreaterThan(0);
        const firstText = docs[0];
        const scores20 = new Map(docScored.results[0].spans.map(s => [firstText.slice(s.start, s.end), s.score]));
        const scores1 = new Map(scoreInformationKeywords(firstText).spans.map(s => [firstText.slice(s.start, s.end), s.score]));
        expect(scores20.get('concept0x')!).toBeGreaterThan(scores1.get('concept0x')!);
        expect(scores20.get('platform')!).toBeLessThan(scores1.get('platform')!);
        // 语料中未出现过的词默认按 df=1 评分
        const unseenCorpus = createInformationDocumentCorpus();
        unseenCorpus.ingest('a', new Set(['alpha']));
        unseenCorpus.ingest('b', new Set(['beta']));
        expect(scoreInformationKeywords('gamma delta', unseenCorpus.snapshot()).spans.length).toBe(2);
    });
    it('识别驼峰技术词、引号/括号强调、拉丁重音词、段首句倾向与日韩虚词过滤', () => {
        const text = 'WebGPU accelerates "shader" pipelines while regular words continue with café details and plain text later on in this very long paragraph without stopping.';
        const scores = new Map(scoreInformationKeywords(text).spans.map(s => [text.slice(s.start, s.end), s.score]));
        expect(scores.get('WebGPU')!).toBeGreaterThan(scores.get('regular')!);
        expect(scores.get('shader')!).toBeGreaterThan(scores.get('regular')!);
        expect(scores.has('café')).toBe(true);
        // 段首句倾向：同长度少见词位于长段首句得分略高于尾句
        const longPara = 'Quokka appears early in the opening thesis sentence. Meanwhile filler context extends across the middle section before brumal appears near the very end.';
        const longScores = new Map(scoreInformationKeywords(longPara).spans.map(s => [longPara.slice(s.start, s.end), s.score]));
        expect(longScores.get('Quokka')!).toBeGreaterThan(longScores.get('brumal')!);
        // 超过 80 字符且无标点的段落同样命中段首 30%
        const noPunct = 'quokka ' + 'middle '.repeat(16) + 'brumal';
        const noPunctScores = new Map(scoreInformationKeywords(noPunct).spans.map(s => [noPunct.slice(s.start, s.end), s.score]));
        expect(noPunctScores.get('quokka')!).toBeGreaterThan(noPunctScores.get('brumal')!);
        // 日韩常见虚词过滤，保留实词
        expect(scoreInformationKeywords('こと もの ため ている です').spans).toEqual([]);
        expect(scoreInformationKeywords('그리고 하지만 때문에 대한 위한').spans).toEqual([]);
    });
    it('同分使用同一平均秩次，单词或整段等分使用中间柔和色阶，密度仍保持选择性', () => {
        const text = 'alpha bravo charlie delta';
        const spans = sampleScores(text).map((span, index) => ({...span, score: index < 2 ? 1 : 10}));
        expect(presentInformationHeatmap(text, spans, 'high').map(span => span.level)).toEqual([3, 3, 5, 5]);
        const equal = spans.map(span => ({...span, score: 7}));
        expect(presentInformationHeatmap(text, equal, 'high').map(span => span.level)).toEqual([3, 3, 3, 3]);
        expect(presentInformationHeatmap(text, equal, 'low')).toHaveLength(1);
        expect(presentInformationHeatmap('alpha', [{start: 0, end: 5, score: 1000}], 'high')).toEqual([{start: 0, end: 5, score: 1000, level: 3}]);
    });
    it('极端离群值保留原分数，不挤压其它词的可辨层次或制造固定重要性阈值', () => {
        const raw = sampleScores();
        const extreme = raw.map((span, index) => ({...span, score: index === raw.length - 1 ? 1e200 : span.score}));
        const normal = presentInformationHeatmap(sample, raw, 'high'), outlier = presentInformationHeatmap(sample, extreme, 'high');
        expect(outlier.map(span => span.level)).toEqual(normal.map(span => span.level));
        expect(outlier.at(-1)!.score).toBe(1e200);
    });
    it('只绘制评分器返回的词项，深色集中在少数高分词上，空评分不产生绘制', () => {
        const text = 'The algorithm and the original reading.';
        const raw = scoreInformationKeywords(text).spans;
        expect(presentInformationHeatmap(text, raw, 'high').map(span => text.slice(span.start, span.end))).toEqual(['algorithm', 'original', 'reading']);
        expect(presentInformationHeatmap(text, [], 'high')).toEqual([]);
        expect(presentInformationHeatmap('the and', scoreInformationKeywords('the and').spans, 'high')).toEqual([]);
        const levels = presentInformationHeatmap(sample, sampleScores(), 'high').map(span => span.level);
        expect(levels.filter(level => level <= 3).length).toBeGreaterThan(levels.filter(level => level >= 5).length * 2);
        expect(levels).toEqual([...levels].sort((a, b) => a - b));
    });
    it('grades Chinese and Japanese words by how common their characters are instead of leaving equal-length words tied', () => {
        const score = (text: string) => new Map(scoreInformationKeywords(text).spans.map(span => [text.slice(span.start, span.end), span.score]));
        const chinese = score('这里记录每周值得分享的科技内容，发布程序员招聘信息，家里养了一只猫。');
        expect(chinese.get('招聘')!).toBeGreaterThan(chinese.get('科技')!); expect(chinese.get('科技')!).toBeGreaterThan(chinese.get('这里')!);
        expect(chinese.has('猫')).toBe(true); expect(chinese.has('了')).toBe(false); expect(chinese.has('只')).toBe(false);
        const traditional = score('這個問題常見於兒童時期，我們透過藥物治療障礙。');
        expect(traditional.has('這個')).toBe(false); expect(traditional.has('我們')).toBe(false); expect(traditional.get('障礙')!).toBeGreaterThan(traditional.get('問題')!);
        const japanese = score('吾輩は猫である。コンピューターを使う。まだ龘だ。');
        expect(japanese.get('コンピューター')!).toBeGreaterThan(japanese.get('まだ')!); expect(japanese.has('龘')).toBe(true);
        const korean = score('스마트 강조는 people 글을 읽습니다'); expect(korean.get('강조는')!).toBeGreaterThan(korean.get('people')!);
        expect(scoreInformationKeywords('招聘').engine).toBe('local-tfidf-v6');
    });
    it('grades English words by how common they are, looking through common endings', () => {
        const text = 'Researchers studied arbitrary mechanisms while people created things, making plans and asking questions about stories.';
        const scores = new Map(scoreInformationKeywords(text).spans.map(span => [text.slice(span.start, span.end), span.score]));
        expect(scores.get('arbitrary')!).toBeGreaterThan(scores.get('questions')!); expect(scores.get('mechanisms')!).toBeGreaterThan(scores.get('stories')!);
        for (const [common, rare] of [['people', 'brumal'], ['stories', 'zephyrs'], ['asking', 'quokka'], ['created', 'zymurgy'], ['making', 'fjords']]) {
            const pair = `Some ${rare} and ${common}.`, values = new Map(scoreInformationKeywords(pair).spans.map(span => [pair.slice(span.start, span.end), span.score]));
            expect(values.get(rare)!).toBeGreaterThan(values.get(common)!);
        }
    });
    it('评分片段聚合到完整字素和词项，拒绝非法边界、标点、emoji及累加溢出', () => {
        const text = 'extraordinary cafe\u0301 👩‍💻，中文阅读。';
        const raw = [{start: 0, end: 5, score: 2}, {start: 5, end: 13, score: 3}, {start: 14, end: 19, score: 4},
            {start: 19, end: 26, score: 5}, {start: -1, end: 4, score: 5}, {start: .5, end: 4, score: 5},
            {start: 0, end: 0, score: 5}, {start: 0, end: 999, score: 5}, {start: 0, end: 1, score: NaN},
            {start: 14, end: 18, score: 999}, {start: 21, end: 22, score: 999}];
        const result = presentInformationHeatmap(text, raw, 'high');
        expect(result.map(span => text.slice(span.start, span.end))).toEqual(['extraordinary', 'cafe\u0301']);
        expect(result.map(span => span.score)).toEqual([5, 4]);
        const boundaries = informationGraphemeBoundaries(text);
        expect(result.every(span => boundaries.has(span.start) && boundaries.has(span.end))).toBe(true);
        expect(presentInformationHeatmap('! 👩‍💻', [{start: 0, end: 7, score: 4}], 'high')).toEqual([]);
        expect(alignInformationWordSpans('alpha', [{start: 0, end: 5, score: Number.MAX_VALUE}, {start: 0, end: 5, score: Number.MAX_VALUE}])).toEqual([]);
    });
    it('标准分词缺失时保留组合重音、代理对和汉字词项，不切开连字字素', () => {
        vi.stubGlobal('Intl', {...Intl, Segmenter: undefined});
        const text = 'cafe\u0301 中文阅读 𠀀𠀁 ab-cd 👩‍💻';
        const raw = sampleScores(text), result = presentInformationHeatmap(text, raw, 'high');
        expect(result.map(span => text.slice(span.start, span.end))).toEqual(['cafe\u0301', '中文', '阅读', '𠀀𠀁', 'ab-cd']);
        const boundaries = informationGraphemeBoundaries(text);
        expect(result.every(span => boundaries.has(span.start) && boundaries.has(span.end))).toBe(true);
        expect(presentInformationHeatmap('ab‍cd', [{start: 0, end: 5, score: 1}], 'high')).toEqual([]);
    });
    it('语料库增量维护有序峰值，支持重复幂等写入、峰值更新与带/无峰值段落 LRU 驱逐', () => {
        const corpus = createInformationDocumentCorpus(3);
        corpus.ingest('p1', new Set(['alpha']));
        corpus.ingest('p2', new Set(['beta']));
        corpus.ingest('p3', new Set(['gamma']));
        corpus.recordParagraphPeak('p1', 10);
        corpus.recordParagraphPeak('p2', 20);
        corpus.recordParagraphPeak('p3', 30);
        expect(corpus.snapshot().referenceCeiling).toBe(20);
        // 相同峰值幂等跳过，不破坏排序表。
        corpus.recordParagraphPeak('p2', 20);
        expect(corpus.snapshot().referenceCeiling).toBe(20);
        // 更新既有峰值应移除旧值并按新值重插。
        corpus.recordParagraphPeak('p1', 40);
        expect(corpus.snapshot().referenceCeiling).toBe(30);
        // 驱逐带峰值的最旧段落 p1，同时加入无峰值新段 p4。
        corpus.ingest('p4', new Set(['delta']));
        expect(corpus.snapshot().referenceCeiling).toBeUndefined();
        corpus.recordParagraphPeak('p4', 50);
        expect(corpus.snapshot().referenceCeiling).toBe(30);
        // 驱逐 p2、p3 后再驱逐无峰值的 p5，验证无峰值驱逐分支。
        corpus.ingest('p5', new Set(['epsilon']));
        corpus.ingest('p6', new Set(['zeta']));
        corpus.ingest('p7', new Set(['eta']));
        corpus.ingest('p8', new Set(['theta']));
        expect(corpus.snapshot().documentCount).toBe(3);
        expect(corpus.snapshot().referenceCeiling).toBeUndefined();
    });
});
