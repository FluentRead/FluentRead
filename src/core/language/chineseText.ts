/**
 * @file src/core/language/chineseText.ts
 *
 * 文件职责：以保守字形与中文词语证据区分简体、繁体、简繁同形和未知的纯汉字正文，供统一语言识别器使用。
 * 主要内容：惰性构建 BMP 汉字 Uint8Array 位标表与按位或合并的补充平面 Map，单遍码点扫描完成简繁冲突、罕见扩展字、粤语口语字/短语标记及与现代日文常用/旧字体互斥的中简/中繁专属字证据判定，对常见简繁正文在进入任何正则前快速返回；对纯共享字形或需语境佐证的汉字正文组合中文操作词、本地保存短语、状态词、请求处置句架、人称情态与心智动词、条件关联、复句关联、时态、语气助词、否定/重叠疑问、补语、「越…越」「很…」「在…里/裡 + 操作」「先…再…」和有界示例引导句，同时保持字形和语言证据分离；导出 classifyChineseHan、hasSimplifiedChineseEvidence 与 hasTraditionalChineseEvidence，并保留日文、韩文排除中文语境所需的保守字形反证规则；hasOppositeChineseScriptForms 按完整简繁位标报告与指定书写体系相反的专属字形，供中文目标的全文段落预检保留简繁转换。
 * 模块边界：本文件属于 core 纯文本算法，只接受调用方已排除其他文字的汉字正文；不处理语言标签、不转换原文、不猜测地区或方言，不读取配置、页面、浏览器、网络或翻译服务。ChineseScript 仅作类型依赖，配置与纯标签消费者无需加载字符表和本模块。
 */

import type {ChineseScript} from './chinese';
import {
    simplifiedOnlyCharactersEncoded,
    traditionalOnlyCharactersEncoded,
    simplifiedChineseEvidenceBitsetEncoded,
} from './chineseVariants';

const BMP_HAN_START = 0x3400;
const BMP_HAN_END = 0x9FFF;

const BIT_HANS = 1;
const BIT_HANT = 2;
const BIT_VARIANT = 4;
const BIT_HANS_CN = 8;
const BIT_HANT_PURE = 16;
const BIT_HANT_VETO = 32;
const BIT_CANTONESE = 64;
const BIT_UNKNOWN_HAN = 128;

