/**
 * @file src/features/selection-translation/services/deinflector.ts
 * 文件职责：以 32 位条件位掩码 + 广度优先搜索把词形变化后的表面词还原为词典词头候选，并给出简短的变形轨迹。
 * 主要内容：导出 DeinflectLanguage、DeinflectionCandidate、detectDeinflectLanguages 与 deinflectWord；内置英语（-ing/-ed/-ies/-es/-s/-er/-est/不规则）、日语（て/た/ない/ます/られる/させる/かった/く）与德/法/西语核心后缀规则。
 * 模块边界：纯函数，不加载词典、不访问网络或 DOM；候选只是“可能的词头”，是否命中由调用方（ECDICT、自定义本地词典）查询决定。
 */

export type DeinflectLanguage = 'en' | 'ja' | 'de' | 'fr' | 'es';

export interface DeinflectionCandidate {
    /** 推断出的词典词头。 */
    headword: string;
    /** 由表面词向词头逐步还原所经过的变形名称，例如 ['passive', 'past']。 */
    trace: readonly string[];
    language: DeinflectLanguage;
    /** 候选当前满足的词类条件位掩码，供链式规则继续匹配。 */
    conditions: number;
}

export interface DeinflectOptions {
    /** 限定语言；缺省时按文字系统自动推断。 */
    languages?: readonly DeinflectLanguage[];
    /** 最多返回的候选数量。 */
    limit?: number;
}

interface Rule {
    suffixIn: string;
    suffixOut: string;
    prefixIn: string;
    prefixOut: string;
    /** 规则可应用的状态条件位：含 INITIAL 时可作用于表面词，其余位表示可接在这些词类状态之后。 */
    conditionsIn: number;
    /** 规则输出后候选所属的词类条件位。 */
    conditionsOut: number;
    name: string;
}

interface IndexedRule extends Rule {
    index: number;
}

interface LanguageRules {
    language: DeinflectLanguage;
    minStem: number;
    ruleCount: number;
    rulesByLastChar: ReadonlyMap<string, readonly IndexedRule[]>;
    emptySuffixRules: readonly IndexedRule[];
    irregulars: ReadonlyMap<string, {headword: string; name: string}>;
}

function buildLanguageRules(
    language: DeinflectLanguage,
    minStem: number,
    rules: readonly Rule[],
    irregulars: ReadonlyMap<string, {headword: string; name: string}>,
): LanguageRules {
    const byLastChar = new Map<string, IndexedRule[]>();
    const emptySuffixRules: IndexedRule[] = [];
    for (let index = 0; index < rules.length; index += 1) {
        const indexed: IndexedRule = {...rules[index]!, index};
        if (indexed.suffixIn.length === 0) {
            emptySuffixRules.push(indexed);
        } else {
            const key = indexed.suffixIn.charAt(indexed.suffixIn.length - 1);
            const bucket = byLastChar.get(key);
            if (bucket) bucket.push(indexed);
            else byLastChar.set(key, [indexed]);
        }
    }
    return {language, minStem, ruleCount: rules.length, rulesByLastChar: byLastChar, emptySuffixRules, irregulars};
}

const DEFAULT_LIMIT = 24;
const MAX_INPUT_LENGTH = 32;
const MAX_DEPTH = 5;
/** 条件位 30：规则可直接作用于未经任何变形的表面词；不含此位的规则只能接在对应词类状态之后（如连用形、未然形）。 */
const INITIAL = 1 << 30;

function rule(
    suffixIn: string,
    suffixOut: string,
    conditionsOut: number,
    name = '',
    conditionsIn = INITIAL,
    affix: {prefixIn?: string; prefixOut?: string} = {},
): Rule {
    return {
        suffixIn,
        suffixOut,
        prefixIn: affix.prefixIn ?? '',
        prefixOut: affix.prefixOut ?? '',
        conditionsIn,
        conditionsOut,
        name,
    };
}

/** 把同一目标后缀的多个表面后缀展开为规则。 */
function suffixRules(endings: readonly string[], suffixOut: string, conditionsOut: number, name: string): Rule[] {
    return endings.map((ending) => rule(ending, suffixOut, conditionsOut, name));
}

// ---------------------------------------------------------------- English
const EN_NOUN = 1 << 0;
const EN_VERB = 1 << 1;
const EN_ADJ = 1 << 2;
const EN_DOUBLED = ['b', 'd', 'g', 'm', 'n', 'p', 'r', 't'];

