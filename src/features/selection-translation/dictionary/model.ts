/**
 * @file src/features/selection-translation/dictionary/model.ts
 * 文件职责：实现词典配方字段提取、无执行能力的卡片模板及导出正文。
 * 主要内容：支持点号、数组下标和通配符路径，拒绝原型路径；使用轻量内置 HTML 实体解码器剥离标签并还原常见命名与数字字符引用，只替换已知占位符，提供 CSV 和 Markdown 导出。
 * 模块边界：纯数据转换，不依赖重型第三方实体表，不读取配置、不加载词库、不渲染 HTML 或调用 Anki。
 */
import {DICTIONARY_FIELDS, dictionaryText, type DictionaryFields, type DictionaryRecipe, type DictionaryWorkspace} from '@/src/core/config/dictionaryWorkspace';

const HTML5_C1_REPLACEMENTS: Readonly<Record<number, number>> = {
    0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026,
    0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160,
    0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019,
    0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
    0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153,
    0x9E: 0x017E, 0x9F: 0x0178,
};

const DICTIONARY_NAMED_ENTITIES: Readonly<Record<string, string>> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
    sbquo: '‚', bdquo: '„', lsaquo: '‹', rsaquo: '›', laquo: '«', raquo: '»',
    hellip: '…', middot: '·', bull: '•', prime: '′', Prime: '″',
    ensp: ' ', emsp: ' ', thinsp: ' ', shy: '', iexcl: '¡', iquest: '¿',
    dagger: '†', Dagger: '‡', permil: '‰', circ: 'ˆ', tilde: '˜',
    uml: '¨', acute: '´', cedil: '¸', macr: '¯', ordf: 'ª', ordm: 'º',
    brvbar: '¦', not: '¬', curren: '¤', copy: '©', reg: '®', trade: '™',
    times: '×', divide: '÷', plusmn: '±', deg: '°', sect: '§', para: '¶',
    euro: '€', pound: '£', yen: '¥', cent: '¢', micro: 'µ', fnof: 'ƒ',
    sup1: '¹', sup2: '²', sup3: '³', frac14: '¼', frac12: '½', frac34: '¾',
    larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
    lArr: '⇐', uArr: '⇑', rArr: '⇒', dArr: '⇓', hArr: '⇔',
    minus: '−', le: '≤', ge: '≥', ne: '≠', asymp: '≈', equiv: '≡',
    infin: '∞', radic: '√', sum: '∑', prod: '∏', int: '∫', part: '∂',
    empty: '∅', isin: '∈', notin: '∉', sub: '⊂', sup: '⊃', cap: '∩', cup: '∪',
    and: '∧', or: '∨', there4: '∴', sim: '∼', cong: '≅', sdot: '⋅', loz: '◊',
    spades: '♠', clubs: '♣', hearts: '♥', diams: '♦',
    Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç',
    Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï',
    ETH: 'Ð', Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
    Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý', THORN: 'Þ', szlig: 'ß',
    agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç',
    egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï',
    eth: 'ð', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
    ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', thorn: 'þ', yuml: 'ÿ',
    OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', ENG: 'Ŋ', eng: 'ŋ',
    Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Delta: 'Δ', Epsilon: 'Ε', Zeta: 'Ζ', Eta: 'Η', Theta: 'Θ',
    Iota: 'Ι', Kappa: 'Κ', Lambda: 'Λ', Mu: 'Μ', Nu: 'Ν', Xi: 'Ξ', Omicron: 'Ο', Pi: 'Π',
    Rho: 'Ρ', Sigma: 'Σ', Tau: 'Τ', Upsilon: 'Υ', Phi: 'Φ', Chi: 'Χ', Psi: 'Ψ', Omega: 'Ω',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
    iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π',
    rho: 'ρ', sigmaf: 'ς', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    thetasym: 'ϑ', upsih: 'ϒ', piv: 'ϖ',
};

function decodeDictionaryHtmlEntities(value: string): string {
    if (!value.includes('&')) return value;
    return value.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (match, dec?: string, hex?: string, name?: string) => {
        if (dec !== undefined || hex !== undefined) {
            const rawCodePoint = Number.parseInt(dec ?? hex!, dec !== undefined ? 10 : 16);
            const codePoint = HTML5_C1_REPLACEMENTS[rawCodePoint] ?? rawCodePoint;
            return codePoint > 0 && codePoint <= 0x10FFFF && (codePoint < 0xD800 || codePoint > 0xDFFF)
                ? String.fromCodePoint(codePoint)
                : '\uFFFD';
        }
        return Object.hasOwn(DICTIONARY_NAMED_ENTITIES, name!) ? DICTIONARY_NAMED_ENTITIES[name!]! : match;
    });
}