// 用可逐对审核的常见字形构造冲突表，包含与日文共享的語、書、測等字。
// 不收录后/後、干/乾、台/臺、里/裡等简体一侧在繁体中仍有独立含义的对应，
// 也不把你、佛、玩等共享字视作简体证据；本表只用于检测，不承担简繁转换。
const scriptPairsSource = `
这這 们們 语語 译譯 设設 为為 说說 从從 对對 还還 样樣 书書 门門 车車 东東
发發 发髮 见見 长長 电電 现現 间間 题題 让讓 气氣 实實 图圖 网網 边邊 变變
进進 选選 级級 应應 标標 经經 简簡 汉漢 龙龍 马馬 鱼魚 鸟鳥 刘劉 吴吳 赵趙
陈陳 张張 听聽 读讀 写寫 学學 国國 体體 测測 试試 时時 钟鐘 话話 广廣 关關
欢歡 业業 专專 丛叢 丝絲 严嚴 个個 丰豐 临臨 丽麗 举舉 义義 乌烏 乐樂 乔喬
习習 乡鄉 买買 乱亂 争爭 亚亞 产產 亲親 亿億 仅僅 价價 众眾 优優 会會 伟偉
传傳 伤傷 伦倫 伪偽 党黨 兴興 养養 军軍 农農 决決 况況 冻凍 净淨 凉涼 减減
凤鳳 凭憑 击擊 创創 别別 则則 刚剛 删刪 剑劍 办辦 务務 动動 励勵 劳勞 势勢
区區 医醫 华華 单單 卫衛 厂廠 厅廳 历歷 压壓 厌厭 县縣 双雙 叠疊 叶葉 号號
启啟 员員 园園 围圍 圆圓 圣聖 场場 块塊 声聲 壳殼 处處 备備 复復 够夠 头頭
夺奪 奖獎 妇婦 妈媽 婴嬰 孙孫 宁寧 宝寶 宠寵 审審 宽寬 宾賓 寻尋 导導 将將
层層 岁歲 岛島 币幣 师師 帐帳 帘簾 带帶 帮幫 庆慶 库庫 庙廟 废廢 开開 异異
弃棄 弯彎 归歸 录錄 当當 忆憶 怀懷 态態 总總 恋戀 恶惡 惊驚 惧懼 惨慘 愿願
戏戲 户戶 执執 扫掃 扬揚 护護 报報 担擔 拟擬 拥擁 择擇 挡擋 挥揮 损損 换換
据據 摄攝 断斷 旧舊 显顯 晓曉 暂暫 术術 机機 杀殺 杂雜 权權 条條 构構 树樹
桥橋 检檢 楼樓 没沒 泪淚 泽澤 洁潔 浅淺 济濟 浓濃 润潤 湾灣 湿濕 满滿 灭滅
灯燈 灵靈 炉爐 点點 爱愛 独獨 狮獅 猪豬 献獻 画畫 盐鹽 监監 盖蓋 盘盤 离離
种種 积積 称稱 稳穩 穷窮 笔筆 签簽 类類 红紅 纸紙 练練 组組 细細 织織 终終
结結 给給 绝絕 统統 继繼 绩績 续續 绿綠 编編 缘緣 缩縮 联聯 胆膽 胜勝 脑腦
脚腳 脸臉 艺藝 节節 苍蒼 苏蘇 苹蘋 药藥 莲蓮 获獲 营營 蓝藍 补補 装裝 裤褲
观觀 规規 视視 览覽 觉覺 计計 认認 记記 讲講 许許 论論 访訪 证證 评評 识識
词詞 诚誠 详詳 该該 误誤 请請 诸諸 诺諾 谋謀 谓謂 谢謝 谨謹 谱譜 贝貝 财財
质質 贵貴 费費 资資 赛賽 赞贊 转轉 轮輪 轻輕 载載 较較 辅輔 辆輛 输輸 辞辭
辩辯 达達 迁遷 过過 运運 远遠 违違 连連 迟遲 适適 递遞 逻邏 遗遺 邻鄰 郑鄭
释釋 钱錢 铁鐵 银銀 链鏈 锁鎖 错錯 镜鏡 闪閃 闭閉 问問 闻聞 阅閱 队隊 阳陽
阴陰 阵陣 际際 陆陸 险險 随隨 隐隱 难難 雾霧 静靜 页頁 顺順 顾顧 预預 领領
频頻 额額 颜顏 风風 飞飛 饭飯 饮飲 馆館 骑騎 骗騙 鸡雞 鸣鳴 鸭鴨 麦麥 齐齊
齿齒 龟龜 与與 两兩 猫貓 数數 确確 来來
`;

// 「于/里/你/它」在繁体中仍有合法用途，不能当作简体证据；「於/裡/妳/牠」可单向证明繁体字形。
const traditionalAlternativeCharacters = '於裡妳牠';
// 中文专用简体字（去重 chineseVariants.ts 已含证据字）：严格与现代日文常用/人名用汉字互斥，日文和韩文正文不会使用。
const simplifiedChineseOnlyCharacters = '这为从对还样电气实图网边选应标刘吴听广欢丽亲众伤时关业动构归档虽办开过运远达头爱离种积稳笔类联胜补风难两确阳阴际隐权术杀报执备复够岁师带帮录怀愿戏泪洁润灵齐龟义乐仅价优兴养势单历压启园圣块妇孙宁币异弃惊挡营迁适递逻穷';
// 保守的繁体中文反证字形，用于假名并存时否决纯日文，避免命中日文人名用旧字体（如「註釈」「脳裡」「渡邊」「慶應」）。
const traditionalVetoEvidenceCharacters = '這們譯與說從對樣發氣點實圖變條經體廣歡專嚴舉眾寫續檔麼嗎妳牠';
// 纯汉字语境下的繁体中文证据：对应日文新字体不同的旧字体及台港专属繁体字，与现代日文常用汉字、日韩常见旧字及简体字严格互斥。
const traditionalPureEvidenceCharacters = `${traditionalVetoEvidenceCharacters}廳兒臺麵處將轉關舊覺覽讓讀聽觀權樂樓歸滿濟灣營獨獻畫盡縣聲藝藥號裝證豐輕辭醫釋鐵險隨隱雙雜靈顯驗黨齊齒龜萬兩傳價劃勸區單圍圓團壓壞壘壯壽夠奧獎寶屆屬巖帶廢彌彈當徑懷戀恆惱惡慘戰戲戶擇擔據擴挾攝數斷晝曉曆榮櫻棧檢橫歐歷殘毆殼澤淨淺濱淚澀溫滯瀧潛濕燒燈爐獸狹獵疊禮稱穩竊肅繪繼總綠緣繩縱纖膽腦臟艷莖莊蟲螢蠻觸賣贊踐遞遲遙鄉釀礦錢鑄閱騷驅驛髮鬥雞鹽麥黃齡`;
// 方言不是书写体系。含常见粤语口语标记或粤语高频短语时不能据繁体字形推断普通话。
const cantoneseMarkerCharacters = '嘅咗哋佢冇嚟喺啲嘢唔咁乜嗰咩噉睇';
const cantonesePhrasePattern = /係咪|點解|邊度|幾時|食飯|返屋企|睇戲/u;