function englishDoubledRules(ending: string, conditions: number, name: string): Rule[] {
    return EN_DOUBLED.map((letter) => rule(letter + letter + ending, letter, conditions, name));
}

const EN_IRREGULAR_VERBS = 'be:am,is,are,was,were,been,being|have:has,had,having|do:does,did,done,doing|go:went,gone,going'
    + '|say:said|make:made|get:got,gotten|know:knew,known|think:thought|take:took,taken|see:saw,seen|come:came'
    + '|give:gave,given|find:found|tell:told|become:became|leave:left|feel:felt|bring:brought|begin:began,begun'
    + '|keep:kept|hold:held|write:wrote,written|stand:stood|hear:heard|run:ran|sit:sat|speak:spoke,spoken'
    + '|eat:ate,eaten|fall:fell,fallen|buy:bought|send:sent|build:built|understand:understood|draw:drew,drawn'
    + '|break:broke,broken|drive:drove,driven|grow:grew,grown|choose:chose,chosen|catch:caught|teach:taught'
    + '|throw:threw,thrown|sell:sold|wear:wore,worn|win:won|sing:sang,sung|swim:swam,swum|drink:drank,drunk'
    + '|forget:forgot,forgotten|lose:lost|meet:met|pay:paid|lead:led|read:read|sleep:slept|spend:spent|fly:flew,flown'
    + '|lie:lying|die:dying|tie:tying';
const EN_IRREGULAR_NOUNS = 'man:men|woman:women|child:children|foot:feet|tooth:teeth|mouse:mice|person:people'
    + '|goose:geese|ox:oxen|life:lives|knife:knives|wife:wives|leaf:leaves|wolf:wolves|half:halves';
const EN_IRREGULAR_ADJECTIVES = 'good:better>best|bad:worse>worst|far:farther>farthest|little:less>least|many:more>most|much:more>most';

function irregularVerbName(form: string): string {
    if (form.endsWith('ing')) return 'progressive';
    return form.endsWith('s') ? 'present' : 'past';
}

function parseIrregulars(): Map<string, {headword: string; name: string}> {
    const table = new Map<string, {headword: string; name: string}>();
    for (const group of EN_IRREGULAR_VERBS.split('|')) {
        const [headword, forms] = group.split(':');
        for (const form of forms!.split(',')) table.set(form, {headword: headword!, name: irregularVerbName(form)});
    }
    for (const group of EN_IRREGULAR_NOUNS.split('|')) {
        const [headword, form] = group.split(':');
        table.set(form!, {headword: headword!, name: 'plural'});
    }
    for (const group of EN_IRREGULAR_ADJECTIVES.split('|')) {
        const [headword, forms] = group.split(':');
        const [comparative, superlative] = forms!.split('>');
        table.set(comparative!, {headword: headword!, name: 'comparative'});
        table.set(superlative!, {headword: headword!, name: 'superlative'});
    }
    return table;
}

const EN_RULES: Rule[] = [
    rule('ies', 'y', EN_NOUN | EN_VERB, 'plural'),
    rule('ves', 'f', EN_NOUN, 'plural'),
    rule('ves', 'fe', EN_NOUN, 'plural'),
    rule('es', '', EN_NOUN | EN_VERB, 'plural'),
    rule('s', '', EN_NOUN | EN_VERB, 'plural'),
    rule("'s", '', EN_NOUN, 'possessive'),
    rule("n't", '', EN_VERB, 'negative'),
    rule('ying', 'ie', EN_VERB, 'progressive'),
    ...englishDoubledRules('ing', EN_VERB, 'progressive'),
    rule('ing', 'e', EN_VERB, 'progressive'),
    rule('ing', '', EN_VERB, 'progressive'),
    rule('ied', 'y', EN_VERB, 'past'),
    ...englishDoubledRules('ed', EN_VERB, 'past'),
    rule('ed', 'e', EN_VERB, 'past'),
    rule('ed', '', EN_VERB, 'past'),
    rule('ier', 'y', EN_ADJ, 'comparative'),
    ...englishDoubledRules('er', EN_ADJ, 'comparative'),
    rule('er', 'e', EN_ADJ, 'comparative'),
    rule('er', '', EN_ADJ, 'comparative'),
    rule('iest', 'y', EN_ADJ, 'superlative'),
    ...englishDoubledRules('est', EN_ADJ, 'superlative'),
    rule('est', 'e', EN_ADJ, 'superlative'),
    rule('est', '', EN_ADJ, 'superlative'),
    rule('ily', 'y', EN_ADJ, 'adverb'),
    rule('ly', '', EN_ADJ, 'adverb'),
];