export interface DictionaryEntry extends DictionaryFields {word: string; html?: string; css?: string; webUrl?: string; source: string; sourceUrl: string; inflectionTrace?: string[]}
export interface DictionaryCardFields extends DictionaryFields {word: string; ai_explanation: string; context_sentence: string; source: string; source_url: string}
export function normalizeDictionaryWord(value: string): string | null {
    const word = value.trim().normalize('NFC');
    return word.length > 0 && word.length <= 128 && /^[\p{L}\p{M}\p{N}]+(?:[ '\u2019\-][\p{L}\p{M}\p{N}]+)*$/u.test(word) ? word.toLowerCase() : null;
}
export function dictionaryPlainText(value: string): string {
    return decodeDictionaryHtmlEntities(value.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/[\t\r ]+/g, ' ').trim().slice(0, 32768);
}
/** 只解析数据路径，不执行 JSONPath 过滤器或 JavaScript 表达式。 */
export function dictionaryPath(data: unknown, path: string): string {
    if (!path.trim()) return '';
    const normalized = path.trim().replace(/^\$\.(?!\.)|^\$(?!\.)/, '').replace(/\[(\d+|\*)\]/g, '.$1').replace(/^\./, '');
    if (!/^(?:[\w-]+|\*)(?:\.(?:[\w-]+|\*))*$/.test(normalized)) throw new Error('Invalid dictionary field path');
    const tokens = normalized.split('.');
    if (tokens.some(token => ['__proto__', 'prototype', 'constructor'].includes(token)) || tokens.length > 20) throw new Error('Invalid dictionary field path');
    let values: unknown[] = [data];
    for (const token of tokens) {
        values = values.flatMap(value => {
            if (!value || typeof value !== 'object') return [];
            if (token === '*') return Array.isArray(value) ? value.slice(0, 100) : Object.values(value).slice(0, 100);
            return Object.hasOwn(value, token) ? [(value as Record<string, unknown>)[token]] : [];
        }).slice(0, 100);
    }
    return values.flatMap(value => Array.isArray(value) ? value : [value])
        .filter(value => ['string', 'number', 'boolean'].includes(typeof value)).map(value => String(value)).join('\n').slice(0, 32768);
}
export function mapDictionaryResponse(data: unknown, recipe: DictionaryRecipe, word: string): DictionaryEntry {
    const fields = Object.fromEntries(DICTIONARY_FIELDS.map(field => [field, dictionaryPlainText(dictionaryPath(data, recipe.fields[field]))])) as unknown as DictionaryFields;
    // 音频路径是 URL，不进行 HTML 实体清洗；播放由已有朗读链路处理。
    fields.audio = dictionaryPath(data, recipe.fields.audio).split('\n')[0] || '';
    return {...fields, word, source: recipe.name, sourceUrl: recipe.url.replaceAll('{{word}}', encodeURIComponent(word))};
}
export function cardTemplate(template: string, fields: DictionaryCardFields): string {
    return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_match, name: string) => Object.hasOwn(fields, name) ? fields[name as keyof DictionaryCardFields] : '');
}
export function dictionaryCard(entry: DictionaryEntry, context: string, explanation: string, workspace: DictionaryWorkspace): {front: string; back: string} {
    const fields: DictionaryCardFields = {...entry, ai_explanation: dictionaryText(explanation, 32768), context_sentence: dictionaryText(context, 4000), source_url: entry.sourceUrl};
    return {front: cardTemplate(workspace.front, fields), back: cardTemplate(workspace.back, fields)};
}
export function dictionaryCsv(card: {front: string; back: string}): string {
    const cell = (text: string) => `"${(/^[\s]*[=+\-@]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
    return `Front,Back\r\n${cell(card.front)},${cell(card.back)}\r\n`;
}
export function dictionaryMarkdown(card: {front: string; back: string}): string {
    return `${card.front}\n\n---\n\n${card.back}\n`;
}