const hanPattern = /\p{Script=Han}/u;
// 「起来/下来」等词语只作为中文语境证据；排除日文「出来高」「陛下来日」「部下来社」「以下来年」等复合词。
const simplifiedDirectionalPattern = /(?<![陛殿部目以])[起下]来(?![日社年週月訪場客店院校賓歴期春夏秋冬世迎])/u;

interface HanTables {
    bmp: Uint8Array;
    astral: Map<number, number>;
}

let cachedHanTables: HanTables | undefined;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE_TABLE = new Int8Array(128);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    BASE64_DECODE_TABLE[BASE64_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase64Bytes(input: string): Uint8Array {
    const out = new Uint8Array((input.length * 3) >> 2);
    let bits = 0;
    let bitCount = 0;
    let outPos = 0;
    for (let i = 0; i < input.length; i += 1) {
        bits = (bits << 6) | BASE64_DECODE_TABLE[input.charCodeAt(i)]!;
        bitCount += 6;
        if (bitCount >= 8) {
            bitCount -= 8;
            out[outPos] = (bits >> bitCount) & 0xff;
            outPos += 1;
        }
    }
    return out;
}

function markCodePoint(tables: HanTables, cp: number, bit: number): void {
    if (cp <= BMP_HAN_END) tables.bmp[cp - BMP_HAN_START]! |= bit;
    // 未命中时 get 返回 undefined，按位或自动按 0 合并，不丢弃既有补充平面标志。
    else tables.astral.set(cp, tables.astral.get(cp)! | bit);
}

function markEncodedRanges(tables: HanTables, encoded: string, bit: number, evidenceBitset?: Uint8Array): void {
    const bytes = decodeBase64Bytes(encoded);
    let pos = 0;
    let prev = 0;
    let index = 0;
    const readVarint = (): number => {
        let value = 0;
        let shift = 0;
        for (;;) {
            const byte = bytes[pos++]!;
            value |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) return value;
            shift += 7;
        }
    };
    while (pos < bytes.length) {
        const header = readVarint();
        const start = prev + (header >>> 1);
        const len = (header & 1) ? readVarint() + 2 : 1;
        for (let k = 0; k < len; k += 1) {
            const flags = evidenceBitset && (((evidenceBitset[index >> 3] as number) >> (index & 7)) & 1)
                ? bit | BIT_HANS_CN
                : bit;
            markCodePoint(tables, start + k, flags);
            index += 1;
        }
        prev = start + len;
    }
}

function markBmpCharacters(tables: HanTables, characters: string, bit: number): void {
    for (let i = 0; i < characters.length; i += 1) {
        tables.bmp[characters.charCodeAt(i) - BMP_HAN_START]! |= bit;
    }
}