// --------------------------------------------------------------- Japanese
const JA_V1 = 1 << 0;
const JA_V5 = 1 << 1;
const JA_VS = 1 << 2;
const JA_VK = 1 << 3;
const JA_ADJ = 1 << 4;
const JA_MASU_STEM = 1 << 5;
const JA_NAI_STEM = 1 << 6;
const JA_TE = 1 << 7;

/** 五段动词各行：辞书形末尾、连用形、未然形、て形与た形。 */
const JA_GODAN_ROWS: ReadonlyArray<readonly [string, string, string, string, string]> = [
    ['う', 'い', 'わ', 'って', 'った'],
    ['つ', 'ち', 'た', 'って', 'った'],
    ['る', 'り', 'ら', 'って', 'った'],
    ['く', 'き', 'か', 'いて', 'いた'],
    ['ぐ', 'ぎ', 'が', 'いで', 'いだ'],
    ['ぬ', 'に', 'な', 'んで', 'んだ'],
    ['ぶ', 'び', 'ば', 'んで', 'んだ'],
    ['む', 'み', 'ま', 'んで', 'んだ'],
    ['す', 'し', 'さ', 'して', 'した'],
];

function japaneseGodanRules(): Rule[] {
    const rules: Rule[] = [];
    for (const [dictionary, stem, negative, te, ta] of JA_GODAN_ROWS) {
        rules.push(
            rule(stem, dictionary, JA_V5, '', JA_MASU_STEM),
            rule(negative, dictionary, JA_V5, '', JA_NAI_STEM),
            rule(te, dictionary, JA_V5, 'te', INITIAL | JA_TE),
            rule(ta, dictionary, JA_V5, 'past'),
            rule(`${negative}れる`, dictionary, JA_V5, 'passive', INITIAL | JA_V1),
            rule(`${negative}せる`, dictionary, JA_V5, 'causative', INITIAL | JA_V1),
        );
    }
    return rules;
}

const JA_RULES: Rule[] = [
    // 敬体（ます形）先还原为连用形，再由连用形规则回到辞书形。
    rule('ませんでした', '', JA_MASU_STEM, 'polite negative past'),
    rule('ました', '', JA_MASU_STEM, 'polite past'),
    rule('ません', '', JA_MASU_STEM, 'polite negative'),
    rule('ましょう', '', JA_MASU_STEM, 'polite volitional'),
    rule('ます', '', JA_MASU_STEM, 'polite'),
    // 否定（ない形）先还原为未然形。
    rule('なかった', '', JA_NAI_STEM, 'negative past'),
    rule('なくて', '', JA_NAI_STEM, 'negative te'),
    rule('ない', '', JA_NAI_STEM, 'negative'),
    // 连用形与未然形回到一段、サ变、カ变与五段辞书形。
    rule('', 'る', JA_V1, '', JA_MASU_STEM | JA_NAI_STEM),
    rule('し', 'する', JA_VS, '', JA_MASU_STEM | JA_NAI_STEM),
    rule('き', 'くる', JA_VK, '', JA_MASU_STEM),
    rule('こ', 'くる', JA_VK, '', JA_NAI_STEM),
    ...japaneseGodanRules(),
    // て形、た形：一段、サ变、カ变与「行く」。
    rule('ている', 'て', JA_TE, 'progressive', INITIAL | JA_V1),
    rule('て', 'る', JA_V1, 'te', INITIAL | JA_TE),
    rule('た', 'る', JA_V1, 'past'),
    rule('して', 'する', JA_VS, 'te', INITIAL | JA_TE),
    rule('した', 'する', JA_VS, 'past'),
    rule('きて', 'くる', JA_VK, 'te', INITIAL | JA_TE),
    rule('きた', 'くる', JA_VK, 'past'),
    rule('って', 'く', JA_V5, 'te', INITIAL | JA_TE),
    rule('った', 'く', JA_V5, 'past'),
    // 被动与使役：一段与サ变。
    rule('られる', 'る', JA_V1, 'passive', INITIAL | JA_V1),
    rule('される', 'する', JA_VS, 'passive', INITIAL | JA_V1),
    rule('させる', 'る', JA_V1 | JA_V5, 'causative', INITIAL | JA_V1),
    rule('させる', 'する', JA_VS, 'causative', INITIAL | JA_V1),
    // い形容词。
    rule('くなかった', 'い', JA_ADJ, 'negative past'),
    rule('くない', 'い', JA_ADJ, 'negative'),
    rule('かった', 'い', JA_ADJ, 'past'),
    rule('くて', 'い', JA_ADJ, 'te'),
    rule('く', 'い', JA_ADJ, 'adverbial'),
];

