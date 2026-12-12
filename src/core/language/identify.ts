/**
 * @file src/core/language/identify.ts
 *
 * 文件职责：对一段待翻译文本给出与目标语言无关的语言识别结论，是全文、悬浮、标题、划词和共享翻译客户端同目标跳过判断的统一纯文本证据来源。
 * 主要内容：规范空白后生成技术标识符遮蔽副本并按文字切词；纯非 Latin 文本与纯 Latin 文本走零冗余快路径，单次计算中文汉字归属与按句切分，避免重复切词与重复正则；通过统一内嵌 Latin 分类器以整块体量加同句附着识别多行帖文、标题、非引号成对包装、表情邻接、顿号/斜杠枚举、标签/股票代码、产品变体后缀、单全大写缩写、双词全大写硬件名及已确认中日韩正文中的一至二词小写术语（含单大写字母代号尾词），同时优先保护外语句子、功能词、引文与元语言提示；中日韩使用假名/谚文/汉字规则并检查中文反证；统计文字直接复用既有切词偏移与快速功能词领先检查完成逐句异语反证；结果以规范文本为键做有界 LRU 缓存并保留最近一次精确命中快路径；hasStandaloneLatinProse 以功能词、句末标点与大小写词序判断中文段落是否夹有独立英文句子，供中文目标的段落预检决定是否送翻。
 * 模块边界：本文件属于 core 纯算法，不比较目标语言、不读取配置或页面 lang、不修改原文与 DOM；配置语言匹配和各功能入口语义由 detect.ts 负责。
 * 判断限制：短中文标题依赖双侧汉字，中文中的并列工具名和括号术语依赖对应的并列或互注结构；外语角色与元语言反证在有界同子句内生效；未覆盖角色标记的非中日韩文字保留多词普通 TitleCase 保守策略；不含同句本族正文附着的独立外语行和引文一律保留翻译。
 */

import {classifyChineseHan, hasSimplifiedChineseEvidence, hasTraditionalChineseEvidence} from './chineseText';
import {SCRIPT_UNIQUE_LANGUAGES, hasScriptUniqueVeto, segmentScriptWords, type ScriptWord, type WritingScript} from './scripts';
import {assessStatisticalLanguage, findFastFunctionWordLeader} from './statistical';
import {
    classifyEmbeddedLatinWord,
    createLanguageDetectionCopy,
    isAcronymWord,
    isMixedCaseName,
    isNameVariantWord,
    isTechnicalAbbreviation,
} from './technicalTokens';
import {ENGLISH_FUNCTION_WORDS, FUNCTION_WORDS, isLatinFunctionWord, type StatisticalScript} from './lexicon';

export type LanguageIdentificationStatus = 'empty' | 'identified' | 'unknown' | 'mixed';

export interface LanguageIdentification {
    status: LanguageIdentificationStatus;
    /** 可信归属的规范语言代码；简繁字形相同的中文同时属于 zh-Hans 与 zh-Hant。 */
    languages: readonly string[];
    /** 不可信时的最佳猜测，仅供选择朗读音色或模型语言等非跳过用途。 */
    bestGuess?: string;
    method?: 'script' | 'chinese' | 'japanese' | 'korean' | 'statistical' | 'lexical-only';
}

const STATISTICAL_SCRIPTS = new Set<WritingScript>(['Latin', 'Cyrillic', 'Arabic', 'Devanagari']);
const CJK_SCRIPTS = new Set<WritingScript>(['Han', 'Kana', 'Hangul']);
const IDENTIFICATION_CACHE_LIMIT = 512;
const CACHEABLE_TEXT_LENGTH = 4096;
const MIXED_SENTENCE_MIN_WORDS = 3;
const MIXED_SENTENCE_MIN_LETTERS = 12;
/** 现代韩文汉字通常是 1–6 字名词，连续 8 个及以上汉字按中文句子处理。 */
const KOREAN_MAX_HANJA_RUN = 8;
const NATIVE_NAME_MIN_LETTERS = 8;
// 句末标点覆盖 Latin/CJK、阿拉伯文（؟ ؛ ۔）、印度诸文字（। ॥）、希腊文问号及亚美尼亚、缅甸、高棉、吉兹文句号。
const SENTENCE_BOUNDARY_GAP = /[.!?。！？;；:：\u061F\u061B\u06D4\u0964\u0965\u037E\u0589\u104B\u17D4\u1362\n]/u;
const NATIVE_SENTENCE_BOUNDARY = /[.!?。！？\n\u061F\u06D4\u0964\u0965\u0589\u104B\u17D4\u1362]/u;
const FOREIGN_CONTEXT_CLAUSE_BOUNDARY = /[,.!?。！？;；，\n\u061F\u061B\u06D4\u0964\u0965\u037E\u0589\u104B\u17D4\u1362]/u;
const TECHNICAL_CLAUSE_BOUNDARY = /[,.!?。！？;；:：，\n]/u;

// 中文句法中的技术角色（非品牌名单）。
const TECHNICAL_ROLE_BEFORE = /(?:降为|降為|设为|設為|设置为|設置為|切换为|切換為|级别为|級別為|提示为|提示為|生产|生產|构建|構建|运行|運行|执行|執行|安装|安裝|启用|啟用|加载|加載|导入|導入|导出|導出|兼容|适配|適配|无|無)$/u;
const TECHNICAL_ROLE_AFTER = /^(?:只|仅|僅)?(?:构建|構建|脚本|腳本|插件|扩展|擴展|浏览器|瀏覽器|模式|级别|級別|格式|版本|组件|組件|控件|缓存|緩存|配置|参数|參數|服务|服務|接口|模型|环境|環境|内核|內核|引擎|协议|協議|文件|资源|資源|平台|项目|項目|模块|模組|检测|檢測|测试|測試|校验|校驗|日志|日誌|错误|錯誤|异常|異常|提示|验证|驗證)/u;
const EXPLICIT_FOREIGN_WORD_BEFORE = /(?:翻译|翻譯|解释|解釋|意思是|译作|譯作|翻译成|翻譯成|叫作|叫做|意为|意為|读作|讀作|写作|寫作|(?:英文|外语|外語)(?:标题|標題|短语|短語|提示|句子)?(?:列表)?|单词|單詞|词语|詞語)(?:一下|为|為|是|的)?$/u;
const EXPLICIT_FOREIGN_TEXT_CONTEXT = /(?:英文|英语|英語|外文|外语|外語)[\p{Script=Han}\s]{0,16}(?:标题|標題|题目|題目|短句|短语|短語|提示|句子|单词|單詞|词语|詞語)|(?:英語|外国語|外語)[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]{0,16}(?:タイトル|題名|見出し|単語|語句|文章|表現)|(?:영어|영문|외국어)[\p{Script=Hangul}\s]{0,16}(?:제목|문장|단어|구절|표현|안내|메시지)/u;
const EXPLICIT_FOREIGN_LABEL_BEFORE = /(?:(?:英文|英语|英語|外文|外语|外語)(?:[ \t]*(?:原文|本文|内容|內容|文本)){0,2}(?:[ \t]*(?:如下|以下|是|为|為))?|(?:英語|外国語|外語)(?:[ \t]*の?[ \t]*(?:原文|本文|内容|文章))?(?:[ \t]*(?:は[ \t]*)?(?:以下|次の(?:とおり|通り))(?:です)?)?|(?:영어|영문|외국어)(?:[ \t]*(?:원문|본문|내용))?(?:[ \t]*(?:은|는)?[ \t]*(?:다음|아래)(?:(?:과|와)[ \t]*같습니다|입니다)?)?)[ \t]*[:：]$/u;
const METALINGUISTIC_BEFORE = /(?:失败|失敗|错误|錯誤|报错|報錯)(?:信息|訊息|消息|提示)[ \t]*(?:是|为|為)?[ \t]*[:：]?$/u;
const METALINGUISTIC_AFTER = /^(?:的(?:含义|含義|意思|读音|讀音|发音|發音|拼写|拼寫|原文)|(?:这个|這個|该|該)?(?:词|詞|单词|單詞|短语|短語)?(?:仍|依然|仍然|还|還)?需要(?:完整)?(?:翻译|翻譯|解释|解釋)|(?:和|与|與|或|及)?其他(?:外语|外語|英文)(?:词|詞|短语|短語|内容|內容)|(?:是|为|為)[一两二三四五六七八九十几幾]?(?:个|個|句)?(?:英文|英语|英語|外文|外语|外語)(?:陈述|陳述|口号|口號|提示|标题|標題|短语|短語|词|詞))/u;
const CHINESE_FOREIGN_REFERENCE = /^(?:这|這|这些|這些|它|它们|它們|此|以上|上面|前述|原文|文本)?(?:都|均|全|全部|也)?(?:是|为|為|属于|屬於)$/u;
const JAPANESE_FOREIGN_REFERENCE = /^(?:は|が)(?:含まれ)?(?:すべて|全て|いずれも|どちらも|全部)?$/u;
const KOREAN_FOREIGN_REFERENCE = /^(?:은|는|이|가)(?:포함되어)?(?:모두|전부|각각)?$/u;
const SHORT_UI_NAME_BEFORE = /^(?:继续使用|繼續使用|通过|通過|透过|透過|用|使用|绑定|綁定)$/u;
const SHORT_UI_NAME_AFTER = /^(?:继续操作|繼續操作|登录|登入|账号|帳號)?$/u;
const SHORT_TECHNICAL_ACTION = /^(?:请|請)?(?:[选選][择擇]|使用|[启啟]用|[关關][闭閉]|[开開][启啟]|安[装裝]|配置|[设設](?:置|定)|[连連]接|复制|複製)$/u;
const SHORT_TECHNICAL_LABEL = /^(?:[设設](?:置|定)|配置|[连連]接|[启啟]用|安[装裝]|[上下][载載])(?:成功|完成|失[败敗]|中)?$/u;
const CHINESE_TECHNICAL_CONTEXT = /(?:连接|連接|持槽|排队|排隊|阻塞|互锁|互鎖|挡住|擋住|重试|重試|并发|併發|同桶|峰值|元数据|元資料|只传|只傳|传递|傳遞|查询|查詢|字段|欄位|参数|參數|变量|變量|集合|状态|狀態|分支|调用|呼叫|入口|响应|回應|缓存|緩存|配置|用例|回归|回歸|所有权|所有權|计数|計數|计一次|計一次|恢复|恢復|安装|安裝|运行|運行|执行|執行|构建|構建|测试|測試|调度|調度|处理链|處理鏈|释放|釋放|占位|按实际选择|按實際選擇|字节|位元組|标准方案|標準方案|产物|產物|异步|異步|语法|語法|线程|線程|协程|協程|队列|佇列|超时|超時|切换|切換|主题|主題|模式|界面|端口|日志|日誌|报错|報錯|异常|異常|回调|回調|定时|定時|合并|合併|主干|主幹|拉取|仓库|倉庫|提交|校验|校驗|节流|節流|渲染|接口|代理|文件|列表|按钮|按鈕|页面|頁面|浏览器|瀏覽器|设备|設備|组件|組件|插件|扩展|擴展|打包|部署|版本|修复|修復|代码|代碼|前端|后端|後端|性能|优化|優化|项目|項目|开发|開發|打开|打開|关闭|關閉|启动|啟動|更新|加载|加載|系统|系統|设置|設置|支持|开启|開啟|请求|請求|排查|重构|重構|发布|發布|升级|升級|评审|評審|特性|内存|內存)/u;
const CHINESE_CODE_CONTEXT = /(?:字段|欄位|参数|參數|变量|變量|元数据|元資料|调用|呼叫|缓存|緩存|并发|併發|调度|調度|处理链|處理鏈|持槽|阻塞|互锁|互鎖|安装|安裝|回归|回歸)/u;
const CAPITALIZED_FIELD_CONTEXT = /^(?:字段|欄位|参数|參數|变量|變量|集合|状态|狀態)/u;