function getHanTables(): HanTables {
    if (cachedHanTables) return cachedHanTables;
    const tables: HanTables = {
        bmp: new Uint8Array(BMP_HAN_END - BMP_HAN_START + 1),
        astral: new Map(),
    };
    for (const pair of scriptPairsSource.trim().split(/\s+/u)) {
        tables.bmp[pair.charCodeAt(0) - BMP_HAN_START]! |= BIT_HANS;
        tables.bmp[pair.charCodeAt(1) - BMP_HAN_START]! |= BIT_HANT;
    }
    const evidenceBitset = decodeBase64Bytes(simplifiedChineseEvidenceBitsetEncoded);
    markEncodedRanges(tables, simplifiedOnlyCharactersEncoded, BIT_HANS | BIT_VARIANT, evidenceBitset);
    markEncodedRanges(tables, traditionalOnlyCharactersEncoded, BIT_HANT | BIT_VARIANT);
    markBmpCharacters(tables, traditionalAlternativeCharacters, BIT_HANT);
    markBmpCharacters(tables, simplifiedChineseOnlyCharacters, BIT_HANS_CN);
    markBmpCharacters(tables, traditionalPureEvidenceCharacters, BIT_HANT_PURE);
    markBmpCharacters(tables, traditionalVetoEvidenceCharacters, BIT_HANT_VETO);
    markBmpCharacters(tables, cantoneseMarkerCharacters, BIT_CANTONESE);
    cachedHanTables = tables;
    return tables;
}

function canBeExtraHanCodePoint(cp: number): boolean {
    if (cp > 0xFFFF) return cp >= 0x20000 && cp <= 0x3FFFF;
    if (cp >= 0xF900) return cp <= 0xFAFF;
    return cp <= 0x2FDF || (cp >= 0x3005 && cp <= 0x303B);
}

function scanHanBits(value: string): number {
    const {bmp, astral} = getHanTables();
    let bits = 0;
    for (let offset = 0; offset < value.length;) {
        const cp = value.codePointAt(offset)!;
        const step = cp > 0xFFFF ? 2 : 1;
        if (cp >= BMP_HAN_START && cp <= BMP_HAN_END) bits |= bmp[cp - BMP_HAN_START]!;
        else if (cp >= 0x2E80 && canBeExtraHanCodePoint(cp)) {
            const flag = cp > 0xFFFF ? (astral.get(cp) ?? 0) : 0;
            bits |= flag;
            if (!(flag & BIT_VARIANT) && hanPattern.test(value.slice(offset, offset + step))) bits |= BIT_UNKNOWN_HAN;
        }
        offset += step;
    }
    return bits;
}

// 中文词语同样能确认语境，不能只在所有汉字均为中性字形时才使用：
// 如「清单允许清空，且不再连带拒掉无关偏好的保存」或「登出」「您的更改已保存」；排除日文「不再生」「不再現」。
// 「趨勢」与日文共用，只有简体「趋势」可作这里的中文证据；不能把任意纯 Han 或页面 lang 当作证据。
const sharedChineseEvidencePattern = /新增|不再(?![生現现])|允[许許]|[你您]好|[谢謝]{2}|好的|哈哈|不[错錯]|可以的|太好了|太棒了|真棒|[没沒][问問][题題]|知道了|辛苦了|不客[气氣]|[没沒]事|牛逼|笑死|收到|登[录錄入]|用[户戶]|[邮郵]箱|[关關]注|趋势|[条條]款|[隐隱]私|[浏瀏][览覽]器|[页頁]面|[储儲]存/u;

// 「保存」「設定」「更新」「複製」本身也可能是日文，不能直接当成中文证据。
// 使用中文的操作词及“请 + 动作”“已/正在 + 状态”“保存/下载到本地”等组合；这里只确认语言，简繁仍由字形冲突表决定。
// 不收录品牌、产品或模型名称，未知技术名称也不能凭本表获得中文归属。
const chineseInterfaceEvidencePattern = /确定|[上下]一步|登出|安[装裝]|启用|啟用|[上下][载載]|密[码碼]|[讯訊]息|[选選][单單]|錯誤|系統會|不會|都會|將會|連線|(?:已(?:经|經)?|尚未|正在)(?:完成|保存|更新|[复複][制製]|安[装裝]|[连連]接|[启啟]用|[关關][闭閉])|[请請](?:稍候|重[试試]|[选選][择擇]|使用|[开開][启啟]|[设設](?:置|定)|安[装裝]|[启啟]用|[关關][闭閉])|您的|(?:保存|下载|下載|导出|導出|同步|复制|複製)到本地/u;