// ------------------------------------------------------- German/French/Spanish
const GERMAN_VERB = 1 << 0;
const GERMAN_NOUN = 1 << 1;
const GERMAN_ADJ = 1 << 2;

const DE_RULES: Rule[] = [
    ...suffixRules(['e', 'st', 'est', 't', 'et'], 'en', GERMAN_VERB, 'present'),
    ...suffixRules(['te', 'test', 'ten', 'tet'], 'en', GERMAN_VERB, 'past'),
    rule('t', 'en', GERMAN_VERB, 'participle', INITIAL, {prefixIn: 'ge'}),
    rule('et', 'en', GERMAN_VERB, 'participle', INITIAL, {prefixIn: 'ge'}),
    ...suffixRules(['e', 'en', 'n', 'er', 'ern', 's', 'nen'], '', GERMAN_NOUN, 'plural'),
    ...suffixRules(['e', 'en', 'em', 'es'], '', GERMAN_ADJ, 'inflected'),
    rule('er', '', GERMAN_ADJ, 'comparative'),
    ...suffixRules(['ste', 'sten', 'stem'], '', GERMAN_ADJ, 'superlative'),
];

const FRENCH_VERB = 1 << 0;
const FRENCH_NOUN = 1 << 1;
const FRENCH_ADJ = 1 << 2;

const FR_RULES: Rule[] = [
    rule('s', '', FRENCH_NOUN | FRENCH_ADJ, 'plural'),
    rule('x', '', FRENCH_NOUN | FRENCH_ADJ, 'plural'),
    rule('aux', 'al', FRENCH_NOUN | FRENCH_ADJ, 'plural'),
    rule('es', 'e', FRENCH_ADJ, 'plural'),
    rule('e', '', FRENCH_ADJ, 'feminine'),
    rule('ne', 'n', FRENCH_ADJ, 'feminine'),
    rule('elle', 'el', FRENCH_ADJ, 'feminine'),
    rule('ienne', 'ien', FRENCH_ADJ, 'feminine'),
    rule('ive', 'if', FRENCH_ADJ, 'feminine'),
    rule('euse', 'eur', FRENCH_ADJ, 'feminine'),
    rule('trice', 'teur', FRENCH_ADJ, 'feminine'),
    rule('ère', 'er', FRENCH_ADJ, 'feminine'),
    ...suffixRules(['e', 'es', 'ons', 'ez', 'ent', 'ais', 'ait', 'ions', 'iez', 'aient', 'ai', 'as', 'a'], 'er', FRENCH_VERB, 'conjugated'),
    ...suffixRules(['é', 'ée', 'és', 'ées', 'ant'], 'er', FRENCH_VERB, 'participle'),
    ...suffixRules(['era', 'erai', 'eras', 'erons', 'erez', 'eront'], 'er', FRENCH_VERB, 'future'),
    ...suffixRules(['erais', 'erait', 'erions', 'eriez', 'eraient'], 'er', FRENCH_VERB, 'conditional'),
    ...suffixRules(['is', 'it', 'issons', 'issez', 'issent', 'issais', 'issait', 'issant'], 'ir', FRENCH_VERB, 'conjugated'),
    ...suffixRules(['i', 'ie', 'ies'], 'ir', FRENCH_VERB, 'participle'),
    ...suffixRules(['ds', 'd', 'dons', 'dez', 'dent'], 'dre', FRENCH_VERB, 'conjugated'),
    ...suffixRules(['u', 'ue', 'us', 'ues'], 're', FRENCH_VERB, 'participle'),
];

const SPANISH_VERB = 1 << 0;
const SPANISH_NOUN = 1 << 1;
const SPANISH_ADJ = 1 << 2;

