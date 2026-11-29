/**
 * @file src/core/language/technicalTokens.ts
 *
 * 文件职责：统一识别文本中的技术标识符和名称类 Latin 词，只生成供语言识别使用的副本，避免把模型名、版本号、哈希、URL、路径和文件名当成外语正文。
 * 主要内容：先以单遍 O(N) 位掩码预扫描计算 ASCII 字母、大写、数字、非 ASCII 与各类触发标点标志，纯非技术正文直接快退，纯 ASCII 跳过 NFC 规范化，所有遮蔽步骤均受精确触发标志门控；按从结构最强到最弱的顺序遮蔽 URL、邮箱、@提及、行内代码（含版本串）、带编号的仓库引用、参数赋值、带单位数值、明确中文读音语境的有界 IPA 注音、路径、小写扩展名文件名、UUID、提交哈希、版本号、带版本的产品或模型名称（排除英文功能词与状态/正文头词及尾部英文正文词，避免吞掉 Error 500、Warning 2 或 Chrome 120 Please）、代码标识符（裸调用排除普通首字母大写英文词）、有界 CLI 标志（排除单短横首字母大写英文词与四段及以上英文连字符短语）和字母数字混合编号（排除含常见正文词的三段及以上小写连字符短语）；把含至少两个两字母以上词的连续三个以上全大写短语（含前导全大写冒号标签、词内撇号与单字母 A/I）还原为小写普通词；为非 Latin 正文中的 Latin 词给出缩写、内部大写名称、格式名、常见技术词、单字母或普通正文的角色与权重，提供通用技术缩写证据以区分大写名称与大写外语短句。可核对的公开符号包括 createLanguageDetectionCopy、classifyEmbeddedLatinWord、isAcronymWord、isMixedCaseName、isTechnicalAbbreviation、isNameVariantWord、LanguageDetectionCopy、EmbeddedLatinWordRole。
 * Markdown 链接目标另按 indexOf 快速定位、括号层级和转义确定遮蔽边界，保留标签、标题及紧随正文；未结束的目标保留不确定内容，扫描只向前推进。
 * 模块边界：本文件属于 core 纯算法，只读字符串并返回新的识别副本，绝不修改原文、链接、代码或宿主 DOM；不判断文本属于哪种语言，也不访问配置、浏览器或检测库。
 */

export interface LanguageDetectionCopy {
    /** 仅供识别：结构化标识符替换为空格，全大写短语改为小写。 */
    text: string;
    /** 被遮蔽的结构项数量（URL、路径、哈希、版本、代码或明确注音等），不代表任何语言。 */
    identifiers: number;
    /** 被遮蔽的带版本产品/模型名称数量，按名称计权，不能主导目标语言结论。 */
    versionedNames: number;
}

export type EmbeddedLatinWordRole = 'name' | 'format' | 'letter' | 'prose';

/** Latin 词两侧的边界：ASCII 字母数字、下划线及带附加符号的 Latin 字母都不能与标识符相邻。 */
const LATIN_WORD_CHARACTER = 'A-Za-z0-9_\\u00C0-\\u024F\\u1E00-\\u1EFF';
const LATIN_WORD_CHARACTER_PATTERN = new RegExp(`[${LATIN_WORD_CHARACTER}]`, 'u');
const BEFORE = `(?<![${LATIN_WORD_CHARACTER}])`;
const AFTER = `(?![${LATIN_WORD_CHARACTER}])`;

const FILE_EXTENSIONS = [
    'js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'tsx', 'jsx', 'vue', 'svelte', 'json', 'jsonl', 'css', 'scss', 'less',
    'html', 'htm', 'md', 'mdx', 'py', 'ipynb', 'rs', 'go', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp',
    'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'csv',
    'tsv', 'txt', 'log', 'pdf', 'epub', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'rtf', 'png', 'jpg',
    'jpeg', 'gif', 'svg', 'webp', 'ico', 'mp3', 'mp4', 'mov', 'wav', 'flac', 'webm', 'zip', 'tar', 'gz', 'tgz',
    '7z', 'rar', 'exe', 'dmg', 'apk', 'ipa', 'srt', 'vtt', 'ass', 'ssa', 'lrc', 'wasm', 'onnx', 'bin', 'gguf',
    'safetensors', 'lock', 'env', 'sql', 'db', 'sqlite',
].join('|');

const SAFE_TOP_LEVEL_DOMAINS = 'com|org|net|edu|gov|io|ai|dev|app|co|cn|jp|kr|de|fr|uk|ru|tw|hk|info|xyz|tech|gg|tv|ly|sh';
const WORD_TOP_LEVEL_DOMAINS = 'me|so|be';
const TOP_LEVEL_DOMAINS = `${SAFE_TOP_LEVEL_DOMAINS}|${WORD_TOP_LEVEL_DOMAINS}`;

