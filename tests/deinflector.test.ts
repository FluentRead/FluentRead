import {describe, expect, it} from 'vitest';
import {
    deinflectWord,
    detectDeinflectLanguages,
} from '@/src/features/selection-translation/services/deinflector';
import {
    expandWordLookupCandidates,
    isSingleEnglishWord,
    normalizeEnglishWord,
} from '@/src/features/selection-translation/services/wordNormalization';
import {mergeWordCardData, SOURCE_INFO} from '@/src/features/selection-translation/services/wordCardMerge';

describe('32-bit bitmask BFS deinflector', () => {
    it('按文字系统推断语言优先级', () => {
        expect(detectDeinflectLanguages('食べました')).toEqual(['ja']);
        expect(detectDeinflectLanguages('walking')).toEqual(['en', 'de', 'fr', 'es']);
        expect(detectDeinflectLanguages('über')).toEqual(['de', 'fr', 'es', 'en']);
    });

    it('拒绝空串和超长输入，并遵守候选数量上限', () => {
        expect(deinflectWord('')).toEqual([]);
        expect(deinflectWord('   ')).toEqual([]);
        expect(deinflectWord('a'.repeat(33))).toEqual([]);
        expect(deinflectWord('studies', {limit: 2})).toHaveLength(2);
    });

    it('还原英语规则与不规则动词、名词、形容词及副词变形', () => {
        expect(deinflectWord('went', {languages: ['en']})[0]).toMatchObject({
            headword: 'go',
            trace: ['past'],
            language: 'en',
        });
        expect(deinflectWord('being', {languages: ['en']})[0]).toMatchObject({
            headword: 'be',
            trace: ['progressive'],
        });
        expect(deinflectWord('has', {languages: ['en']})[0]).toMatchObject({
            headword: 'have',
            trace: ['present'],
        });
        expect(deinflectWord('children', {languages: ['en']})[0]).toMatchObject({
            headword: 'child',
            trace: ['plural'],
        });
        expect(deinflectWord('better', {languages: ['en']})[0]).toMatchObject({
            headword: 'good',
            trace: ['comparative'],
        });
        expect(deinflectWord('best', {languages: ['en']})[0]).toMatchObject({
            headword: 'good',
            trace: ['superlative'],
        });
        expect(deinflectWord('lying', {languages: ['en']})[0]).toMatchObject({
            headword: 'lie',
            trace: ['progressive'],
        });
        // 不规则表里与表面词相同的词形（read -> read）不应回传表面词本身
        expect(deinflectWord('read', {languages: ['en']}).some(c => c.headword === 'read')).toBe(false);

        expect(deinflectWord('studies', {languages: ['en']}).map(c => c.headword)).toContain('study');
        expect(deinflectWord('running', {languages: ['en']})[0]).toMatchObject({
            headword: 'run',
            trace: ['progressive'],
        });
        expect(deinflectWord('liked', {languages: ['en']})[0]).toMatchObject({
            headword: 'like',
            trace: ['past'],
        });
        expect(deinflectWord('happier', {languages: ['en']})[0]).toMatchObject({
            headword: 'happy',
            trace: ['comparative'],
        });
        expect(deinflectWord('biggest', {languages: ['en']})[0]).toMatchObject({
            headword: 'big',
            trace: ['superlative'],
        });
        expect(deinflectWord('leaves', {languages: ['en']})[0]).toMatchObject({
            headword: 'leaf',
            trace: ['plural'],
        });
        expect(deinflectWord("dog's", {languages: ['en']}).map(c => c.headword)).toContain('dog');
        expect(deinflectWord("don't", {languages: ['en']}).map(c => c.headword)).toContain('do');
        expect(deinflectWord('quickly', {languages: ['en']}).map(c => c.headword)).toContain('quick');
    });

    it('通过位掩码链式 BFS 还原日语动词与形容词多步活用且不会死循环', () => {
        const chained = deinflectWord('食べさせられませんでした', {languages: ['ja']});
        const eat = chained.find(c => c.headword === '食べる');
        expect(eat).toBeDefined();
        expect(eat!.trace).toEqual(['polite negative past', 'passive', 'causative']);

        const prog = deinflectWord('書いています', {languages: ['ja']});
        expect(prog.find(c => c.headword === '書く')?.trace).toEqual(['polite', 'progressive', 'te']);

        expect(deinflectWord('高かった', {languages: ['ja']}).find(c => c.headword === '高い')?.trace).toEqual(['past']);
        expect(deinflectWord('高く', {languages: ['ja']}).find(c => c.headword === '高い')?.trace).toEqual(['adverbial']);
        expect(deinflectWord('取られない', {languages: ['ja']}).find(c => c.headword === '取る')?.trace).toEqual(['negative', 'passive']);
        expect(deinflectWord('行って', {languages: ['ja']}).map(c => c.headword)).toContain('行く');
        expect(deinflectWord('来ない', {languages: ['ja']}).map(c => c.headword)).toContain('来る');
        expect(deinflectWord('しない', {languages: ['ja']}).map(c => c.headword)).toContain('する');
        // 触发多路径汇聚到同一 (headword, conditions) 状态时的 visited 去重分支
        expect(deinflectWord('させられる', {languages: ['ja']}).map(c => c.headword)).toContain('する');
    });

    it('支持德语、法语、西班牙语核心词尾还原', () => {
        expect(deinflectWord('gemacht', {languages: ['de']}).find(c => c.headword === 'machen')?.trace).toEqual(['participle']);
        expect(deinflectWord('macht', {languages: ['de']}).map(c => c.headword)).toContain('machen');
        expect(deinflectWord('gehst', {languages: ['de']}).map(c => c.headword)).toContain('gehen');
        expect(deinflectWord('chevaux', {languages: ['fr']}).find(c => c.headword === 'cheval')?.trace).toEqual(['plural']);
        expect(deinflectWord('parlons', {languages: ['fr']}).map(c => c.headword)).toContain('parler');
        expect(deinflectWord('hablamos', {languages: ['es']}).map(c => c.headword)).toContain('hablar');
        expect(deinflectWord('vivimos', {languages: ['es']}).map(c => c.headword)).toContain('vivir');
        expect(deinflectWord('luces', {languages: ['es']}).find(c => c.headword === 'luz')?.trace).toEqual(['plural']);
    });

    it('expandWordLookupCandidates 保留精确词形首位并合并词卡 inflectionTrace', () => {
        expect(normalizeEnglishWord('Studies')).toBe('studies');
        expect(isSingleEnglishWord('studies')).toBe(true);
        const candidates = expandWordLookupCandidates('studies', ['en']);
        expect(candidates[0]).toEqual({headword: 'studies', trace: []});
        expect(candidates.some(c => c.headword === 'study' && c.trace.includes('plural'))).toBe(true);

        const merged = mergeWordCardData(null, {
            word: 'study',
            normalizedWord: 'studies',
            phonetics: [],
            meanings: [{partOfSpeech: 'n.', definitions: [{definition: 'learning'}]}],
            inflectionTrace: ['plural'],
            sources: [SOURCE_INFO['ecdict-local']],
        });
        expect(merged.inflectionTrace).toEqual(['plural']);
    });
});