type SpanishForms = ReadonlyArray<readonly [string, readonly string[]]>;

const ES_AR_FORMS: SpanishForms = [
    ['present', ['o', 'as', 'a', 'amos', 'áis', 'an']],
    ['past', ['é', 'aste', 'ó', 'aron', 'asteis']],
    ['imperfect', ['aba', 'abas', 'ábamos', 'aban']],
    ['future', ['aré', 'arás', 'ará', 'aremos', 'arán']],
    ['conditional', ['aría', 'arías', 'aríamos', 'arían']],
    ['subjunctive', ['e', 'es', 'emos', 'en']],
    ['progressive', ['ando']],
    ['participle', ['ado', 'ada', 'ados', 'adas']],
];
const ES_ER_FORMS: SpanishForms = [
    ['present', ['o', 'es', 'e', 'emos', 'éis', 'en']],
    ['past', ['í', 'iste', 'ió', 'imos', 'ieron']],
    ['imperfect', ['ía', 'ías', 'íamos', 'ían']],
    ['future', ['eré', 'erás', 'erá', 'eremos', 'erán']],
    ['conditional', ['ería', 'erías', 'eríamos', 'erían']],
    ['subjunctive', ['a', 'as', 'amos', 'an']],
    ['progressive', ['iendo']],
    ['participle', ['ido', 'ida', 'idos', 'idas']],
];
const ES_IR_FORMS: SpanishForms = [
    ['present', ['o', 'es', 'e', 'imos', 'ís', 'en']],
    ['past', ['í', 'iste', 'ió', 'imos', 'ieron']],
    ['imperfect', ['ía', 'ías', 'íamos', 'ían']],
    ['future', ['iré', 'irás', 'irá', 'iremos', 'irán']],
    ['conditional', ['iría', 'irías', 'iríamos', 'irían']],
    ['subjunctive', ['a', 'as', 'amos', 'an']],
    ['progressive', ['iendo']],
    ['participle', ['ido', 'ida', 'idos', 'idas']],
];

function spanishVerbRules(forms: SpanishForms, infinitive: string): Rule[] {
    return forms.flatMap(([name, endings]) => suffixRules(endings, infinitive, SPANISH_VERB, name));
}

const ES_RULES: Rule[] = [
    rule('ces', 'z', SPANISH_NOUN, 'plural'),
    rule('es', '', SPANISH_NOUN | SPANISH_ADJ, 'plural'),
    rule('s', '', SPANISH_NOUN | SPANISH_ADJ, 'plural'),
    ...suffixRules(['a', 'as', 'os'], 'o', SPANISH_ADJ, 'inflected'),
    ...spanishVerbRules(ES_AR_FORMS, 'ar'),
    ...spanishVerbRules(ES_ER_FORMS, 'er'),
    ...spanishVerbRules(ES_IR_FORMS, 'ir'),
];

const EMPTY_IRREGULARS: ReadonlyMap<string, {headword: string; name: string}> = new Map();

const LANGUAGE_TABLES: Readonly<Record<DeinflectLanguage, LanguageRules>> = {
    en: buildLanguageRules('en', 2, EN_RULES, parseIrregulars()),
    ja: buildLanguageRules('ja', 1, JA_RULES, EMPTY_IRREGULARS),
    de: buildLanguageRules('de', 2, DE_RULES, EMPTY_IRREGULARS),
    fr: buildLanguageRules('fr', 2, FR_RULES, EMPTY_IRREGULARS),
    es: buildLanguageRules('es', 2, ES_RULES, EMPTY_IRREGULARS),
};