const NAME_WORD_GAP = /^[ \t/、-]+$/u;
const TECHNICAL_EXPRESSION_GAP = /^[ \t/、+→&|!-]+$/u;
const TECHNICAL_ATOM_CONNECTION = /(?:\uFFFC[ \t]*[/、→]|[/、→][ \t]*\uFFFC)/u;
const TECHNICAL_ATOM_PREFIX = /(?:\uFFFC[ \t]*[/、→][ \t]*)+$/u;
const TECHNICAL_ATOM_SUFFIX = /^(?:[ \t]*[/、→][ \t]*\uFFFC)+/u;
const QUOTE_BEFORE = /["'“‘「『]$/u;
const QUOTE_AFTER = /^["'”’」』]/u;
const ADJACENT_BEFORE_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
const ADJACENT_AFTER_GAP = /^\+?[ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
const CLAUSE_BEFORE_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*[,，:：、/][ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
const CLAUSE_AFTER_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*[,，;；：][ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
const TITLE_WORD_PATTERN = /^[A-Z][a-z]{1,23}(?:['’]s)?$/u;
const LOWER_TERM_PATTERN = /^[a-z]{2,20}$/u;
const GLOSS_NAME_PATTERN = /^[A-Z][a-z]{1,23}(?:-[A-Z][a-z]{1,23})?(?:[ \t]+[A-Z][a-z]{1,23}(?:-[A-Z][a-z]{1,23})?){0,2}$/u;
const CHINESE_GLOSS_AFTER = /^[ \t]*(?:（[\p{Script=Han}]{2,24}）|\([\p{Script=Han}]{2,24}\))/u;
// 名称可直接跟在命名/使用动词后，也可以跟在该动词引出的中文术语后，作为它的括注。
const CHINESE_TERM_INTRODUCTION = /(?:用|(?:[使采採选選运運利]用|[称稱][作为為]|名[为為]|叫(?:做|作)?)(?:\p{Script=Han}{2,12})?)$/u;
// 单大写字母代号尾词（如 cosplay A/、tier S、plan B），排除英文第一人称代词 I。
const SINGLE_UPPER_CODE_PATTERN = /^[A-HJ-Z]$/u;
const ASCII_TERM_PATTERN = /^[A-Za-z]{1,24}$/u;
const ABBREVIATIONS_BEFORE_DOT = new Set('e.g i.e vs dr mr mrs ms st'.split(' '));
const NON_QUOTE_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
    ['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['《', '》'], ['**', '**'], ['`', '`'],
];
const FOREIGN_PROSE_MARKERS = new Set(
    'please hello welcome goodbye thanks sorry translate click retry open restart failed crashed broken unavailable denied expired cancel delete bonjour hola hallo ciao merci danke guardar cambios welt monde'.split(' '),
);
const BOUNDARY_PROSE_MARKERS = new Set('error english unknown'.split(' '));
// 独立或双词全大写常见英文命令、否定与状态提示，不能伪装成缩写名称。
const ALL_CAPS_PROSE_VETO = new Set(
    'no not do stop now error help warning alert danger failed denied please click retry new free open close exit wait next back yes off end all bad low run buy get set try use add del five dollars feature access sale save money today big good best fast easy full only just send more less deal offer news note tips cancel delete hello thanks sorry welcome bonjour hola hallo ciao danke merci'.split(' '),
);
// 日常英文祈使/状态/问候短语动词与名词，阻止在无结构多词 TitleCase 或双词小写片段中混充品牌/技术术语。
const PROSE_IMPERATIVE_VETO = new Set(
    'run fast work well save changes big sale submit form close window reset password stay safe good morning call help eat lunch go home sleep buy fresh apples account delete cancel money today try learn watch confirm continue sign login logout follow reply share send join happy great nice awesome tomorrow yesterday evening night weekend friends family everyone bye miss love hope wish need want'.split(' '),
);
// 仅作用于“小写词 + 单大写字母代号”分支的按键/操作祈使动词，避免吞掉 press X、hold E 等提示。
const SINGLE_LETTER_CODE_HEAD_VETO = new Set(
    'press hold hit push tap cut make take see read copy paste edit view play skip check select choose enter leave start pause quit drop pick move turn put let ask pay say tell show give keep find'.split(' '),
);
const SHORT_FOREIGN_GREETINGS = new Set('bonjour merci beaucoup hallo welt guardar cambios'.split(' '));
const NON_ENGLISH_LATIN_LEXICONS = Object.entries(FUNCTION_WORDS.Latin)
    .filter(([lang]) => lang !== 'en')
    .map(([, set]) => set);

const EMPTY: LanguageIdentification = Object.freeze({status: 'empty', languages: Object.freeze([])});
const UNKNOWN: LanguageIdentification = Object.freeze({status: 'unknown', languages: Object.freeze([])});
const MIXED: LanguageIdentification = Object.freeze({status: 'mixed', languages: Object.freeze([])});

const identificationCache = new Map<string, LanguageIdentification>();
let lastCacheKey: string | undefined;
let lastCacheValue: LanguageIdentification | undefined;

interface SentenceInfo {
    startWord: number;
    endWord: number;
    startOffset: number;
    endOffset: number;
    nativeGroup: string | undefined;
    nativeLetters: number;
    hanCount: number;
    techChainCredible: boolean;
}

function writingGroup(word: ScriptWord): string {
    return CJK_SCRIPTS.has(word.script) ? 'CJK' : word.script;
}

/** 识别只关心词和句子边界：合并行内空白，保留换行作为句子边界。 */
export function normalizeLanguageEvidenceText(value: string): string {
    const length = value.length;
    if (length === 0) return '';
    // 无首尾空白、无连续空格、无换行相邻空白且无非常规空白时原样返回，避免每段执行两次全局正则。
    if (value.charCodeAt(0) > 0x20 && value.charCodeAt(length - 1) > 0x20) {
        let prevSpace = false;
        let prevNewline = false;
        let clean = true;
        for (let index = 0; index < length; index += 1) {
            const code = value.charCodeAt(index);
            if (code === 0x20) {
                if (prevSpace || prevNewline) { clean = false; break; }
                prevSpace = true;
                continue;
            }
            if (code === 0x0A) {
                if (prevSpace || prevNewline) { clean = false; break; }
                prevNewline = true;
                continue;
            }
            prevSpace = false;
            prevNewline = false;
            if (code < 0x20 || (code >= 0x80 && (code === 0xA0 || code === 0x3000 || code === 0xFEFF || (code >= 0x1680 && code <= 0x205F)))) {
                clean = false;
                break;
            }
        }
        if (clean) return value;
    }
    return value.replace(/[^\S\n]+/gu, ' ').replace(/ ?\n[\s]*/gu, '\n').trim();
}

const LATIN_RUN_PATTERN = /[\p{Script=Latin}\p{M}\p{N}\s'’.:/\-_&+;,!?()]+/gu;
const LATIN_WORD_PATTERN = /[\p{Script=Latin}\p{M}]+(?:[.'’\-][\p{Script=Latin}\p{M}\p{N}]+)*/gu;
/** 英语及常见拉丁语系正文句架依赖的功能词与助词；命令、版本、产品名与术语不依赖它们。 */
const LATIN_PROSE_STRUCTURE_WORDS = new Set(('a an the is are was were be been being to of in on at for and or but not this that these those it its as by with from into '
    + 'can will do does did have has had you your we our please if then than when what which how why '
    + 'le la les des une un est sont pour dans avec sur pas qui que mais cette '
    + 'der die das den dem ein eine und oder ist sind mit von für über nicht einer einem durch wird '
    + 'el los las una por para con del pero como más también esta este '
    + 'sono della nella questo questa untuk dengan yang adalah tidak').split(' '));
/** 常见命令行工具前缀；避免把 `npm install -g pkg` 这类技术命令误判为自然语言正文。 */
const CLI_COMMAND_HEADS = new Set('npm pnpm yarn npx bun pip pip3 uv cargo git brew apt sudo docker kubectl curl wget python python3 node go make cmake chmod chown export set'.split(' '));
/** 复合名称内部的小写连接词；它们不能证明出现了英文正文。 */
const NAME_CONNECTORS = new Set('and of the for de von van la le di da del den der dos das el al bin ibn abu y et'.split(' '));

const INLINE_URL_PATTERN = /\bhttps?:\/\/[^\s\p{Script=Han}]+/giu;

/**
 * 段落是否夹有独立的拉丁语系句子。先剥离网址再审查被汉字或中文标点隔开的 Latin 连续段：
 * 出现两个及以上常见拉丁语系功能词（可跨被汉字隔开的前后子句累计）、以大写开头并以句末标点
 * 结束的完整词组、夹在两个大写词之间的小写正文词，或非命令行中连续三个及以上空格分隔纯小写
 * 字母词，都视为独立外语正文；命令、版本号、网址、产品名、并列工具名与二词英文术语不构成句子。
 */
export function hasStandaloneLatinProse(text: string): boolean {
    const cleaned = text.replace(INLINE_URL_PATTERN, ' ');
    const seenMarkers = new Set<string>();
    for (const run of cleaned.match(LATIN_RUN_PATTERN) ?? []) {
        if (!/\p{Script=Latin}/u.test(run)) continue;
        // 上一行已确认 run 含拉丁字母，LATIN_WORD_PATTERN 必然命中至少一项。
        const words = run.match(LATIN_WORD_PATTERN)!;
        const isCliRun = CLI_COMMAND_HEADS.has(words[0]!.toLowerCase());
        if (!isCliRun) {
            for (const word of words) {
                const lower = word.toLowerCase();
                if (LATIN_PROSE_STRUCTURE_WORDS.has(lower)) seenMarkers.add(lower);
            }
            if (seenMarkers.size >= 2) return true;
        }
        if (words.length < 2) continue;
        const trimmed = run.trim();
        if (/^\p{Lu}/u.test(trimmed) && /[.!?]$/u.test(trimmed)) return true;
        for (let index = 1; index < words.length - 1; index += 1) {
            const word = words[index]!;
            // 全小写词才是正文词；macOS、iPhone 等驼峰名称以小写开头但不是正文。
            if (/^\p{Ll}+$/u.test(word) && !NAME_CONNECTORS.has(word.toLowerCase())
                && /^\p{Lu}/u.test(words[index - 1]!) && /^\p{Lu}/u.test(words[index + 1]!)) return true;
        }
        if (!isCliRun) {
            let consecutiveLower = 0;
            for (const token of trimmed.split(/\s+/u)) {
                if (/^\p{Ll}{2,}$/u.test(token)) {
                    consecutiveLower += 1;
                    if (consecutiveLower >= 3) return true;
                } else {
                    consecutiveLower = 0;
                }
            }
        }
    }
    return false;
}

export function clearLanguageIdentificationCache(): void {
    identificationCache.clear();
    lastCacheKey = undefined;
    lastCacheValue = undefined;
}

function identified(languages: readonly string[], method: NonNullable<LanguageIdentification['method']>): LanguageIdentification {
    return Object.freeze({status: 'identified', languages: Object.freeze([...languages]), bestGuess: languages[0], method});
}

function unknown(bestGuess?: string): LanguageIdentification {
    return bestGuess ? Object.freeze({status: 'unknown', languages: Object.freeze([]), bestGuess}) : UNKNOWN;
}

/** 剥离一层成对非引号包装（圆括号、方括号、书名号、Markdown 粗体），严禁触碰任何引号。 */
function peelNonQuoteWrapper(copy: string, start: number, end: number): {start: number; end: number; wrapped: boolean} {
    let left = start;
    while (left > 0 && (copy[left - 1] === ' ' || copy[left - 1] === '\t')) left -= 1;
    let right = end;
    while (right < copy.length && (copy[right] === ' ' || copy[right] === '\t')) right += 1;
    for (const [open, close] of NON_QUOTE_WRAPPERS) {
        if (left >= open.length && copy.slice(left - open.length, left) === open
            && copy.slice(right, right + close.length) === close) {
            return {start: left - open.length, end: right + close.length, wrapped: true};
        }
    }
    return {start, end, wrapped: false};
}

/** 有界同子句反证：冒号连接外语标签与正文，元语言提示同样否决名称规则。 */
function hasExplicitForeignContext(copy: string, start: number, end: number): boolean {
    const before = copy.slice(Math.max(0, start - 128), start).split(FOREIGN_CONTEXT_CLAUSE_BOUNDARY).at(-1)!.trimEnd();
    if (EXPLICIT_FOREIGN_LABEL_BEFORE.test(before)
        || EXPLICIT_FOREIGN_WORD_BEFORE.test(before.replace(/[:：]\s*$/u, ''))
        || EXPLICIT_FOREIGN_TEXT_CONTEXT.test(before)
        || METALINGUISTIC_BEFORE.test(before)) return true;
    const after = copy.slice(end, end + 128).split(FOREIGN_CONTEXT_CLAUSE_BOUNDARY)[0]!.trimStart().replace(/^\+(?=\p{L})/u, '');
    if (METALINGUISTIC_AFTER.test(after)) return true;
    const role = EXPLICIT_FOREIGN_TEXT_CONTEXT.exec(after);
    if (!role) return false;
    const reference = after.slice(0, role.index).replace(/\s+/gu, '');
    const ending = after.slice(role.index + role[0].length);
    return CHINESE_FOREIGN_REFERENCE.test(reference)
        || JAPANESE_FOREIGN_REFERENCE.test(reference) && /^(?:です|であり|である|であって|なので|だ|という)/u.test(ending)
        || KOREAN_FOREIGN_REFERENCE.test(reference) && /^(?:입니다|이다|이며|이고|인|이라는|로서)/u.test(ending);
}

/** 同句 ±128 字符窗口内是否存在已有通用技术缩写，直接复用既有切词数组。 */
function hasNearbyTechnicalAnchor(words: readonly ScriptWord[], sentence: SentenceInfo, runStart: number, runEnd: number): boolean {
    const minStart = words[runStart]!.start - 128;
    const maxEnd = words[runEnd]!.end + 128;
    for (let index = sentence.startWord; index < sentence.endWord; index += 1) {
        if (index >= runStart && index <= runEnd) continue;
        const word = words[index]!;
        if (word.end < minStart) continue;
        if (word.start > maxEnd) break;
        if (word.script === 'Latin' && isTechnicalAbbreviation(word.text)) return true;
    }
    return false;
}

function isNameHead(word: ScriptWord): boolean {
    return isMixedCaseName(word.text) || isAcronymWord(word.text) || TITLE_WORD_PATTERN.test(word.text);
}

/** 判断多词 Latin 片段是否携带明确的英文/非英文功能词反证，避免 33 语词表误伤单个缩写与产品变体。 */
function hasNonEnglishFunctionPhrase(run: readonly ScriptWord[], headWord: ScriptWord): boolean {
    let nonEnHits = 0;
    for (let position = 0; position < run.length; position += 1) {
        const word = run[position]!;
        const lower = word.text.toLowerCase();
        if (isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format') continue;
        if (position > 0 && isNameVariantWord(word.text) && isNameHead(headWord)) continue;
        if (/[^\x00-\x7F]/u.test(word.text)) return true;
        if (!ENGLISH_FUNCTION_WORDS.has(lower) && isLatinFunctionWord(lower)) {
            if (word.letters >= 4) return true;
            nonEnHits += 1;
        }
    }
    if (nonEnHits < 2) return false;
    return NON_ENGLISH_LATIN_LEXICONS.some(lexicon => {
        let count = 0;
        for (const word of run) {
            const lower = word.text.toLowerCase();
            if (!isNameVariantWord(lower) && lexicon.has(lower)) count += 1;
            if (count >= 2) return true;
        }
        return false;
    });
}

function isRunQuoted(copy: string, rawStart: number, rawEnd: number, outerStart: number, outerEnd: number): boolean {
    const rawBefore = copy.slice(Math.max(0, rawStart - 8), rawStart).trimEnd();
    const rawAfter = copy.slice(rawEnd, rawEnd + 8).trimStart();
    if (QUOTE_BEFORE.test(rawBefore) || QUOTE_AFTER.test(rawAfter)) return true;
    if (outerStart === rawStart && outerEnd === rawEnd) return false;
    const outerBefore = copy.slice(Math.max(0, outerStart - 8), outerStart).trimEnd();
    const outerAfter = copy.slice(outerEnd, outerEnd + 8).trimStart();
    return QUOTE_BEFORE.test(outerBefore) || QUOTE_AFTER.test(outerAfter);
}

/** 按既有切词数组建立每句及整块的非 Latin 字母统计，供统一内嵌词分类器复用。 */
function buildSentenceInfos(copy: string, words: readonly ScriptWord[]): {
    sentences: SentenceInfo[];
    blockCounts: Map<string, number>;
    blockGroup: string | undefined;
    blockNativeLetters: number;
    totalHanCount: number;
} {
    const sentences: SentenceInfo[] = [];
    const blockCounts = new Map<string, number>();
    let totalHanCount = 0;
    let sentenceStart = 0;
    while (sentenceStart < words.length) {
        let sentenceEnd = sentenceStart + 1;
        while (sentenceEnd < words.length
            && !NATIVE_SENTENCE_BOUNDARY.test(copy.slice(words[sentenceEnd - 1]!.end, words[sentenceEnd]!.start))) {
            sentenceEnd += 1;
        }
        const counts = new Map<string, number>();
        let hanCount = 0;
        let hasUpperAnchor = false;
        let hasPairedOp = false;
        for (let index = sentenceStart; index < sentenceEnd; index += 1) {
            const word = words[index]!;
            if (word.script === 'Han') hanCount += word.letters;
            if (word.script !== 'Latin') {
                const group = writingGroup(word);
                counts.set(group, (counts.get(group) ?? 0) + word.letters);
                blockCounts.set(group, (blockCounts.get(group) ?? 0) + word.letters);
                continue;
            }
            if (!hasUpperAnchor && (isAcronymWord(word.text) || isMixedCaseName(word.text)
                || (/^[A-Z][a-z]{1,23}$/u.test(word.text) && CAPITALIZED_FIELD_CONTEXT.test(copy.slice(word.end, word.end + 12).trimStart())))) {
                hasUpperAnchor = true;
            }
            if (!hasPairedOp && index + 1 < sentenceEnd && words[index + 1]!.script === 'Latin'
                && /^[ \t]*[/、+→&|][ \t]*$/u.test(copy.slice(word.end, words[index + 1]!.start))) {
                hasPairedOp = true;
            }
        }
        totalHanCount += hanCount;
        let nativeGroup: string | undefined;
        let nativeLetters = 0;
        for (const [group, letters] of counts) {
            if (letters > nativeLetters) { nativeGroup = group; nativeLetters = letters; }
        }
        const startOffset = sentenceStart === 0 ? 0 : words[sentenceStart - 1]!.end;
        const endOffset = sentenceEnd === words.length ? copy.length : words[sentenceEnd]!.start;
        const sentenceSlice = copy.slice(startOffset, endOffset);
        const techChainCredible = hanCount >= 8 && (
            hasUpperAnchor
            || (CHINESE_CODE_CONTEXT.test(sentenceSlice) && (hasPairedOp || TECHNICAL_ATOM_CONNECTION.test(sentenceSlice)))
        );
        sentences.push({
            startWord: sentenceStart, endWord: sentenceEnd, startOffset, endOffset,
            nativeGroup, nativeLetters, hanCount, techChainCredible,
        });
        sentenceStart = sentenceEnd;
    }
    let blockGroup: string | undefined;
    let blockNativeLetters = 0;
    for (const [group, letters] of blockCounts) {
        if (letters > blockNativeLetters) { blockGroup = group; blockNativeLetters = letters; }
    }
    return {sentences, blockCounts, blockGroup, blockNativeLetters, totalHanCount};
}

/** 将连续 Latin 词按顿号或斜杠切分成独立条目，复用已有 ScriptWord 切片而不重复切词。 */
function splitRunEntries(copy: string, run: readonly ScriptWord[], separatorPattern: RegExp): ScriptWord[][] {
    const entries: ScriptWord[][] = [];
    let current: ScriptWord[] = [run[0]!];
    for (let index = 1; index < run.length; index += 1) {
        const gap = copy.slice(run[index - 1]!.end, run[index]!.start);
        if (separatorPattern.test(gap)) {
            entries.push(current);
            current = [run[index]!];
        } else {
            current.push(run[index]!);
        }
    }
    entries.push(current);
    return entries;
}

/**
 * 统一内嵌 Latin 分类器：在单次按句扫描中识别名称、产品变体、缩写、标签/股票代码、
 * 短中文操作/技术标签与已确认中日韩语境中的小写技术术语，同时输出外语正文反证集合。
 */
function analyzeEmbeddedLatin(
    copy: string,
    words: readonly ScriptWord[],
    versionedNames: number,
    chineseScript: ReturnType<typeof classifyChineseHan>,
    hasKana: boolean,
    hasHangul: boolean,
): {embeddedNames: Map<ScriptWord, number>; foreignWords: Set<ScriptWord>} {
    const embeddedNames = new Map<ScriptWord, number>();
    const foreignWords = new Set<ScriptWord>();
    const {sentences, blockGroup, blockNativeLetters, totalHanCount} = buildSentenceInfos(copy, words);
    const hasChineseContext = chineseScript !== undefined;
    const isConfirmedCjk = hasChineseContext || hasKana || hasHangul;

    // 1. 短中文技术标签（2–7 汉字 + 至多 2 个通用技术缩写 + 完整动作/状态句架）。
    if (hasChineseContext && versionedNames === 0 && totalHanCount >= 2 && totalHanCount < 8
        && words.every(word => word.script === 'Han' || word.script === 'Latin')) {
        const latin = words.filter(word => word.script === 'Latin');
        if (latin.length > 0 && latin.length <= 2 && latin.every(word => isTechnicalAbbreviation(word.text))
            && latin.every((word, index) => index === 0 || /^[ \t/、+&和与與及或]+$/u.test(copy.slice(latin[index - 1]!.end, word.start)))) {
            const before = copy.slice(0, latin[0]!.start).trim();
            const after = copy.slice(latin.at(-1)!.end).trim().replace(/[。.!！?？]$/u, '').trimEnd();
            if (SHORT_TECHNICAL_ACTION.test(before) && after === ''
                || before === '' && SHORT_TECHNICAL_LABEL.test(after)) {
                for (const word of latin) embeddedNames.set(word, 0.5);
            }
        }
    }

    // 2. 逐句扫描每个连续 Latin 片段并统一完成名称接纳与外语反证。
    for (const sentence of sentences) {
        const nativeGroup = sentence.nativeGroup ?? blockGroup;
        const sentenceNativeLetters = sentence.nativeGroup === blockGroup ? sentence.nativeLetters : 0;
        for (let index = sentence.startWord; index < sentence.endWord; index += 1) {
            const first = words[index]!;
            if (first.script !== 'Latin') continue;
            const runStart = index;
            while (index + 1 < sentence.endWord && words[index + 1]!.script === 'Latin') {
                const gap = copy.slice(words[index]!.end, words[index + 1]!.start);
                const allowTechGap = sentence.techChainCredible && (
                    TECHNICAL_EXPRESSION_GAP.test(gap)
                    || (/^[ \t/、→\uFFFC]+$/u.test(gap) && TECHNICAL_ATOM_CONNECTION.test(gap))
                );
                if (!NAME_WORD_GAP.test(gap) && !allowTechGap) break;
                index += 1;
            }
            const run = words.slice(runStart, index + 1);
            const last = run.at(-1)!;
            const span = copy.slice(first.start, last.end);
            const peeled = peelNonQuoteWrapper(copy, first.start, last.end);
            const quoted = isRunQuoted(copy, first.start, last.end, peeled.start, peeled.end);
            const explicitForeign = hasExplicitForeignContext(copy, peeled.start, peeled.end);

            // 检查外语反证并在通过时尝试接纳名称或术语。
            if (quoted || explicitForeign) {
                for (const word of run) {
                    const technical = isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format';
                    if (explicitForeign || !technical) {
                        foreignWords.add(word);
                    }
                }
                // 引文中的技术缩写虽不置 foreignWords，也须清除短标签折扣并保持普通名称预算（或被引号禁止接纳）。
                if (quoted) {
                    for (const word of run) {
                        embeddedNames.delete(word);
                        if (classifyEmbeddedLatinWord(word.text).role === 'name') foreignWords.add(word);
                    }
                }
                continue;
            }

            // 社交标签（#Tag）与股票/币种代码（$TICKER）：只在有足够本族正文的块内按低权重符号处理。
            const charBeforeFirst = first.start > 0 ? copy[first.start - 1]! : '';
            const charBeforeMarker = first.start > 1 ? copy[first.start - 2]! : '';
            if (blockNativeLetters >= NATIVE_NAME_MIN_LETTERS && run.length === 1 && !/\p{L}/u.test(charBeforeMarker)) {
                if (charBeforeFirst === '$' && /^[A-Z]{1,6}$/u.test(first.text)) {
                    embeddedNames.set(first, 0.5);
                    continue;
                }
                if (charBeforeFirst === '#' && /^[A-Za-z]{2,24}$/u.test(first.text)
                    && !FOREIGN_PROSE_MARKERS.has(first.text.toLowerCase())
                    && !BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase())) {
                    embeddedNames.set(first, 1);
                    continue;
                }
            }

            // 短中文界面服务名称（4–7 汉字或「用/使用 + 名称 + 登录/登入」完整句架，如「继续使用 Apple」「用 Google 登录」）。
            if (hasChineseContext && totalHanCount >= 3 && totalHanCount < NATIVE_NAME_MIN_LETTERS && run.length === 1
                && (isMixedCaseName(first.text) || /^[A-Z][a-z]{1,23}$/u.test(first.text))
                && !ENGLISH_FUNCTION_WORDS.has(first.text.toLowerCase())
                && !FOREIGN_PROSE_MARKERS.has(first.text.toLowerCase())
                && !BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase())) {
                const uiBefore = copy.slice(0, first.start).trim();
                const uiAfter = copy.slice(last.end).trim();
                if ((totalHanCount >= 4 || (uiBefore !== '' && uiAfter !== ''))
                    && SHORT_UI_NAME_BEFORE.test(uiBefore) && SHORT_UI_NAME_AFTER.test(uiAfter)) {
                    embeddedNames.set(first, totalHanCount === 3 ? 1 : 1.5);
                    continue;
                }
            }

            // 跳过已在短中文技术标签中接纳的项。
            if (run.every(word => embeddedNames.has(word))) continue;

            // 本地前后文与邻接关系（同时看直接邻接与同句子句边界）。
            const previous = runStart > sentence.startWord ? words[runStart - 1] : undefined;
            const next = index + 1 < sentence.endWord ? words[index + 1] : undefined;
            const beforeGap = previous ? copy.slice(previous.end, peeled.start) : '';
            const afterGap = next ? copy.slice(peeled.end, next.start) : '';
            const prevIsNative = previous !== undefined && writingGroup(previous) === nativeGroup;
            const nextIsNative = next !== undefined && writingGroup(next) === nativeGroup;
            const nativeBefore = prevIsNative && ADJACENT_BEFORE_GAP.test(beforeGap);
            const nativeAfter = nextIsNative && ADJACENT_AFTER_GAP.test(afterGap);
            const clauseBefore = prevIsNative && CLAUSE_BEFORE_GAP.test(beforeGap);
            const clauseAfter = nextIsNative && CLAUSE_AFTER_GAP.test(afterGap);
            const beforeSnippet = copy.slice(Math.max(0, peeled.start - 32), peeled.start).trimEnd();
            const afterSnippet = copy.slice(peeled.end, peeled.end + 32).trimStart();
            const hasDigitBefore = /\d[ \t]*$/u.test(beforeSnippet);
            const hasEqualsAdjacent = /=$/u.test(beforeSnippet) || /^=/u.test(afterSnippet);

            // 检查是否具有明确的中文技术角色（PR #779）。
            const technicalRole = hasChineseContext && totalHanCount >= NATIVE_NAME_MIN_LETTERS
                && (run.length <= 2 || span.includes('/'))
                && (TECHNICAL_ROLE_BEFORE.test(beforeSnippet.replace(/[、,，]\s*$/u, ''))
                    || TECHNICAL_ROLE_AFTER.test(afterSnippet));
            const sentenceText = copy.slice(sentence.startOffset, sentence.endOffset);
            const hasTechContext = sentence.techChainCredible || CHINESE_TECHNICAL_CONTEXT.test(sentenceText);

            // 规则 0：独立外语行（不含同句本族正文且无技术角色）一律记为外语反证，禁止回落至通用名称启发式。
            if (sentenceNativeLetters === 0 && !technicalRole) {
                for (const word of run) foreignWords.add(word);
                continue;
            }

            // 规则 1：单全大写缩写词（严格否决命令/状态/问候/英文功能词并要求同句本族邻接，不受 33 语小词表误伤）。
            if (run.length === 1 && isAcronymWord(first.text)) {
                const lower = first.text.toLowerCase();
                const knownTech = isTechnicalAbbreviation(first.text);
                const vetoed = !knownTech && (
                    ALL_CAPS_PROSE_VETO.has(lower)
                    || FOREIGN_PROSE_MARKERS.has(lower)
                    || BOUNDARY_PROSE_MARKERS.has(lower)
                    || (ENGLISH_FUNCTION_WORDS.has(lower) && lower !== 'it' && lower !== 'us'
                        && !(lower === 'up' && afterSnippet.startsWith('主')))
                );
                const hasNativeAdj = nativeBefore || nativeAfter || (sentenceNativeLetters >= 3 && (clauseBefore || clauseAfter));
                if (vetoed || beforeGap.includes('\uFFFD') || afterGap.includes('\uFFFD')) {
                    foreignWords.add(first);
                } else if (!hasNativeAdj) {
                    continue;
                } else if (classifyEmbeddedLatinWord(first.text).role === 'format') {
                    embeddedNames.set(first, 0);
                } else if (knownTech && blockNativeLetters >= 6 && (nativeBefore || nativeAfter)) {
                    embeddedNames.set(first, 1.5);
                } else if (blockNativeLetters >= NATIVE_NAME_MIN_LETTERS && sentenceNativeLetters >= 2) {
                    embeddedNames.set(first, nativeBefore && nativeAfter ? 1.5 : 2);
                }
                continue;
            }

            // 规则 2：整段外语功能词、全大写命令/状态词与动词短语快速反证（优先于一切名称猜测）。
            let proseViolation = false;
            if (run.length >= 2 && hasNonEnglishFunctionPhrase(run, first)) {
                proseViolation = true;
            } else {
                for (let position = 0; position < run.length; position += 1) {
                    const word = run[position]!;
                    const lower = word.text.toLowerCase();
                    const technical = isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format';
                    const nameVariant = position > 0 && isNameVariantWord(word.text) && isNameHead(first);
                    if (!technical && isAcronymWord(word.text) && ALL_CAPS_PROSE_VETO.has(lower)) {
                        proseViolation = true;
                        break;
                    }
                    if (!technical && !nameVariant && word.letters > 1 && ENGLISH_FUNCTION_WORDS.has(lower)) {
                        proseViolation = true;
                        break;
                    }
                    const allowRetry = lower === 'retry' && word.text === 'retry' && isConfirmedCjk && (run.length >= 2 || hasTechContext);
                    const allowConsoleError = lower === 'error' && word.text === 'error' && technicalRole;
                    const allowOpenSource = lower === 'open' && word.text === 'open' && isConfirmedCjk
                        && position + 1 < run.length && run[position + 1]!.text === 'source';
                    if (FOREIGN_PROSE_MARKERS.has(lower) && !allowRetry && !allowConsoleError && !allowOpenSource) {
                        proseViolation = true;
                        break;
                    }
                }
            }
            if (proseViolation) {
                for (const word of run) foreignWords.add(word);
                continue;
            }

            // 规则 3：两个及以上未收录全大写词须有双侧字母、非命令/状态词与同句技术锚点，
            // 保护 DO NOT / STOP NOW / FIVE DOLLARS / NEW FEATURE 与无锚点未知缩写组合（XYZ ABC）。
            const allUnknownAcronyms = run.length >= 2 && run.every(word =>
                isAcronymWord(word.text) && !isTechnicalAbbreviation(word.text)
                && classifyEmbeddedLatinWord(word.text).role !== 'format');
            if (allUnknownAcronyms) {
                const anchoredAcronyms = /\p{L}$/u.test(beforeSnippet) && /^\p{L}/u.test(afterSnippet)
                    && hasNearbyTechnicalAnchor(words, sentence, runStart, index);
                if (anchoredAcronyms) {
                    const weight = 2 / run.length;
                    for (const word of run) embeddedNames.set(word, weight);
                } else {
                    for (const word of run) foreignWords.add(word);
                }
                continue;
            }

            // 短中文标题有明确中文证据且单个小写词两侧都是汉字时，也可确认它嵌在中文句架中。
            if (hasChineseContext && sentence.hanCount >= 4 && sentence.hanCount < NATIVE_NAME_MIN_LETTERS
                && run.length === 1 && nativeBefore && nativeAfter && LOWER_TERM_PATTERN.test(span)
                && !BOUNDARY_PROSE_MARKERS.has(span) && !PROSE_IMPERATIVE_VETO.has(span)) {
                embeddedNames.set(first, 1.5);
                continue;
            }

            // 没有整块正文基础或同句母语不足（除非满足中文技术角色且整块足够长）一律不接纳。
            if (blockNativeLetters < NATIVE_NAME_MIN_LETTERS || (sentenceNativeLetters < 2 && !technicalRole)) continue;

            // 规则 4：命名片段（TitleCase / MixedCase / Acronym / 连字符 / 所有格 / 顿号及斜杠枚举）。
            const tryAcceptNamedSpan = (): boolean => {
                if (span.length > 64 || !NAME_WORD_GAP.test(span.replace(/[\p{L}\p{M}'’]+/gu, ' '))) return false;
                const hasDunhao = span.includes('、');
                const hasSlash = span.includes('/');
                const entries = (hasDunhao || hasSlash) ? splitRunEntries(copy, run, /[、/]/u) : [run];
                const introducedChineseTerm = hasChineseContext && nativeBefore
                    && (technicalRole || CHINESE_TERM_INTRODUCTION.test(beforeSnippet));
                // 普通标题旁的括号可能只是排版备注；仅接纳中文命名/使用语境中的术语互注。
                const hasChineseGloss = introducedChineseTerm && (CHINESE_GLOSS_AFTER.test(afterSnippet)
                    || (peeled.wrapped && /^[（(]$/u.test(copy[peeled.start]!)));
                if (hasChineseGloss && GLOSS_NAME_PATTERN.test(span)
                    && run.every(word => !PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())
                        && !BOUNDARY_PROSE_MARKERS.has(word.text.toLowerCase()))) {
                    for (const word of run) embeddedNames.set(word, 2 / run.length);
                    return true;
                }
                if (entries.some(entry => entry.length > 3)) return false;
                // 双侧中文中的斜杠并列名允许一个「名称 + 小写词」与独立名称并列。
                const hasNamedAlternative = introducedChineseTerm && nativeAfter && hasSlash
                    && entries.some(entry => entry.length === 1 && isNameHead(entry[0]!));

                // 非 CJK 文字缺少本族外语角色保护：多词条目必须逐项具备内部大写、缩写或连字符结构。
                if (nativeGroup !== 'CJK' && entries.some(entry => {
                    if (entry.length <= 1) return false;
                    const entrySpan = copy.slice(entry[0]!.start, entry.at(-1)!.end);
                    return !entry.some(word => isMixedCaseName(word.text) || isAcronymWord(word.text))
                        && !entrySpan.includes('-');
                })) return false;

                const everyNamedShape = entries.every(entry => entry.every((word, position) => {
                    if (classifyEmbeddedLatinWord(word.text).role !== 'prose') return true;
                    if (TITLE_WORD_PATTERN.test(word.text)) return true;
                    if (position > 0 && isNameVariantWord(word.text) && isNameHead(entry[0]!)) return true;
                    if (hasNamedAlternative && entry.length === 2 && position === 1 && isNameHead(entry[0]!)
                        && LOWER_TERM_PATTERN.test(word.text) && !PROSE_IMPERATIVE_VETO.has(word.text)) return true;
                    if (position > 0 && LOWER_TERM_PATTERN.test(word.text)
                        && copy.slice(entry[position - 1]!.end, word.start) === '-'
                        && isNameHead(entry[0]!)) return true;
                    return false;
                }));
                if (!everyNamedShape) return false;

                // 单词普通 TitleCase：支持行首/句首（#1464）、行尾/逗号/中文冒号旁、表情与非引号包装；拒绝 Error/English/Unknown 及点号/括号粘连外语词（Let.Go、Save(changes)）。
                if (run.length === 1 && TITLE_WORD_PATTERN.test(first.text)) {
                    if (BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase()) && !technicalRole) return false;
                    const gluedLatin = /^\.[A-Za-z]|^\([a-z]/u.test(copy.slice(first.end, first.end + 2))
                        || /[A-Za-z]\.$/u.test(copy.slice(Math.max(0, first.start - 2), first.start));
                    if (gluedLatin) return false;
                    if (nativeBefore || nativeAfter || (sentenceNativeLetters >= 3 && (clauseBefore || clauseAfter))) {
                        embeddedNames.set(first, nativeBefore && nativeAfter ? 1.5 : 2);
                        return true;
                    }
                    return false;
                }

                const hasVariantTail = entries.some(entry => entry.length >= 2
                    && entry.some((word, position) => position > 0 && isNameVariantWord(word.text) && isNameHead(entry[0]!)));
                const structured = hasVariantTail || span.includes('-')
                    || run.some(word => isMixedCaseName(word.text) || isAcronymWord(word.text));

                // 无结构的普通多词条目（不含斜杠/顿号分隔的单词枚举如 Go/Rust）不能包含英文祈使/日常短语词。
                if (!structured && entries.some(entry => entry.length >= 2
                    && entry.some(word => PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())))) return false;

                if (!nativeBefore && !nativeAfter && !technicalRole) return false;
                // 一串普通多词标题不能互相证明为名称。
                if (hasDunhao && run.length > 3 && !structured && entries.every(entry => entry.length > 1)) return false;
                // 逗号后的普通 TitleCase 多词短语可能是外语陈述；要求句首、标签/枚举边界或双侧母语。
                if (!nativeBefore && !structured && !technicalRole && previous !== undefined
                    && !/^[ \t]*[:：、/][ \t]*$/u.test(beforeGap)) return false;
                if (!nativeAfter && run.length > 1 && !structured && !technicalRole) return false;

                const weight = nativeBefore && nativeAfter ? 1.5 : 2;
                for (const word of run) {
                    embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format'
                        ? 0 : hasDunhao ? weight : weight / run.length);
                }
                return true;
            };
            if (tryAcceptNamedSpan()) continue;

            // 规则 5：中文技术角色（PR #779）与 PR #906 技术表达式链。
            if (technicalRole && run.length <= 3 && span.length <= 64
                && run.every(word => ASCII_TERM_PATTERN.test(word.text))
                && !(run.length >= 2 && !span.includes('、') && !span.includes('/')
                    && run.some(word => PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())))) {
                const hasDunhao = span.includes('、');
                for (const word of run) {
                    embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format'
                        ? 0 : hasDunhao ? 2 : 2 / run.length);
                }
                continue;
            }
            if (sentence.techChainCredible && span.length <= 128 && !hasEqualsAdjacent
                && span.split(/[/、+→&|!-]+/u).every(part => part.trim().split(/\s+/u).length <= 3)
                && run.every(word => ASCII_TERM_PATTERN.test(word.text))) {
                const localBefore = copy.slice(Math.max(sentence.startOffset, peeled.start - 64), peeled.start)
                    .split(TECHNICAL_CLAUSE_BOUNDARY).at(-1)!.trimEnd().replace(TECHNICAL_ATOM_PREFIX, '').trimEnd();
                const localAfter = copy.slice(peeled.end, Math.min(sentence.endOffset, peeled.end + 64))
                    .split(TECHNICAL_CLAUSE_BOUNDARY)[0]!.trimStart().replace(TECHNICAL_ATOM_SUFFIX, '').trimStart();
                if ((/\p{Script=Han}$/u.test(localBefore) || /^\p{Script=Han}/u.test(localAfter))
                    && (CHINESE_TECHNICAL_CONTEXT.test(localBefore + localAfter)
                        || run.some(word => isAcronymWord(word.text) || isMixedCaseName(word.text)))) {
                    const items = span.split(/[/、+→&|!-]+/u).filter(part => part.trim()).length;
                    const weight = 2 * items / run.length;
                    for (const word of run) {
                        embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format' ? 0 : weight);
                    }
                    continue;
                }
            }

            // 规则 6：已确认中日韩正文中的 1–2 词小写内嵌术语（Issue #1337、技术发布说明与日韩日常混排）。
            if (nativeGroup === 'CJK' && isConfirmedCjk && sentenceNativeLetters >= NATIVE_NAME_MIN_LETTERS
                && !hasDigitBefore && !hasEqualsAdjacent) {
                if (run.length === 1 && LOWER_TERM_PATTERN.test(first.text)
                    && !BOUNDARY_PROSE_MARKERS.has(first.text)) {
                    const cjkClauseAfter = clauseAfter
                        || (next !== undefined && /^[ \t]*[，、；：/]/u.test(afterGap))
                        || (nextIsNative && /^(?:[ \t]*[（【)）\]】]|[ \t]+[(\[])/u.test(afterGap));
                    const cjkClauseBefore = clauseBefore
                        || (previous !== undefined && /[，、；：][ \t]*$/u.test(beforeGap))
                        || (prevIsNative && /[)）\]】][ \t]*$/u.test(beforeGap));
                    const sentenceStartTerm = previous === undefined && (nativeAfter || clauseAfter);
                    const sentenceEndTerm = next === undefined && nativeBefore;
                    const nonProseClauseAdj = !PROSE_IMPERATIVE_VETO.has(first.text)
                        && ((nativeBefore && cjkClauseAfter) || (cjkClauseBefore && nativeAfter));
                    if ((nativeBefore && nativeAfter) || (peeled.wrapped && (nativeBefore || nativeAfter))
                        || nonProseClauseAdj) {
                        embeddedNames.set(first, 1.5);
                        continue;
                    }
                    if (sentenceStartTerm || sentenceEndTerm) {
                        embeddedNames.set(first, 2);
                        continue;
                    }
                }
                if (run.length === 2 && !span.includes('、')
                    && run.every(word => !BOUNDARY_PROSE_MARKERS.has(word.text.toLowerCase())
                        && !PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase()))) {
                    const midGap = copy.slice(run[0]!.end, run[1]!.start);
                    const isSpaceOrHyphen = /^[ \t-]+$/u.test(midGap);
                    const isTechSlash = /^[ \t]*\/[ \t]*$/u.test(midGap) && hasTechContext;
                    const anchoredHead = (isTechnicalAbbreviation(run[0]!.text)
                        || isMixedCaseName(run[0]!.text) || isAcronymWord(run[0]!.text))
                        && LOWER_TERM_PATTERN.test(run[1]!.text);
                    const strongCjkEmbeddedPair = (nativeBefore && nativeAfter)
                        || (clauseBefore && nativeAfter)
                        || (nativeBefore && clauseAfter);
                    const lowerHead = LOWER_TERM_PATTERN.test(run[0]!.text);
                    const trailingSlashToNative = nativeBefore && nextIsNative && /^[ \t]*\/[ \t]*$/u.test(afterGap);
                    const lowercasePair = lowerHead && (
                        ((hasTechContext || midGap.includes('-') || strongCjkEmbeddedPair)
                            && LOWER_TERM_PATTERN.test(run[1]!.text))
                        || ((strongCjkEmbeddedPair || trailingSlashToNative) && isSpaceOrHyphen
                            && SINGLE_UPPER_CODE_PATTERN.test(run[1]!.text)
                            && !ALL_CAPS_PROSE_VETO.has(run[0]!.text)
                            && !SINGLE_LETTER_CODE_HEAD_VETO.has(run[0]!.text)
                            && !isLatinFunctionWord(run[0]!.text))
                    );
                    if ((isSpaceOrHyphen || isTechSlash) && (anchoredHead || lowercasePair)
                        && ((nativeBefore && nativeAfter)
                            || (nativeBefore && (clauseAfter || trailingSlashToNative || next === undefined))
                            || ((clauseBefore || previous === undefined) && nativeAfter))) {
                        for (const word of run) embeddedNames.set(word, 1);
                    }
                }
            }
        }
    }
    return {embeddedNames, foreignWords};
}

interface EmbeddedEvidence {
    foreignProse: boolean;
    nameWeight: number;
}

/** 统计主文字以外的词：其他文字多字母词视为外语正文；单字希腊字母作数学/物理符号忽略。 */
function assessEmbeddedWords(
    words: readonly ScriptWord[],
    isMain: (word: ScriptWord) => boolean,
    versionedNames: number,
    embeddedNames: ReadonlyMap<ScriptWord, number>,
    foreignWords: ReadonlySet<ScriptWord>,
): EmbeddedEvidence {
    let foreignProse = false;
    let nameWeight = versionedNames * 2;
    for (const word of words) {
        if (isMain(word)) continue;
        if (word.script === 'Latin') {
            if (foreignWords.has(word)) { foreignProse = true; continue; }
            if (embeddedNames.has(word)) { nameWeight += embeddedNames.get(word)!; continue; }
            const {role, weight} = classifyEmbeddedLatinWord(word.text);
            if (role === 'prose') foreignProse = true;
            nameWeight += weight;
            continue;
        }
        if (word.script === 'Greek' && word.letters === 1) continue;
        foreignProse = true;
    }
    return {foreignProse, nameWeight};
}

/** 提取统计文字词段：Latin 保留全大写英语功能词，并在存在正文词时过滤独立 #标签 / $代码。 */
function statisticalWords(copy: string, words: readonly ScriptWord[], script: StatisticalScript): string[] {
    if (script !== 'Latin') {
        const result: string[] = [];
        for (const word of words) {
            if (word.script === script) result.push(word.text);
        }
        return result;
    }
    const prose: string[] = [];
    const fallback: string[] = [];
    for (const word of words) {
        if (word.script !== 'Latin') continue;
        if (isMixedCaseName(word.text)) continue;
        const before = word.start > 0 ? copy[word.start - 1]! : '';
        const isSocialTag = (before === '#' || (before === '$' && /^[A-Z]{1,6}$/u.test(word.text)))
            && (word.start <= 1 || !/\p{L}/u.test(copy[word.start - 2]!));
        if (isSocialTag) {
            fallback.push(word.text);
            continue;
        }
        if (isAcronymWord(word.text) && !ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase())) continue;
        prose.push(word.text);
    }
    return prose.length > 0 ? prose : fallback;
}

function filterStatisticalSegment(segment: readonly ScriptWord[], script: StatisticalScript): {filtered: string[]; letters: number} {
    let letters = 0;
    const filtered: string[] = [];
    for (const word of segment) {
        if (word.script !== script) continue;
        if (script === 'Latin') {
            if (isMixedCaseName(word.text)) continue;
            if (isAcronymWord(word.text) && !ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase())) continue;
        }
        filtered.push(word.text);
        letters += word.letters;
    }
    return {filtered, letters};
}

/**
 * 已可信识别整段后逐句（以及单句逗号双语子句）检查是否夹带外语：直接复用已有切词偏移，
 * 优先用快速功能词领先检查省去重复 franc-min 调用，避免纯英语多句被弱同形词误报为混合。
 */
function containsForeignSentence(
    copy: string,
    words: readonly ScriptWord[],
    script: StatisticalScript,
    language: string,
): boolean {
    const sentences: ScriptWord[][] = [];
    let current: ScriptWord[] = [];
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index]!;
        if (current.length > 0) {
            const previous = words[index - 1]!;
            const gap = copy.slice(previous.end, word.start);
            const isAbbrevDot = gap.trim() === '.' && ABBREVIATIONS_BEFORE_DOT.has(previous.text.toLowerCase());
            if (!isAbbrevDot && SENTENCE_BOUNDARY_GAP.test(gap)) {
                sentences.push(current);
                current = [];
            }
        }
        current.push(word);
    }
    sentences.push(current);
    if (sentences.length < 2) {
        if (/["“]/u.test(copy)) {
            for (const match of copy.matchAll(/"([^"\n]{8,240})"|“([^”\n]{8,240})”/gu)) {
                const body = match[1] ?? match[2]!;
                const {filtered, letters} = filterStatisticalSegment(segmentScriptWords(body), script);
                if (filtered.length < 4 || letters < 14) continue;
                const fast = findFastFunctionWordLeader(script, filtered);
                if (fast.leader !== undefined && fast.leader !== language && (fast.score >= 1 || fast.hits >= 3)) return true;
            }
        }
        if (!copy.includes(',')) return false;
        const clauses: ScriptWord[][] = [];
        let clause: ScriptWord[] = [];
        for (let index = 0; index < words.length; index += 1) {
            const word = words[index]!;
            if (clause.length > 0 && copy.slice(words[index - 1]!.end, word.start).includes(',')) {
                clauses.push(clause);
                clause = [];
            }
            clause.push(word);
        }
        clauses.push(clause);
        if (clauses.length < 2) return false;
        for (const segment of clauses) {
            const {filtered, letters} = filterStatisticalSegment(segment, script);
            if (filtered.length < 4 || letters < 14) continue;
            const fast = findFastFunctionWordLeader(script, filtered);
            if (fast.leader !== undefined && fast.leader !== language
                && (fast.score >= 1.5 || assessStatisticalLanguage(script, filtered).language === fast.leader)) return true;
        }
        return false;
    }

    for (const sentenceWords of sentences) {
        const {filtered, letters} = filterStatisticalSegment(sentenceWords, script);
        if (filtered.length < 2 || letters < 6) continue;
        const fast = findFastFunctionWordLeader(script, filtered);
        if (fast.leader === language) continue;
        if (fast.leader !== undefined
            && (fast.score >= 1.5 || (letters < MIXED_SENTENCE_MIN_LETTERS && fast.score >= 1))) {
            return true;
        }
        if (script === 'Latin' && language === 'en'
            && filtered.some(word => SHORT_FOREIGN_GREETINGS.has(word.toLowerCase()))) return true;
        if (filtered.length < MIXED_SENTENCE_MIN_WORDS || letters < MIXED_SENTENCE_MIN_LETTERS) continue;
        const assessment = assessStatisticalLanguage(script, filtered);
        if (assessment.language !== undefined && assessment.language !== language) return true;
        const top = assessment.candidates[0];
        const second = assessment.candidates[1];
        if (assessment.functionWordLeader !== undefined && assessment.functionWordLeader !== language) {
            const strongParagraphMatch = top?.language === language
                && (top.score - second!.score) >= 0.15;
            if (!strongParagraphMatch) return true;
        }
        if (top && top.language !== language) {
            const topFw = assessment.functionWordScores[top.language] ?? 0;
            const langFw = assessment.functionWordScores[language]!;
            if (langFw === 0 && topFw >= 1 && (top.score - second!.score) >= 0.08) return true;
        }
    }
    return false;
}

function identifyCjk(
    copy: string,
    words: readonly ScriptWord[],
    versionedNames: number,
    embeddedNames: ReadonlyMap<ScriptWord, number>,
    foreignWords: ReadonlySet<ScriptWord>,
    counts: {Han: number; Kana: number; Hangul: number},
    chineseScript: ReturnType<typeof classifyChineseHan>,
): LanguageIdentification {
    const native = counts.Han + counts.Kana + counts.Hangul;
    const embedded = assessEmbeddedWords(words, word => CJK_SCRIPTS.has(word.script), versionedNames, embeddedNames, foreignWords);
    if (embedded.foreignProse || (counts.Kana > 0 && counts.Hangul > 0)) return MIXED;
    // 名称只能点缀正文：按词计权后超过母语字符一半时，无法证明整段属于目标语言。
    if (embedded.nameWeight * 2 > native) return UNKNOWN;

    if (counts.Kana > 0) {
        let han = '';
        for (const word of words) {
            if (word.script === 'Han') han += word.text;
        }
        return hasSimplifiedChineseEvidence(han) || hasTraditionalChineseEvidence(han)
            // 共享字形的中文句法也能否决纯日文结论；在假名及其他文字处断开，不跨假名拼接汉字。
            || copy.split(/[^\p{Script=Han}\p{P}\p{Z}\p{N}\s]+/u)
                .some(passage => /\p{Script=Han}.*\p{Script=Han}/u.test(passage) && classifyChineseHan(passage) !== undefined)
            ? MIXED
            : identified(['ja'], 'japanese');
    }
    if (counts.Hangul > 0) {
        // 韩文汉字使用传统字形且多为短名词；简体字、汉字多于谚文或出现连续 8 字及以上汉字串时不能证明是韩文。
        let han = '';
        let longestHanRun = 0;
        for (const word of words) {
            if (word.script === 'Han') {
                han += word.text;
                if (word.letters > longestHanRun) longestHanRun = word.letters;
            }
        }
        return hasSimplifiedChineseEvidence(han) || counts.Han > counts.Hangul || longestHanRun >= KOREAN_MAX_HANJA_RUN
            ? MIXED
            : identified(['ko'], 'korean');
    }
    if (chineseScript === 'shared') return identified(['zh-Hans', 'zh-Hant'], 'chinese');
    return chineseScript ? identified([`zh-${chineseScript}`], 'chinese') : unknown('zh');
}

const EMPTY_NAME_MAP: ReadonlyMap<ScriptWord, number> = new Map();
const EMPTY_FOREIGN_SET: ReadonlySet<ScriptWord> = new Set();

function hasAnyLetter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)
            || (code >= 0x4E00 && code <= 0x9FFF)
            || (code >= 0x3041 && code <= 0x3096)
            || (code >= 0x30A1 && code <= 0x30FA)
            || (code >= 0xAC00 && code <= 0xD7A3)) {
            return true;
        }
        if (code >= 0x80) return /\p{L}/u.test(value);
    }
    return false;
}