// 语法标记必须与主语、谓语或另一关联词组合。变量区只接受有界连续汉字，不跨完整句子寻找关系；
// 所有新增普通话句式均排除日文高频同形词（如「写真撮影完了」「真相了解」「把握/把手」「別動隊/別動作/別再生/別急行」「項目別再検討」「提起来年」）。
const H = '\\p{Script=Han}';
const P = '(?:[我你他她您它](?:[们們])?|大家)';
const CHINESE_GRAMMAR_PATTERNS: readonly RegExp[] = [
    `${P}(?:也|都|[还還]|就)?(?:可以|不能|不要|需要|希望|想要|打算|[应應][该該]|[想先再把])${H}{2,24}`,
    `[请請](?:把|[将將]|先|再|不要)[ \\t]{0,8}${H}{2,24}`,
    `(?:已[经經]|[还還][没沒])[ \\t]{0,8}${H}{1,24}`,
    `(?:如果|要是|只要|若是)${H}{1,24}(?:[，,]${H}{0,8})?(?:就|才|可以|不妨)${H}{1,24}`,
    // 「被害」「被請求者」可属日文；被动式额外要求施事也有人称证据，并以「所」连接谓语。
    `${P}被${P}(?:的${H}{1,8})?所${H}{1,8}`,
    // 完成体须有人称和基本动作，不能因日文「作業完了」「使用完了」中的「了」便确认中文。
    `${P}(?:都|也)?(?:看|吃|喝|走|睡|拿|放|收|做|交|借|忘|找|用|到|等|算|[听聽读讀买買卖賣])${H}{0,8}了`,
    // 「出来/出來」亦见于日文「出来高」等词，泛化补语只接纳前有谓语且不接日文「来日/来年」的「起来/起來」。
    `${H}{1,12}起[来來](?![日社年週月訪場客店院校賓歴期春夏秋冬世迎])`,
    // 「以下」「基本」「一個」也见于日文，只有完整的中文系词与量词关系提供证据；宾语上限 24 字。
    `(?:下面|以下)是一[个個]${H}{1,24}(?!${H})`,
    // 普通话句末语气词（前有两字汉字，避免误伤「吶喊」等词中出现，定长量词避免长串回溯）。
    `${H}{2}[吗嗎呢吧啊啦呀哦喔啥嘛呐吶](?:[^${H}]|$)`,
    // 普通话疑问/情态短语、程度感叹（排除日文「完了/終了/写真/了解/了承」）、动词正反问、「V一V」及「越…越」「很…」。
    `(?:可不可以|有没有|有沒有|是不是|能不能|要不要|会不会|會不會|怎么|怎麼|什么|什麼|为什么|為什麼|为啥|為啥|一[会會][儿兒]|越${H}{1,4}越|很${H}|(?:太|(?<![写寫])真)${H}{1,4}(?<![完終终滿満修])了(?![解承知])|([好行对對去来來大小多少高低慢累贵貴难難怕懂想敢管算值错錯吃喝看听聽买買卖賣找等走做给給问問说說写寫读讀留拿放收开关開關回带帶帮幫换換改冷热熱远遠近早晚忙饿餓困疼痛美烦煩急稳穩准準像够夠配怪真假亮暗熟顺順灵靈爽])不\\1|([看听聽说說问問想试試等走坐找查算聊谈談读讀写寫洗歇尝嘗笑猜帮幫换換改调調测測练練玩逛动動选選])一\\2)`,
    // 非人称「把」处置句（排除日文「把握/把持/把手」）、祈使否定「别/別」（排除日文「〜別」「別動隊/別動作/別再生/別急行」）及人称心智动词。
    `(?:不要把${H}{1,12}|把(?![握持手])[ \\t]{0,4}${H}{1,12}(?:放|留|收|拿|带|帶|给|給|做|改|存|关|關|打|装|裝|送|写|寫|交|传|傳)|(?:^|[^${H}]|[我你他她您它们們家请請就也还還都可])[别別](?:忘了|[动動](?![隊队機机作向])|急(?!行)|怕|管(?![轄辖理])|[说說]|再(?![検檢討讨確确認认計计利生現现])|去|[乱亂])|${P}(?:只是|一直|不想|[记記]得|[觉覺]得|知道|以[为為])${H}{1,20})`,
    // 有界普通话复句关联结构及「在…里/裡 + 操作」「先 + 动作…再…」。
    `(?:[虽雖]然${H}{1,24}[，,]${H}{0,8}但|因[为為]${H}{1,24}[，,]${H}{0,8}所以|(?:不[仅僅]|不但)${H}{1,24}[，,]${H}{0,8}(?:而且|[还還])|既然${H}{1,24}[，,]${H}{0,8}就|(?:不管|[无無][论論])${H}{1,24}[，,]${H}{0,8}都|一直${H}{1,24}[，,]直到|先${H}{1,12}[，,]${H}{0,8}再${H}{1,12}|先(?:拉取|把|将|將|从|從|用|在|检查|檢查|确认|確認|备份|備份|清理|停止|关闭|關閉|启动|啟動|打开|打開|安装|安裝|更新|下载|下載)${H}{1,10}再${H}|在[^\\n。！？]{1,24}[里裡](?:修改|查看|配置|设置|設置|添加|删除|刪除|找到|打开|打開|保存|编辑|編輯|输入|輸入|选择|選擇|启用|啟用|关闭|關閉))`,
].map((source) => new RegExp(source, 'u'));