const JAPANESE_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff]/u;
const PLAIN_ASCII_WORD = /^[a-z'’-]+$/u;

/** 按文字系统推断需要尝试的语言：日文假名/汉字走日语；纯 ASCII 以英语优先；带变音符的拉丁文优先德/法/西语。 */
export function detectDeinflectLanguages(text: string): DeinflectLanguage[] {
    if (JAPANESE_SCRIPT.test(text)) return ['ja'];
    return PLAIN_ASCII_WORD.test(text) ? ['en', 'de', 'fr', 'es'] : ['de', 'fr', 'es', 'en'];
}

interface SearchState {
    text: string;
    conditions: number;
    trace: string[];
}

function applyRule(candidate: Rule, text: string, minStem: number): string | null {
    if (candidate.prefixIn && !text.startsWith(candidate.prefixIn)) return null;
    if (candidate.suffixIn && !text.endsWith(candidate.suffixIn)) return null;
    const stem = text.slice(candidate.prefixIn.length, text.length - candidate.suffixIn.length);
    if (stem.length < minStem && !(stem.length === 0 && (candidate.conditionsOut & (JA_VS | JA_VK)) !== 0 && candidate.suffixOut.length >= 2)) {
        return null;
    }
    return candidate.prefixOut + stem + candidate.suffixOut;
}

function matchesConditions(candidate: Rule, state: SearchState): boolean {
    // 状态条件为 0 表示尚未发生任何变形的表面词，只匹配带 INITIAL 位的规则。
    return ((state.conditions === 0 ? INITIAL : state.conditions) & candidate.conditionsIn) !== 0;
}

interface RankedCandidate extends DeinflectionCandidate {
    depth: number;
    languageIndex: number;
    order: number;
}

function searchLanguage(text: string, table: LanguageRules, languageIndex: number): RankedCandidate[] {
    const found: RankedCandidate[] = [];
    const irregular = table.irregulars.get(text);
    if (irregular) {
        found.push({
            headword: irregular.headword, trace: [irregular.name], language: table.language,
            conditions: 0, depth: 0, languageIndex, order: 0,
        });
    }
    // 位掩码状态加文本共同去重；回到已访问状态的规则链（循环）会被直接丢弃。
    const visited = new Set<string>([`${text}\u00000`]);
    let frontier: SearchState[] = [{text, conditions: 0, trace: []}];
    for (let depth = 1; depth <= MAX_DEPTH && frontier.length > 0; depth += 1) {
        const next: SearchState[] = [];
        for (let stateIndex = 0; stateIndex < frontier.length; stateIndex += 1) {
            const state = frontier[stateIndex]!;
            const orderBase = stateIndex * table.ruleCount;
            const tryBucket = (candidates: readonly IndexedRule[]): void => {
                for (let i = 0; i < candidates.length; i += 1) {
                    const candidate = candidates[i]!;
                    if (!matchesConditions(candidate, state)) continue;
                    const output = applyRule(candidate, state.text, table.minStem);
                    if (output === null) continue;
                    const key = `${output}\u0000${candidate.conditionsOut}`;
                    if (visited.has(key)) continue;
                    visited.add(key);
                    const trace = candidate.name ? [...state.trace, candidate.name] : state.trace;
                    next.push({text: output, conditions: candidate.conditionsOut, trace});
                    found.push({
                        headword: output, trace, language: table.language,
                        conditions: candidate.conditionsOut, depth, languageIndex, order: orderBase + candidate.index,
                    });
                }
            };
            if (table.emptySuffixRules.length > 0) tryBucket(table.emptySuffixRules);
            const suffixBucket = table.rulesByLastChar.get(state.text.charAt(state.text.length - 1));
            if (suffixBucket) tryBucket(suffixBucket);
        }
        frontier = next;
    }
    return found;
}

/**
 * 把词形变化后的表面词还原为按可能性排序的词头候选。
 * 排序依据：不规则表命中 < 规则链深度 < 语言优先级 < 规则声明顺序；同语言同词头只保留最优候选，表面词本身不会出现在结果中。
 */
export function deinflectWord(text: string, options: DeinflectOptions = {}): DeinflectionCandidate[] {
    const surface = text.trim().toLowerCase();
    if (surface.length === 0 || surface.length > MAX_INPUT_LENGTH) return [];
    const languages = options.languages ?? detectDeinflectLanguages(surface);
    const ranked = languages
        .flatMap((language, index) => searchLanguage(surface, LANGUAGE_TABLES[language], index))
        .sort((a, b) => a.depth - b.depth || a.languageIndex - b.languageIndex || a.order - b.order);
    const seen = new Set<string>();
    const result: DeinflectionCandidate[] = [];
    for (const candidate of ranked) {
        const key = `${candidate.language}\u0000${candidate.headword}`;
        if (candidate.headword === surface || seen.has(key)) continue;
        seen.add(key);
        const {headword, trace, language, conditions} = candidate;
        result.push({headword, trace, language, conditions});
        if (result.length >= (options.limit ?? DEFAULT_LIMIT)) break;
    }
    return result;
}