function identifyUncached(value: string): LanguageIdentification {
    if (!hasAnyLetter(value)) return EMPTY;
    const detectionCopy = createLanguageDetectionCopy(value);
    const words = segmentScriptWords(detectionCopy.text);
    if (words.length === 0) return UNKNOWN;

    const cjkCounts = {Han: 0, Kana: 0, Hangul: 0};
    let hasLatin = false;
    let hasNonLatin = false;
    for (const word of words) {
        if (word.script === 'Latin') {
            hasLatin = true;
        } else {
            hasNonLatin = true;
            if (word.script === 'Han' || word.script === 'Kana' || word.script === 'Hangul') {
                cjkCounts[word.script] += word.letters;
            }
        }
    }

    // 单次计算纯汉字归属并在后续路径间复用（避免在纯汉字和混合中文路径上多次扫描）。
    const chineseScript = cjkCounts.Han > 0 && cjkCounts.Kana === 0 && cjkCounts.Hangul === 0
        ? classifyChineseHan(detectionCopy.text)
        : undefined;

    let embeddedNames: ReadonlyMap<ScriptWord, number> = EMPTY_NAME_MAP;
    let foreignWords: ReadonlySet<ScriptWord> = EMPTY_FOREIGN_SET;
    if (hasLatin && hasNonLatin) {
        const analysis = analyzeEmbeddedLatin(
            detectionCopy.text,
            words,
            detectionCopy.versionedNames,
            chineseScript,
            cjkCounts.Kana > 0,
            cjkCounts.Hangul > 0,
        );
        embeddedNames = analysis.embeddedNames;
        foreignWords = analysis.foreignWords;
    }

    // 主文字按“非名称字母”决定：PDF、OpenAI 这类名称不能把中文句子变成 Latin 文本。
    const weights = new Map<string, number>();
    for (const word of words) {
        const group = writingGroup(word);
        const contributes = word.script !== 'Latin'
            || (!hasNonLatin && (classifyEmbeddedLatinWord(word.text).role === 'prose'
                || (isAcronymWord(word.text) && ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase()))))
            || foreignWords.has(word)
            || (hasNonLatin && !embeddedNames.has(word) && classifyEmbeddedLatinWord(word.text).role === 'prose');
        if (contributes) weights.set(group, (weights.get(group) ?? 0) + word.letters);
    }
    const ranked = [...weights].sort((left, right) => right[1] - left[1]);
    if (ranked.length === 0 || (ranked[1] && ranked[1][1] === ranked[0]![1])) return UNKNOWN;
    const main = ranked[0]![0];

    if (main === 'CJK') {
        return identifyCjk(detectionCopy.text, words, detectionCopy.versionedNames, embeddedNames, foreignWords, cjkCounts, chineseScript);
    }

    const script = main as WritingScript;
    if (hasNonLatin) {
        const embedded = assessEmbeddedWords(words, word => word.script === script, script === 'Latin' ? 0 : detectionCopy.versionedNames, embeddedNames, foreignWords);
        if (embedded.foreignProse) return MIXED;
        const nativeLetters = weights.get(script)!;
        if (script !== 'Latin' && embedded.nameWeight * 2 > nativeLetters) return UNKNOWN;
    }

    const scriptLanguage = SCRIPT_UNIQUE_LANGUAGES[script];
    if (scriptLanguage) {
        const nativeLetters = weights.get(script)!;
        if (nativeLetters < 2 || hasScriptUniqueVeto(script, detectionCopy.text)) return UNKNOWN;
        return identified([scriptLanguage], 'script');
    }
    if (!STATISTICAL_SCRIPTS.has(script)) return UNKNOWN;

    const statisticalScript = script as StatisticalScript;
    const assessment = assessStatisticalLanguage(statisticalScript, statisticalWords(detectionCopy.text, words, statisticalScript));
    if (!assessment.language) return unknown(assessment.bestGuess);
    if (containsForeignSentence(detectionCopy.text, words, statisticalScript, assessment.language)) return MIXED;
    return identified([assessment.language], assessment.reason === 'lexical-only' ? 'lexical-only' : 'statistical');
}

/** 识别文本语言；只以文本为缓存键，目标语言、排除语言或源语言变化都会重新比较而不会复用旧结论。 */
export function identifyTextLanguage(text: string): LanguageIdentification {
    if (text === lastCacheKey) return lastCacheValue!;
    const directHit = identificationCache.get(text);
    if (directHit) {
        identificationCache.delete(text);
        identificationCache.set(text, directHit);
        lastCacheKey = text;
        lastCacheValue = directHit;
        return directHit;
    }
    const value = normalizeLanguageEvidenceText(text);
    if (value.length > CACHEABLE_TEXT_LENGTH) return identifyUncached(value);
    const cached = value === text ? undefined : identificationCache.get(value);
    if (cached) {
        identificationCache.delete(value);
        identificationCache.set(value, cached);
        lastCacheKey = value;
        lastCacheValue = cached;
        return cached;
    }
    const result = identifyUncached(value);
    identificationCache.set(value, result);
    if (identificationCache.size > IDENTIFICATION_CACHE_LIMIT) {
        identificationCache.delete(identificationCache.keys().next().value!);
    }
    lastCacheKey = value;
    lastCacheValue = result;
    return result;
}