function hasChineseGrammarEvidence(value: string): boolean {
    return CHINESE_GRAMMAR_PATTERNS.some((pattern) => pattern.test(value));
}

export function hasSimplifiedChineseEvidence(value: string): boolean {
    const bits = scanHanBits(value);
    return Boolean(bits & BIT_HANS_CN)
        || Boolean(bits & BIT_HANS) && chineseInterfaceEvidencePattern.test(value);
}

/**
 * 段落正文是否出现与指定书写体系相反的专属字形。直接检查完整简繁位标（BIT_HANT / BIT_HANS），
 * 不依赖日文反证子集或词语证据，供中文目标的全文段落跳过判断保留简繁转换：简体目标下出现
 * 任意繁体专属字形（如「關於、開發、網路、軟體、系統」）的段落仍可请求翻译，反之亦然。
 * 本函数不改变原文、不识别语言，也不访问配置、页面或网络。
 */
export function hasOppositeChineseScriptForms(value: string, script: ChineseScript): boolean {
    const bits = scanHanBits(value);
    return Boolean(bits & (script === 'Hans' ? BIT_HANT : BIT_HANS));
}

export function hasTraditionalChineseEvidence(value: string): boolean {
    const bits = scanHanBits(value);
    return Boolean(bits & BIT_HANT_VETO)
        || Boolean(bits & BIT_HANT) && chineseInterfaceEvidencePattern.test(value);
}

/**
 * 只分析汉字：返回明确的简体/繁体、简繁同形中文（shared）或未知。调用方必须事先排除外语正文、
 * 假名、谚文及其他文字；这里不会把「日本国立大学」这类只含共享汉字的文本当成中文。
 */
export function classifyChineseHan(value: string): ChineseScript | 'shared' | undefined {
    const bits = scanHanBits(value);
    if ((bits & (BIT_CANTONESE | BIT_UNKNOWN_HAN)) || cantonesePhrasePattern.test(value)) return undefined;
    const hasHans = Boolean(bits & BIT_HANS);
    const hasHant = Boolean(bits & BIT_HANT);
    if (hasHans && hasHant) return undefined;
    if (hasHans && (bits & BIT_HANS_CN)) return 'Hans';
    if (hasHant && (bits & BIT_HANT_PURE)) return 'Hant';
    if (hasHans && simplifiedDirectionalPattern.test(value)) return 'Hans';
    const hasEvidence = sharedChineseEvidencePattern.test(value)
        || chineseInterfaceEvidencePattern.test(value)
        || hasChineseGrammarEvidence(value);
    if (!hasHans && !hasHant) return hasEvidence ? 'shared' : undefined;
    return hasEvidence ? (hasHans ? 'Hans' : 'Hant') : undefined;
}