const URL_PATTERN = new RegExp(`${BEFORE}(?:[a-z][a-z\\d+.-]*:\\/\\/|www\\.)[^\\s<>"'\`，。、；：！？（）【】《》「」]+`, 'iyu');
const URL_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[a-z][a-z\\d+.-]*`, 'giu');
// www. 是 URL 的另一种入口，可位于失败的协议候选内部；只在该候选内寻找，不能重扫后续全文。
const URL_NESTED_CANDIDATE_PATTERN = new RegExp(`${BEFORE}www\\.`, 'iu');
const EMAIL_PATTERN = /[A-Za-z\d._%+-]+@[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)+/yu;
const EMAIL_CANDIDATE_PATTERN = /[A-Za-z\d._%+-]+/gu;
// 两字母英文词 TLD（me/so/be）仅接受全小写主机（如 t.me、wa.me、youtu.be），避免把 Help.Me、Save.Me 等首字母大写正文当作域名。
const DOMAIN_PATTERN = new RegExp(
    `${BEFORE}(?:(?:[a-z\\d](?:[a-z\\d-]*[a-z\\d])?\\.)+(?:${TOP_LEVEL_DOMAINS})|(?:[A-Za-z\\d](?:[A-Za-z\\d-]*[A-Za-z\\d])?\\.)+(?:${SAFE_TOP_LEVEL_DOMAINS}|${SAFE_TOP_LEVEL_DOMAINS.toUpperCase()}))(?:\\/[^\\s<>"'\`，。、；：！？（）]*)?${AFTER}`,
    'yu',
);
const DOMAIN_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[a-z\\d](?:[a-z\\d-]*[a-z\\d])?(?:\\.[a-z\\d](?:[a-z\\d-]*[a-z\\d])?)*`, 'giu');
// 必要语法预检只排除绝不可能匹配的文本，不改变完整正则的边界与遮蔽顺序。
const DOMAIN_SUFFIX_PATTERN = new RegExp(`\\.(?:${TOP_LEVEL_DOMAINS})${AFTER}`, 'iu');
const FILE_SUFFIX_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})${AFTER}`, 'u');
const EMAIL_DOMAIN_PATTERN = /@[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)+/u;
const MENTION_PATTERN = new RegExp(`${BEFORE}@[A-Za-z\\d_](?:[A-Za-z\\d_.-]*[A-Za-z\\d_])?`, 'gu');
const INLINE_CODE_PATTERN = /`[^`\n]{1,200}`/gu;
// owner/repository#123 是引用，单独的 and/or 仍是正文；赋值和单位必须有明确结构，不能遮蔽普通词。
const REPOSITORY_REFERENCE_PATTERN = new RegExp(`${BEFORE}[\\w.-]+\\/[\\w.-]+#\\d+${AFTER}`, 'yu');
const REPOSITORY_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[\\w.-]+`, 'gu');
const PARAMETER_ASSIGNMENT_PATTERN = new RegExp(`${BEFORE}[A-Za-z_][\\w.-]*[ \\t]*=[ \\t]*(?:-?\\d+(?:\\.\\d+)?|true|false|null)${AFTER}`, 'yu');
const ASSIGNMENT_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[A-Za-z_][\\w.-]*`, 'gu');
const MEASUREMENT_PATTERN = new RegExp(`${BEFORE}\\d+(?:\\.\\d+)?[ \\t]*(?:px|rem|em|vw|vh|vmin|vmax|ms|s|Hz|kHz|MHz|GHz|KB|MB|GB|TB|KiB|MiB|GiB|TiB)${AFTER}`, 'gu');
// 只遮蔽紧邻中文读音角色、含 IPA 专用字母或重音/长音符的单词注音。
// æ 等常用 IPA 字母也可落在 Latin-1、扩展 Latin 或 Greek 区段，但不单独充当注音证据。
// 纯 ASCII、空格隔开的句子、路径、跨行或超过 64 字符的内容不能借斜杠成为注音；中文角色保留。
const CHINESE_PRONUNCIATION_PATTERN = /((?:发音|發音|读音|讀音)(?:为|為|是)?[ \t]{0,8})\/(?=[A-Za-zæøðħŋœβθχ\u0250-\u02AFˈˌːˑ\u0300-\u036F.]{0,63}[\u0250-\u02AFˈˌːˑ])[A-Za-zæøðħŋœβθχ\u0250-\u02AFˈˌːˑ\u0300-\u036F.]{1,64}\//gu;
const PATH_PATTERN = new RegExp(`${BEFORE}(?:[A-Za-z]:)?(?:~|\\.{1,2})?[\\/\\\\]?[\\w.@+-]+(?:[\\/\\\\][\\w.@+-]+)+[\\/\\\\]?${AFTER}`, 'yu');
const PATH_CANDIDATE_PATTERN = new RegExp(`${BEFORE}(?:[A-Za-z]:)?(?:~|\\.{1,2})?[\\/\\\\]?[\\w.@+-]+(?:[\\/\\\\][\\w.@+-]+)*[\\/\\\\]?`, 'gu');
const FILE_EXTENSION_SUFFIX_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})[\\\\/]?$`, 'iu');
// 扩展名要求小写，避免 Let.Go 等首字母大写正文被误判为 .go 文件名。
const FILE_NAME_PATTERN = new RegExp(`${BEFORE}\\.?[\\w-]+(?:\\.[\\w-]+)*\\.(?:${FILE_EXTENSIONS})${AFTER}`, 'yu');
const FILE_CANDIDATE_PATTERN = new RegExp(`${BEFORE}\\.?[\\w-]+(?:\\.[\\w-]+)*`, 'gu');
const UUID_PATTERN = new RegExp(`${BEFORE}[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}${AFTER}`, 'giu');
// 提交哈希必须同时含数字和字母，避免 decade、abcdefa 等普通或伪造单词被当作标识符。
const HASH_PATTERN = new RegExp(`${BEFORE}(?=[\\da-f]*\\d)(?=[\\da-f]*[a-f])[\\da-f]{7,64}${AFTER}`, 'giu');
const VERSION_PATTERN = new RegExp(`${BEFORE}v?\\d+(?:\\.\\d+){1,3}(?:-[\\w.]+)?(?:\\+[\\w.]+)?${AFTER}`, 'giu');
// 裸函数调用要求小写/下划线/美元开头或内部含大写/下划线/数字，避免 Hello(world)、Save(changes) 被当代码遮蔽。
const MEMBER_ACCESS_PATTERN = new RegExp(
    `${BEFORE}(?:[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*){2,}(?:\\([^()\\s]{0,40}\\))?|[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)+\\([^()\\s]{0,40}\\)|(?:[a-z_$][\\w$]*|[A-Z][a-z]*[A-Z_\\d$][\\w$]*)\\([^()\\s]{0,40}\\))`,
    'gu',
);
const SNAKE_CASE_PATTERN = new RegExp(`${BEFORE}[A-Za-z]+(?:_[A-Za-z\\d]+)+${AFTER}`, 'gu');
// 长选项限定至多三段并拒绝日常英文词，单短横选项拒绝首字母大写英文普通词（如 -Welcome、-Help）。
const CLI_FLAG_PATTERN = new RegExp(
    `(?<![${LATIN_WORD_CHARACTER}-])(?:--(?!(?:[\\w]+-){0,2}(?:please|translate|click|sentence)(?![\\w]))[A-Za-z][\\w]*(?:-[\\w]+){0,2}|-(?!(?:[A-Z][a-z]{4,}|Help|Save|Stop|Open|Exit|Fail|Free|Sale|Back|Next|Wait|More|Note|Read|Copy|Send|View|Show|Hide|Home|Page)(?![\\w]))(?!(?:[\\w]+-){0,2}(?:please|translate|click|sentence)(?![\\w]))[A-Za-z][\\w]*(?:-[\\w]+){0,2})(?![\\w-])`,
    'gu',
);
const PLACEHOLDER_PATTERN = /\{\{?\s*[\w.$-]+\s*\}?\}|\$\{[^}\s]{1,40}\}|<\/?[A-Za-z][\w-]*(?:\s[^<>]{0,80})?>/gu;
const ALPHANUMERIC_PATTERN = new RegExp(`${BEFORE}[A-Za-z\\d]+(?:[-_.][A-Za-z\\d]+)*${AFTER}`, 'gu');
// 字母数字混合编号须同时含字母与数字，但排除含常见英文正文词的三段及以上小写连字符短语（如 please-click-here-1）。
const VALID_ALPHANUMERIC_TOKEN = /^(?=.*\d)(?=.*[A-Za-z])(?!(?=(?:[a-z\d]+-){2,}[a-z\d]+$)(?:[a-z\d]+-)*(?:please|click|translate|welcome|hello)(?:-|$))/u;
// 至少三个全大写词（含词内撇号如 DON'T/I'M、单字母 A/I 及前导全大写冒号标签如 WARNING:/ACTION REQUIRED:），避免把 A B C 或双缩写当作句子。
const CAPS_LONG_WORD = "[A-Z](?:[A-Z]+(?:['’][A-Z]+)?|['’][A-Z]+)";
const CAPS_WORD = `(?:${CAPS_LONG_WORD}|[AI])`;
const CAPS_COLON_PREFIX = `(?:${CAPS_LONG_WORD}(?:[ \\t]+${CAPS_LONG_WORD})?:[ \\t]+)?`;
const UPPERCASE_PHRASE_PATTERN = new RegExp(
    `${BEFORE}${CAPS_COLON_PREFIX}(?:${CAPS_LONG_WORD}[ \\t]+(?:${CAPS_LONG_WORD}[ \\t]+${CAPS_WORD}|[AI][ \\t]+${CAPS_LONG_WORD})|[AI][ \\t]+${CAPS_LONG_WORD}[ \\t]+(?:[AI][ \\t]+)?${CAPS_LONG_WORD})(?:[ \\t]+${CAPS_WORD})*(?![${LATIN_WORD_CHARACTER}]|['’][a-z])`,
    'gu',
);

const MAX_VERSIONED_NAME_LENGTH = 48;
// 共享功能词、状态/正文头词与小写计量词清单：保持模块零外部依赖，同时避免 Error 500、Warning 2、to v2.3.1 或 version 1.2 被当作产品版本名遮蔽。
const VERSION_FUNCTION_HEADS = 'the|is|in|at|to|of|on|or|by|as|an|if|it|we|he|be|do|no|so|up|for|and|not|are|was|has|had|can|but|you|all|any|her|his|our|out|who|how|why|may|per|via|from|with|that|this|into|over|than|then|when|will|have|been|were|they|them|some|more|most|only|very|just|also|after|under|about|since|until|while|where|which|there|their|these|those|would|could|should';
const VERSION_PROSE_HEADS = 'error|warning|notice|alert|status|code|line|step|part|item|level|stage|phase|attempt|retry|exit|return|result';
const VERSION_UNIT_HEADS = 'version|release|chapter|section|page|grade|tier|score|ratio|rate|size|time|year|month|day|hour|plus|minus';
const LOWERCASE_VERSION_EXCLUDED_HEADS = `${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}|${VERSION_UNIT_HEADS}`;
const TITLE_VERSION_EXCLUDED_HEADS = `${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}`.replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
const UPPER_VERSION_EXCLUDED_HEADS = VERSION_PROSE_HEADS.toUpperCase();
const VERSION_SUFFIX_EXCLUDED_WORDS = new Set(
    `${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}|failed|broken|please|found|ok|here|now|today`.split('|'),
);
// 名称主体：缩写/内部大写（GPT、OpenAI、iOS）或排除常见功能词/状态词后的首字母大写单词（Claude、Qwen）。
// 沿用名称总长上限限制每段扫描；否则无版本的超长大写词会在重叠字母组间反复回溯。
const NAME_HEAD = `(?:(?!(?:${UPPER_VERSION_EXCLUDED_HEADS})[-_ ]?v?\\d)[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|[a-z]{1,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|(?!(?:${TITLE_VERSION_EXCLUDED_HEADS})[-_ ]?v?\\d)[A-Z][a-z]{1,15})`;
// 名称前可有一个缩写或内部大写的厂商名（OpenAI GPT-6），普通首字母大写词不作前缀，避免吞掉句首正文。
const NAME_PREFIX = `(?:(?:[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|[a-z]{1,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}) )?`;
// 小写名称仅接点分版本号（claude 3.5、gemini 2.5），并排除常见英文功能词、状态词与通用计量词。
const VERSIONED_NAME_PATTERN = new RegExp(
    `${BEFORE}(?:${NAME_PREFIX}${NAME_HEAD}[-_ ]?v?\\d+(?:\\.\\d+)*[a-z]?|(?!(?:${LOWERCASE_VERSION_EXCLUDED_HEADS})[-_ ])[a-z]{2,15}[-_ ]v?\\d+\\.\\d+(?:\\.\\d+)*[a-z]?)${AFTER}`,
    'gu',
);

const SCAN_NON_ASCII = 1;
const SCAN_ASCII_LETTER = 1 << 1;
const SCAN_UPPER = 1 << 2;
const SCAN_DIGIT = 1 << 3;
const SCAN_DOT = 1 << 4;
const SCAN_SLASH = 1 << 5;
const SCAN_BACKSLASH = 1 << 6;
const SCAN_AT = 1 << 7;
const SCAN_BACKTICK = 1 << 8;
const SCAN_BRACKET = 1 << 9;
const SCAN_HASH = 1 << 10;
const SCAN_EQUAL = 1 << 11;
const SCAN_DASH = 1 << 12;
const SCAN_UNDERSCORE = 1 << 13;
const SCAN_PAREN = 1 << 14;
const SCAN_COLON = 1 << 15;
const SCAN_TRIGGER_MASK = SCAN_DOT | SCAN_SLASH | SCAN_BACKSLASH | SCAN_AT | SCAN_BACKTICK | SCAN_BRACKET
    | SCAN_HASH | SCAN_EQUAL | SCAN_DASH | SCAN_UNDERSCORE | SCAN_PAREN | SCAN_COLON;

const ASCII_SCAN_FLAGS = new Uint16Array(128);
for (let code = 0x41; code <= 0x5A; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_ASCII_LETTER | SCAN_UPPER;
for (let code = 0x61; code <= 0x7A; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_ASCII_LETTER;
for (let code = 0x30; code <= 0x39; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_DIGIT;
for (const [character, flag] of [
    ['.', SCAN_DOT], ['/', SCAN_SLASH], ['\\', SCAN_BACKSLASH], ['@', SCAN_AT], ['`', SCAN_BACKTICK],
    ['{', SCAN_BRACKET], ['<', SCAN_BRACKET], ['#', SCAN_HASH], ['=', SCAN_EQUAL], ['-', SCAN_DASH],
    ['_', SCAN_UNDERSCORE], ['(', SCAN_PAREN], [':', SCAN_COLON],
] as const) ASCII_SCAN_FLAGS[character.charCodeAt(0)] = flag;

function scanTechnicalFlags(value: string): number {
    let flags = 0;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        flags |= code < 128 ? ASCII_SCAN_FLAGS[code]! : SCAN_NON_ASCII;
    }
    return flags;
}
const VARIANT_WORDS = new Set([
    'mini', 'nano', 'micro', 'pro', 'max', 'plus', 'ultra', 'turbo', 'lite', 'flash', 'instruct', 'chat',
    'preview', 'base', 'large', 'small', 'medium', 'xl', 'xxl', 'air', 'ti', 'se', 'beta', 'alpha', 'rc', 'lts',
]);

/** 产品/模型名称中的通用变体词，仅由名称语境调用；单独的 Plus/Chat 仍可属于外语正文。 */
export function isNameVariantWord(word: string): boolean {
    return VARIANT_WORDS.has(word.toLowerCase());
}

const FORMAT_WORDS = new Set([
    'pdf', 'epub', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'html', 'htm', 'txt', 'markdown', 'md', 'srt',
    'vtt', 'ass', 'ssa', 'lrc', 'json', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'rtf', 'odt', 'mobi', 'azw3', 'png',
    'jpg', 'jpeg', 'gif', 'svg', 'webp', 'mp3', 'mp4', 'wav', 'zip',
]);
// 小写技术词在中日韩及其他非 Latin 正文中通常作为术语保留；只收录通用缩写，不收录产品或样例名称。
const TECHNICAL_WORDS = new Set([
    'ai', 'api', 'app', 'bug', 'cpu', 'css', 'dns', 'dom', 'git', 'gpu', 'http', 'https', 'id', 'ip', 'js', 'llm',
    'npm', 'ok', 'os', 'pc', 'pnpm', 'sdk', 'sql', 'ssh', 'ts', 'ui', 'url', 'usb', 'ux', 'vpn', 'wifi', 'yarn',
]);
const MAX_ACRONYM_LENGTH = 10;
const MAX_MIXED_CASE_NAME_LENGTH = 24;
// 常用 DOM 标签在行内代码中是标准标识符；不能把所有裸词都当代码遮蔽。
const INLINE_DOM_IDENTIFIERS = new Set(['code', 'pre', 'span', 'div', 'body', 'head', 'style', 'script', 'html']);

/** 已有通用技术缩写词集的证据，不按大写字形猜测任意缩写，也不维护品牌名单。 */
export function isTechnicalAbbreviation(word: string): boolean {
    return TECHNICAL_WORDS.has(word.toLowerCase());
}

/** 反引号不能证明代码：只接纳完整标识符、版本号、声明/赋值、字面量、调用、运算表达式和带参数的技术命令。 */
function isStructuredInlineCode(token: string): boolean {
    const content = token.slice(1, -1).trim();
    if (!/\p{L}/u.test(content)) return true;
    if (/^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[A-Za-z]+(?:_[A-Za-z\d]+)+|v?\d+(?:\.\d+){1,3}(?:-[A-Za-z\d.-]+)?)$/u.test(content)
        || isMixedCaseName(content) || isTechnicalAbbreviation(content) || INLINE_DOM_IDENTIFIERS.has(content)) return true;
    if (/^(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*[:=])/u.test(content)
        || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*(?:[+*/%-]?=)(?!=)/u.test(content)) return true;
    if (/^(?:\{[^]*\}|\[[^]*\]|<\/?[A-Za-z][^<>]*>)$/u.test(content)) return true;
    if (/^(?:(?:await|return|yield|new)\s+)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([^]*\);?$/u.test(content)) return true;
    if (/^[\w$.]+(?:\s*[<>+*/%&|!=-]{1,3}\s*[\w$.]+)+;?$/u.test(content)) return true;
    const firstWord = /^[A-Za-z]+/u.exec(content)?.[0];
    return firstWord !== undefined && isTechnicalAbbreviation(firstWord) && /(?:^|\s)--?[A-Za-z]/u.test(content);
}

interface MarkdownDestination {
    start: number;
    end: number;
    bounded: boolean;
}

/**
 * 这里只确定 ]( 后目标 token 的结束，不解释或渲染 Markdown。空白和尖括号已是 URL 边界，
 * 裸目标中的括号须配对，反斜杠后的字符不参与配对；到文本末尾仍未结束时保留其证据。
 * 即使标签本身不完整，限制遮蔽仍比吞掉后续正文保守。目标内不再重找起点，保证线性扫描。
 */
function markdownDestinations(text: string): MarkdownDestination[] {
    const destinations: MarkdownDestination[] = [];
    for (let index = text.indexOf(']('); index !== -1; index = text.indexOf('](', index)) {
        let start = index + 2;
        while (start < text.length && /\s/u.test(text[start]!)) start += 1;
        let depth = 0;
        let cursor = start;
        for (; cursor < text.length; cursor += 1) {
            const character = text[cursor]!;
            if (character === '\\') { cursor += 1; continue; }
            if (/\s/u.test(character) || character === '<' || character === '>') break;
            if (character === '(') depth += 1;
            else if (character === ')') {
                if (depth === 0) break;
                depth -= 1;
            }
        }
        destinations.push({start, end: Math.min(cursor, text.length), bounded: cursor < text.length});
        index = cursor;
    }
    return destinations;
}

/** 同一最大合法前缀内，后续起点的必要后缀相同；只在候选起点匹配，失败后跳过整段而不重复回溯。 */
function maskCandidateTokens(text: string, candidates: RegExp, pattern: RegExp, accept: (token: string) => boolean, nestedCandidate?: RegExp): {text: string; count: number} {
    let output = '';
    let lastIndex = 0;
    let count = 0;
    const destinations = pattern === URL_PATTERN || pattern === DOMAIN_PATTERN ? markdownDestinations(text) : [];
    let destinationIndex = 0;
    candidates.lastIndex = 0;
    let candidate: RegExpExecArray | null;
    while ((candidate = candidates.exec(text)) !== null) {
        while (destinationIndex < destinations.length && destinations[destinationIndex]!.end <= candidate.index) destinationIndex += 1;
        const destination = destinations[destinationIndex];
        const inDestination = destination && candidate.index >= destination.start;
        if (inDestination && !destination.bounded) {
            candidates.lastIndex = destination.end;
            continue;
        }
        // 正则执行前限制输入，避免连续链接让贪婪 URL 先扫描后续全文、再截断而反复重扫。
        // 保留候选前一个字符供边界断言使用，匹配索引随后映回原字符串。
        const offset = inDestination ? candidate.index - 1 : 0;
        const input = inDestination ? text.slice(offset, destination.end) : text;
        pattern.lastIndex = candidate.index - offset;
        let match = pattern.exec(input);
        if (!match && nestedCandidate) {
            const nested = nestedCandidate.exec(candidate[0]);
            if (nested) {
                pattern.lastIndex = candidate.index + nested.index - offset;
                match = pattern.exec(input);
            }
        }
        if (!match) continue;
        match.index += offset;
        // 接纳回调拒绝时仍消费匹配范围，与原 replace 回调保留 token 后的全局扫描行为相同。
        candidates.lastIndex = match.index + match[0].length;
        if (!accept(match[0])) continue;
        output += `${text.slice(lastIndex, match.index)} `;
        lastIndex = match.index + match[0].length;
        // 域名可继续消费路径；也可能只匹配链中的一个后缀，余下部分仍沿用原有全局匹配顺序。
        candidates.lastIndex = lastIndex;
        count += 1;
    }
    return {text: output + text.slice(lastIndex), count};
}

/** 有界名称正则不能漏掉原本会被整体拒绝的超长厂商前缀，避免把内层名称改计为一个名称。 */
function hasOversizedNamePrefix(text: string, start: number, length: number): boolean {
    if (text[start - 1] !== ' ') return false;
    const end = start - 1;
    let cursor = end;
    while (cursor > 0 && /[A-Za-z]/u.test(text[cursor - 1]!)) cursor -= 1;
    if (end - cursor + 1 + length <= MAX_VERSIONED_NAME_LENGTH) return false;
    if (cursor > 0 && LATIN_WORD_CHARACTER_PATTERN.test(text[cursor - 1]!)) return false;
    // 原前缀语法是 ASCII 字母组成且首字母之后至少一次大写；普通首字母大写词不算前缀。
    return /[A-Z]/u.test(text.slice(cursor + 1, end));
}

/** 在带版本名称之后吸收规模（70B）、通用变体词（mini/Pro）和至多一个首字母大写后缀（Sol、Sonnet）。 */
function extendVersionedName(text: string, start: number, end: number): number {
    let cursor = end;
    let capitalizedSuffixes = 0;
    for (let taken = 0; taken < 3; taken += 1) {
        const match = /^[-_ ](\d+(?:\.\d+)?[A-Za-z]?|[A-Za-z]+)/u.exec(text.slice(cursor, cursor + MAX_VERSIONED_NAME_LENGTH));
        if (!match) break;
        const token = match[1]!;
        const next = text[cursor + match[0].length];
        if (next !== undefined && LATIN_WORD_CHARACTER_PATTERN.test(next)) break;
        const isSize = /^\d+(?:\.\d+)?[BKMTbkmt]$/u.test(token);
        const isVariant = isNameVariantWord(token);
        const isCapitalized = /^[A-Z][a-z]{1,15}$/u.test(token) && !VERSION_SUFFIX_EXCLUDED_WORDS.has(token.toLowerCase());
        if (!isSize && !isVariant && !(isCapitalized && capitalizedSuffixes === 0)) break;
        if (isCapitalized && !isVariant) capitalizedSuffixes += 1;
        if (cursor + match[0].length - start > MAX_VERSIONED_NAME_LENGTH) break;
        cursor += match[0].length;
    }
    return cursor;
}

function maskVersionedNames(text: string): {text: string; count: number} {
    let count = 0;
    let output = '';
    let lastIndex = 0;
    for (const match of text.matchAll(VERSIONED_NAME_PATTERN)) {
        const start = match.index;
        if (start < lastIndex) continue;
        if (hasOversizedNamePrefix(text, start, match[0].length)) continue;
        const end = extendVersionedName(text, start, start + match[0].length);
        if (end - start > MAX_VERSIONED_NAME_LENGTH) continue;
        output += `${text.slice(lastIndex, start)} `;
        lastIndex = end;
        count += 1;
    }
    return {text: output + text.slice(lastIndex), count};
}

/**
 * 生成识别副本。顺序从结构最强到最弱：先吃掉 URL/路径，再处理名称与编号，防止 URL 中的
 * 版本片段或路径中的文件名被拆成零散字母。副本只用于统计与字符集判断。
 */
export function createLanguageDetectionCopy(value: string): LanguageDetectionCopy {
    const flags = scanTechnicalFlags(value);
    let text = flags & SCAN_NON_ASCII ? value.normalize('NFC') : value;
    if (!(flags & (SCAN_ASCII_LETTER | SCAN_DIGIT | SCAN_TRIGGER_MASK))) {
        return {text, identifiers: 0, versionedNames: 0};
    }

    let identifiers = 0;
    const mask = (input: string, pattern: RegExp, accept: (token: string) => boolean = () => true, candidates?: RegExp, nestedCandidate?: RegExp): string => {
        if (candidates) {
            const masked = maskCandidateTokens(input, candidates, pattern, accept, nestedCandidate);
            identifiers += masked.count;
            return masked.text;
        }
        return input.replace(pattern, (token) => {
            if (!accept(token)) return token;
            identifiers += 1;
            return ' ';
        });
    };

    const hasDigitLetter = (flags & (SCAN_DIGIT | SCAN_ASCII_LETTER)) === (SCAN_DIGIT | SCAN_ASCII_LETTER);
    const hasDotLetter = (flags & (SCAN_DOT | SCAN_ASCII_LETTER)) === (SCAN_DOT | SCAN_ASCII_LETTER);
    // 避免在长普通词/点号串上从每个位置尝试带可变长前缀的正则；先按预扫描位掩码和必需结构门控。
    if (((flags & (SCAN_COLON | SCAN_SLASH)) === (SCAN_COLON | SCAN_SLASH) && text.includes('://'))
        || (hasDotLetter && /www\./iu.test(text))) {
        text = mask(text, URL_PATTERN, undefined, URL_CANDIDATE_PATTERN, URL_NESTED_CANDIDATE_PATTERN);
    }
    if ((flags & (SCAN_AT | SCAN_DOT)) === (SCAN_AT | SCAN_DOT) && EMAIL_DOMAIN_PATTERN.test(text)) {
        text = mask(text, EMAIL_PATTERN, undefined, EMAIL_CANDIDATE_PATTERN);
    }
    if (hasDotLetter && DOMAIN_SUFFIX_PATTERN.test(text)) text = mask(text, DOMAIN_PATTERN, undefined, DOMAIN_CANDIDATE_PATTERN);
    if ((flags & SCAN_AT) && text.includes('@')) text = mask(text, MENTION_PATTERN);
    // 反引号只是网页样式，不能证明其中不是自然语言。只有明确代码结构才遮蔽整段；
    // 英文操作提示等自然短句保留正文证据，由统一识别流程决定是否需要翻译。
    if (flags & SCAN_BACKTICK) text = mask(text, INLINE_CODE_PATTERN, isStructuredInlineCode);
    if (flags & SCAN_BRACKET) text = mask(text, PLACEHOLDER_PATTERN);
    if ((flags & (SCAN_SLASH | SCAN_HASH | SCAN_DIGIT)) === (SCAN_SLASH | SCAN_HASH | SCAN_DIGIT)) {
        text = mask(text, REPOSITORY_REFERENCE_PATTERN, undefined, REPOSITORY_CANDIDATE_PATTERN);
    }
    if (flags & SCAN_EQUAL) text = mask(text, PARAMETER_ASSIGNMENT_PATTERN, undefined, ASSIGNMENT_CANDIDATE_PATTERN);
    if (hasDigitLetter) text = mask(text, MEASUREMENT_PATTERN);
    if ((flags & (SCAN_SLASH | SCAN_NON_ASCII)) === (SCAN_SLASH | SCAN_NON_ASCII)) {
        text = text.replace(CHINESE_PRONUNCIATION_PATTERN, (_annotation, prefix: string) => {
            identifiers += 1;
            return `${prefix} `;
        });
    }
    // 单个分隔符的 ASS/SSA、and/or 仍按词处理；至少两级、以根/相对路径开头或末段带扩展名才是路径。
    if ((flags & (SCAN_SLASH | SCAN_BACKSLASH)) && /[\\/][\w.@+-]/u.test(text)) {
        text = mask(text, PATH_PATTERN, (token) => /[\\/].*[\\/]/u.test(token)
            || /^(?:[A-Za-z]:|~|\.{1,2})?[\\/]/u.test(token)
            || /\d/u.test(token)
            || FILE_EXTENSION_SUFFIX_PATTERN.test(token), PATH_CANDIDATE_PATTERN);
    }
    if (hasDotLetter && FILE_SUFFIX_PATTERN.test(text)) text = mask(text, FILE_NAME_PATTERN, undefined, FILE_CANDIDATE_PATTERN);
    if (flags & SCAN_DASH) text = mask(text, UUID_PATTERN);
    if (hasDigitLetter) text = mask(text, HASH_PATTERN);
    // 带版本名称必须先于裸版本号处理，否则 Claude 3.5 Sonnet 会被拆成孤立的名称和后缀。
    const versioned = hasDigitLetter ? maskVersionedNames(text) : {text, count: 0};
    text = versioned.text;
    if ((flags & (SCAN_DIGIT | SCAN_DOT)) === (SCAN_DIGIT | SCAN_DOT)) text = mask(text, VERSION_PATTERN);
    if (flags & (SCAN_DOT | SCAN_PAREN)) text = mask(text, MEMBER_ACCESS_PATTERN);
    if ((flags & (SCAN_UNDERSCORE | SCAN_ASCII_LETTER)) === (SCAN_UNDERSCORE | SCAN_ASCII_LETTER)) text = mask(text, SNAKE_CASE_PATTERN);
    if ((flags & (SCAN_DASH | SCAN_ASCII_LETTER)) === (SCAN_DASH | SCAN_ASCII_LETTER)) text = mask(text, CLI_FLAG_PATTERN);
    if (hasDigitLetter) text = mask(text, ALPHANUMERIC_PATTERN, (token) => VALID_ALPHANUMERIC_TOKEN.test(token));
    // 三个及以上连续全大写词是被大写的句子（ERROR PLEASE RETRY），不能逐个当缩写保留。
    if (flags & SCAN_UPPER) text = text.replace(UPPERCASE_PHRASE_PATTERN, (phrase) => phrase.toLowerCase());
    return {text, identifiers, versionedNames: versioned.count};
}

export function isAcronymWord(word: string): boolean {
    return word.length - (word.endsWith('s') ? 1 : 0) <= MAX_ACRONYM_LENGTH && /^[A-Z]{2,}s?$/u.test(word);
}

export function isMixedCaseName(word: string): boolean {
    return word.length <= MAX_MIXED_CASE_NAME_LENGTH
        && /^(?:[A-Z][a-z]*[A-Z][A-Za-z]*|[a-z]+[A-Z][A-Za-z]*)$/u.test(word)
        && !/^[A-Z]+s?$/u.test(word);
}

/**
 * 非 Latin 正文中的 Latin 词角色。名称按一个词计权，格式名不计权，单字母（A 股、Plan B 中的 B）计 1；
 * 普通小写词、首字母大写的普通词及超长缩写都视为正文，使夹带的外语句子保留翻译机会。
 */
export function classifyEmbeddedLatinWord(word: string): {role: EmbeddedLatinWordRole; weight: number} {
    const lower = word.toLowerCase();
    if (FORMAT_WORDS.has(lower)) return {role: 'format', weight: 0};
    if (/^[A-Za-z]$/u.test(word)) return {role: 'letter', weight: 1};
    if (isAcronymWord(word) || isMixedCaseName(word)) return {role: 'name', weight: 2};
    if (word === lower && TECHNICAL_WORDS.has(lower)) return {role: 'name', weight: 2};
    return {role: 'prose', weight: 0};
}
