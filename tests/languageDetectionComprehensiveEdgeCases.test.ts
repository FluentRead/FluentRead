/**
 * @file tests/languageDetectionComprehensiveEdgeCases.test.ts
 * 覆盖 Issue #1464 / #1337、多行社媒与 Twitter/X DOM、英语与 26 种主流目标语、近亲语对称性、
 * 误跳过红队对抗边界、ReDoS 线性性能约束，以及语言识别/补充预检/文本提取/结果校验的完整分支边界。
 */
import {describe, expect, it} from 'vitest';
import {parseHTML} from 'linkedom';
import {detectlang, shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {clearLanguageIdentificationCache, identifyTextLanguage} from '@/src/core/language/identify';
import {classifyChineseHan} from '@/src/core/language/chineseText';
import {getSupplementalLanguageCandidate} from '@/src/core/language/supplement';
import {createLanguageDetectionCopy} from '@/src/core/language/technicalTokens';
import {extractTranslationText} from '@/src/core/translation/text';
import {isClearlyWrongLanguageResponse, isLikelyUntranslatedResponse} from '@/src/core/translation/resultValidation';
import {hasDistinctTargetTranslation} from '@/src/core/translation/targetResult';

const languageDomOptions = {includeInlineCodeForLanguage: true} as const;

function assertSkipsSameAndExcluded(text: string, target: string, foreignTarget: string): void {
    expect(shouldSkipTranslationForTarget(text, target), `expected skip for ${target}: ${text}`).toBe(true);
    expect(shouldSkipTranslationForTarget(text, foreignTarget, [target]), `expected excluded skip for [${target}]: ${text}`).toBe(true);
    expect(shouldSkipTranslationForTarget(text, foreignTarget), `expected translate for ${foreignTarget}: ${text}`).toBe(false);
}

describe('Issue #1464 与中文社媒/多行/DOM 边缘场景', () => {
    const issue1464Exact = 'Gemini 黑五活动\n\n建议直接申请吉尼斯\n\n史上让最多用户当小丑的营销🤡';

    it.each([
        issue1464Exact,
        'Gemini 黑五活动\n建议直接申请吉尼斯\n史上让最多用户当小丑的营销🤡',
        'Gemini 黑五活动 建议直接申请吉尼斯 史上让最多用户当小丑的营销🤡',
        'Gemini：这次黑五活动确实把老用户整不会了',
        '如果用 Gemini，速度会快很多，而且额度也够日常使用',
        '最近用（Gemini）和【Claude】做对照测试，体验差距很明显',
        '这次更新同时支持 React/Vue 与 Go/Rust 生态的常用构建工具',
        '这个频道的 UP 主剪辑节奏越来越专业了，根本停不下来',
        '我们公司 IT 部门今天把整个内网迁移到了新网关',
        '今年 US 市场对生成式模型的定价调整非常频繁',
        'Samsung Galaxy 折叠屏折痕控制得越来越好了',
        '刚刚试了 Gemini Pro 和 Claude Opus 模型，响应速度确实快了不少',
        '今年打算把旧手表换成 Apple Watch SE，续航更省心',
        '实测 Apple\'s 新芯片在本地推理场景下功耗控制很稳',
        '1. Gemini 降价了\n2. Claude 涨价了\n3. 建议再观望几天再决定订阅方案',
        '今日话题 #OpenSource 社区讨论非常热烈，大家都在关注 $NVDA 最新财报表现',
        '什么样的行为会让你被 gemini（以及谷歌）封号？我是真心在用 gemini，所以不会去那边问',
        '如果大家都在用 cursor（或者 antigravity）写项目，迁移成本其实比想象低很多',
        '确实，human driven 怎么界定最终还是 Google 说了算，我们没法保证。',
        '这个工具主打 open source 路线，社区讨论非常活跃。',
        '社区讨论里大家提到用 cosplay A/ 风格做演示，效果比预期自然很多。',
        '这套流程可以先准备 plan B，同时保留原有方案作为兜底。',
        '如果主方案受限，plan B 也能顺利接管后续流程。',
        '当前角色在榜单里稳居 tier-S 级别，强度非常稳定。',
        '这次漫展支持 cosplay/角色扮演 主题摄影，大家都可以参与。',
    ])('中文社媒与混合品牌帖文在简体目标及排除列表下均跳过：%s', text => {
        assertSkipsSameAndExcluded(text, 'zh-Hans', 'en');
    });

    it('Twitter/X React Native Web 内联 div、br 与 Twemoji img 提取副本保持完整句子并跳过同目标', () => {
        const {document} = parseHTML(
            '<div data-testid="tweetText">'
            + '<div style="display:inline">Gemini </div>'
            + '<div style="display:inline">黑五活动</div><br><br>'
            + '<span>建议直接申请吉尼斯</span><br><br>'
            + '<span>史上让最多用户当小丑的营销</span><img alt="🤡">'
            + '</div>',
        );
        const tweet = document.querySelector('[data-testid="tweetText"]')!;
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: (element as HTMLElement).style?.display || (element.tagName === 'DIV' ? 'block' : 'inline'),
                whiteSpace: 'pre-wrap',
            }),
        });
        const copy = extractTranslationText(tweet, undefined, undefined, languageDomOptions);
        expect(copy).toContain('Gemini 黑五活动');
        expect(copy).not.toContain('Gemini \n黑五活动');
        assertSkipsSameAndExcluded(copy, 'zh-Hans', 'en');
    });

    it('普通 white-space 折叠文本节点软换行与裸 CR，pre-wrap 与无样式文档保留换行，img 节点不制造断行', () => {
        const makeCopy = (html: string, whiteSpace: string | undefined) => {
            const {document} = parseHTML(html);
            Object.defineProperty(document.defaultView, 'getComputedStyle', {
                configurable: true,
                value: () => ({display: 'inline', whiteSpace: whiteSpace ?? ''}),
            });
            return extractTranslationText(document.querySelector('p')!, undefined, undefined, languageDomOptions);
        };
        expect(makeCopy('<p>Gemini\n黑五活动\r建议直接申请吉尼斯</p>', 'normal')).toBe('Gemini 黑五活动 建议直接申请吉尼斯');
        expect(makeCopy('<p>第一行\n第二行</p>', 'pre-wrap')).toBe('第一行\n第二行');
        expect(makeCopy('<p>第一行\r\n第二行</p>', '')).toBe('第一行\r\n第二行');
        expect(makeCopy('<p>Hello <img alt=""> world</p>', 'normal')).toBe('Hello world');
    });
});

describe('Issue #1337、中文技术文档、反引号与繁体中文召回', () => {
    it.each([
        '在 config 文件里修改代理端口',
        '需要打开 debug 模式查看日志',
        '我使用 markedit 的 file explorer 打开文件列表，希望以 tab 方式打开。',
        '在提交前加上校验 hook，防止格式错误混入仓库',
        '页面滚动时做了节流和 debounce，低配设备也不再掉帧',
        '这个接口返回的是标准 stream，前端可以逐字渲染结果',
        '如果本地开了 proxy，请求超时时间建议适当调大一点',
        '我在 macOS 上用 Chrome 130 复现了这个 issue，Windows 上暂时正常',
        '重构了 fetch 请求封装，统一处理 retry 和 timeout 异常',
        '并发调度遇到超时触发 retry 机制，避免请求直接失败',
        '当用户切换 dark/light 主题时，侧边栏边框颜色没有同步更新',
        '如果遇到 merge conflict，先拉取最新主干再逐行解决',
        '系统设置里终于支持自动跟随系统的 dark mode 了',
        '我已经提了一个 pull request，有空的话帮忙评审一下',
        '排查了半天发现是 cold start 导致首条请求特别慢',
        '这次重构主要解决长时间挂机后 memory leak 排查困难的问题',
        '这个特性目前还在 feature flag 后面，需要手动开启',
        '发布说明里提到了 breaking change，升级前请仔细阅读',
        '修复了在 `v2.4.1` 版本下开启 `cache` 后偶发白屏的问题',
        '建议在 `package.json` 里锁定 `node` 版本，避免团队成员环境不一致',
        '运行 `pnpm test` 全部通过，没有引入新的类型报错',
        '在 `timeout` 回调中清理残留定时器，防止页面卸载后继续触发',
        '用 Google 登录',
        '绑定 Notion 账号',
        '保存到本地',
        '继续使用 Apple',
    ])('中文技术与界面文本跳过简体目标：%s', text => {
        assertSkipsSameAndExcluded(text, 'zh-Hans', 'en');
    });

    it.each([
        '用 iPhone 16 Pro 拍夜景的細節保留得比上一代自然很多',
        '遇到 timeout 錯誤時，系統會自動等待三秒後重新嘗試連線',
        '這次更新解決了瀏覽器擴充功能在深色模式下的版面閃爍問題',
    ])('标准繁体中文跳过繁体目标且在简体目标下保留繁转简：%s', text => {
        assertSkipsSameAndExcluded(text, 'zh-Hant', 'en');
        expect(shouldSkipTranslationForTarget(text, 'zh-Hans')).toBe(false);
    });
});

describe('英语作为目标语言的完整场景（缩略词、全大写、借词与多句）', () => {
    it.each([
        "You're all set!",
        "We couldn't find any matching results for your search query.",
        "This page isn't available right now, so please try again later.",
        "You don't have permission to modify this workspace setting.",
        "I haven't received the confirmation link in my inbox yet.",
        "Let's review the migration checklist before merging the pull request.",
        'THIS IS A TEST MESSAGE FOR YOU',
        'DO NOT CLOSE THIS BROWSER TAB WHILE SAVING',
        'PLEASE READ CAREFULLY BEFORE CONTINUING',
        'We met at a small café near the station.',
        'Even a naïve benchmark clearly shows a large difference in peak memory usage.',
        'I sat at a quiet café and updated my résumé before submitting the job application.',
        'Engineers from Zürich and Montréal collaborated on the open-source compiler release this spring. Early benchmarks show a twenty percent reduction in cold build times for large repositories.',
        'Our team shipped the new #coding workflow alongside $NVDA telemetry dashboards today.',
        'Please check the settings before closing the browser window.',
    ])('地道英语文本跳过 en 目标与排除列表：%s', text => {
        assertSkipsSameAndExcluded(text, 'en', 'zh-Hans');
    });

    it.each([
        'We went to the station and heard someone say très rapidement while walking past.',
        'Please read the note saying über alles before entering the conference hall.',
        'Our engineering team reviewed the release notes and documentation carefully across every platform before publishing the update, and someone added proszę bardzo at the end of the checklist.',
        'Our engineering team reviewed the release notes and documentation carefully across every platform before publishing the update for desktop and mobile users, and someone wrote Straße groß in the margin of the report.',
        'Our engineering team reviewed the release notes and documentation carefully across every platform before publishing the update for desktop and mobile users, and someone wrote teşekkür ederim in the closing note.',
    ])('英语中混入外语功能词或非借词变音符号时拒绝误跳过 en：%s', text => {
        expect(shouldSkipTranslationForTarget(text, 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget(text, 'zh-Hans', ['en'])).toBe(false);
    });
});

describe('26 语种召回与近亲语种对称防误跳', () => {
    it.each([
        ['ja', 'これは最新のアップデート内容を確認するための日本語の説明文です。', 'en'],
        ['ko', '이 문서는 최신 업데이트 내용을 확인하기 위한 한국어 안내입니다.', 'en'],
        ['de', 'Diese neue Funktion verbessert die Lesbarkeit auf allen unterstützten Webseiten deutlich.', 'en'],
        ['fr', 'Cette nouvelle mise à jour améliore nettement la détection automatique de la langue.', 'en'],
        ['es', 'Esta actualización mejora el rendimiento y evita traducciones duplicadas innecesarias.', 'en'],
        ['pt', 'Os termos personalizados do glossário permanecem protegidos durante todo o processo.', 'es'],
        ['it', 'Ho aggiornato il progetto su GitHub e verificato il comportamento su macOS e Windows.', 'es'],
        ['it', 'La nuova promozione di Gemini ha fatto discutere tantissimo tutta la community oggi.', 'fr'],
        ['nl', 'Deze nieuwe versie versnelt de taaldetectie en voorkomt dubbele vertalingen op elke pagina.', 'de'],
        ['sv', 'Kontrollera din internetanslutning och försök igen om sidan inte laddas korrekt.', 'da'],
        ['da', 'Vi har netop udgivet en ny version af udvidelsen. Den gør sproggenkendelsen hurtigere og retter flere mindre fejl i brugerfladen.', 'nb'],
        ['nb', 'En ny oppdatering er nå tilgjengelig for alle brukere. Den forbedrer ytelsen og retter flere feil i mørk modus.', 'da'],
        ['pl', 'Twoje zmiany zostały pomyślnie zapisane. Odśwież stronę, aby kontynuować.', 'cs'],
        ['cs', 'Právě jsme vydali novou aktualizaci rozšíření. Zlepšuje rozpoznávání jazyka a opravuje několik drobných chyb.', 'sk'],
        ['cs', 'Připravili podrobný přehled zpráv čtenářům.', 'sk'],
        ['tr', 'Yeni sürüm artık tüm kullanıcılar için yayında. Dil algılama performansı artırıldı ve karanlık mod hataları giderildi.', 'en'],
        ['ru', 'Вышло свежее обновление расширения. Оно ускоряет определение языка и уменьшает количество лишних сетевых запросов.', 'uk'],
        ['uk', 'Ваші зміни успішно збережено. Будь ласка, оновіть сторінку.', 'ru'],
        ['bg', 'Вашите промени бяха запазени успешно. Моля, презаредете страницата.', 'sr'],
        ['bg', 'Моля, проверете интернет връзката си.', 'sr'],
        ['sr', 'Ђаци вежбају ћирилицу у школи.', 'bg'],
        ['ar', 'تم تحديث الإضافة لتحسين سرعة اكتشاف اللغة ومنع الترجمة المكررة في جميع الصفحات.', 'fa'],
        ['hi', 'यह नया अपडेट भाषा पहचान की गति को बढ़ाता है और अनावश्यक दोहरे अनुवाद को रोकता है।', 'mr'],
        ['vi', 'Bản cập nhật mới giúp tăng tốc độ nhận diện ngôn ngữ và ngăn chặn việc dịch lặp lại.', 'en'],
        ['id', 'Pembaruan terbaru kini sudah tersedia untuk semua pengguna. Versi ini mempercepat deteksi bahasa dan memperbaiki tampilan mode gelap.', 'ms'],
        ['ms', 'Sila semak sambungan internet anda sekarang dan muat semula halaman ini.', 'id'],
        ['th', 'การอัปเดตใหม่นี้ช่วยเพิ่มความเร็วในการตรวจจับภาษาและป้องกันการแปลซ้ำ', 'en'],
        ['el', 'Αυτή η νέα ενημέρωση βελτιώνει σημαντικά την ταχύτητα ανίχνευσης γλώσσας.', 'en'],
        ['he', 'העדכון החדש משפר משמעותית את מהירות זיהוי השפה ומונע תרגום כפול.', 'en'],
    ] as const)('%s 原生文本跳过同目标且不跳过近亲目标 %s', (target, text, rival) => {
        assertSkipsSameAndExcluded(text, target, rival);
    });

    it.each([
        ['sk', 'cs', 'Všetci členovia nášho tímu dnes pracovali na tom aby sme stihli dokončiť tento projekt do večera.'],
        ['nn', 'nb', 'Vi skal alltid arbeide saman over lang tid mot dette målet, og ingen vil stoppe oss her eller der.'],
        ['nn', 'da', 'Alle som vil reisa tilbake mot nord over fjellet må ha med seg varme klede og god mat.'],
        ['af', 'nl', 'Dit was al donker toe ons uit die gebou kom en na huis stap langs die stil straat.'],
    ] as const)('近亲语种 %s 绝不误跳过目标 %s', (_sourceLang, rivalTarget, text) => {
        expect(shouldSkipTranslationForTarget(text, rivalTarget)).toBe(false);
        expect(shouldSkipTranslationForTarget(text, 'zh-Hans', [rivalTarget])).toBe(false);
    });

    it('补充预检对无词法优势的近亲语种保持保守，只放行有清晰分差或词法领先的候选', () => {
        // 1. nl/af 0/0 平局 -> undefined
        expect(getSupplementalLanguageCandidate(
            'Wetenschappelijke onderzoekers verzamelen betrouwbare gegevens rondom historische gebouwen tijdens langdurige veldtochten buiten drukke steden richting kustgebieden.',
        )).toBeUndefined();
        // 2. id/ms 候选分高于近亲但近亲分差 <= 0.15 -> undefined
        expect(getSupplementalLanguageCandidate(
            'Arsitektur eksperimental secara menggabungkan analisis semantik evaluasi struktural validasi deterministik pengukuran performa kontrol kualitas manajemen sumber daya dokumentasi sistem teknologi informasi.',
        )).toBeUndefined();
        // 3. Malay 含共享词 dapat 不再误给 id 词法领先 -> undefined
        expect(getSupplementalLanguageCandidate(
            'Kerajaan negeri membina jalan raya baru supaya rakyat dapat bergerak dengan cepat dan selamat pada setiap hari.',
        )).toBeUndefined();
        // 4. Galician 与 Portuguese 词法打平且处于 es/pt/gl/ca 近亲组 -> undefined
        expect(getSupplementalLanguageCandidate(
            'Este documento explica como configurar a aplicación paso a paso para mellorar o rendemento diario de todos os usuarios.',
        )).toBeUndefined();
        // 5. nl 词法高于 af 且无近亲在 0.15 内 -> 'nl'
        expect(getSupplementalLanguageCandidate(
            'Wetenschappelijke onderzoekers verzamelen betrouwbare gegevens om historische gebouwen tijdens langdurige veldtochten buiten drukke steden richting kustgebieden.',
        )).toBe('nl');
        // 6. id 具有明确 functionWordLeader -> 'id'
        expect(getSupplementalLanguageCandidate(
            'Arsitektur eksperimental tersebut menggabungkan analisis semantik secara evaluasi struktural validasi deterministik kontrol kualitas manajemen dokumentasi.',
        )).toBe('id');
    });
});

describe('红队对抗：零误跳过安全边界与线性性能保障', () => {
    it.each([
        ['zh-Hans', '第一行中文很长很长很长。\nHELLO'],
        ['zh-Hans', '第一行中文很长很长很长。\nOpenAI'],
        ['zh-Hans', '这段中文说明中间出现了 HELLO 请大家留意这个词。'],
        ['zh-Hans', '这段中文说明中间出现了 THANKS 请大家留意这个词。'],
        ['zh-Hans', '这段中文说明中间出现了 THE 请大家留意这个词。'],
        ['zh-Hans', '这是一个很长的中文段落内容\uFFFDHELLO'],
        ['ja', 'この案内には HELLO と大きく書かれています。'],
        ['ko', '이 안내문에는 HELLO 라고 크게 적혀 있습니다.'],
        ['zh-Hans', '这个系统界面上写着 OK STOP 提示信息请大家注意。'],
        ['zh-Hans', '这个系统界面上写着 APP WARNING 提示信息请大家注意。'],
        ['zh-Hans', '我们的 APP 今天限时 BIG SALE 促销活动马上开始。'],
        ['zh-Hans', '这个 API 文档提醒大家 SAVE MONEY 非常划算。'],
        ['zh-Hans', '我们的 APP 页面上推出了 BIG-SALE-TODAY 限时特惠活动。'],
        ['zh-Hans', '这个页面上显示了 Save Changes 提示请用户确认保存。'],
        ['zh-Hans', '这个应用程序最近一直 run fast 并且总是 work well。'],
        ['zh-Hans', '这个页面提醒用户 save changes 然后再退出当前系统。'],
        ['zh-Hans', '每天下班后直接 go home 并且好好 sleep well。'],
        ['zh-Hans', '我想先去 sleep，明天早上还要早起赶车。'],
        ['zh-Hans', '这个短语的意思是 big sale，常见于商场促销广告。'],
        ['zh-Hans', '中文技术文档通常将这个概念译作 fallback 来处理异常。'],
        ['zh-Hans', '请将这段中文翻译成 save changes 以便测试接口。'],
        ['zh-Hans', '这是一段很长的中文说明，Error 500 Failed 请尽快排查原因。'],
        ['zh-Hans', '这是一段很长的中文说明，Warning 2 Broken 请检查日志。'],
        ['zh-Hans', '这是一段很长的中文说明，Chrome 120 Please 请确认行为。'],
        ['zh-Hans', '这是一段很长的中文说明，Help.Me 请尽快回复。'],
        ['zh-Hans', '这是一段很长的中文说明，Let.Go 请仔细查看说明内容。'],
        ['zh-Hans', '这是一段很长的中文说明，Save(changes) 请仔细查看说明内容。'],
        ['zh-Hans', '这是一段很长的中文说明，Hello(world) 请仔细查看说明内容。'],
        ['zh-Hans', '这是一段很长的中文说明，-Welcome -everyone 请仔细查看。'],
        ['zh-Hans', '这是一段很长的中文说明，--please-translate-this-sentence 请处理。'],
        ['zh-Hans', '这是一段很长的中文说明，please-click-here-1 请处理。'],
        ['zh-Hans', '这是一段很长的中文说明，plan I 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，I plan 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，a plan 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，A plan 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，save A 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，“cosplay A/”后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，英文原文：cosplay A/ 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，今天准备尝试 cosplay A'],
        ['zh-Hans', 'cosplay A 已经成为本次活动中最常见的讨论话题。'],
        ['zh-Hans', '这是一段很长的中文技术说明，当前系统暂不支持 fallback/A 切换。'],
        ['zh-Hans', '进入菜单后 press X 即可立即确认当前选择。'],
        ['zh-Hans', '靠近交互点时 hold E 可以打开隐藏宝箱。'],
        ['zh-Hans', '根据当前配置 get X 就能拿到对应参数值。'],
        ['zh-Hans', '这是一段很长的中文说明，das B 后面还有完整内容。'],
        ['zh-Hans', '这是一段很长的中文说明，les B 后面还有完整内容。'],
        ['zh-Hans', 'save/保存当前页面数据后即可安全退出系统。'],
        ['zh-Hans', 'Warning/警告：请勿在保存过程中关闭当前浏览器标签页。'],
        ['zh-Hans', 'Important/重要提示：请先检查当前配置后再继续操作。'],
        ['zh-Hans', '社区讨论里大家提到用 press button/ 确认就能立刻生效。'],
        ['ja', 'メニューを開いたら press X で確定してください。'],
        ['ko', '메뉴를 연 다음 press X 를 눌러 선택을 확정하세요.'],
        ['ru', 'Warning/Внимание, вышло свежее обновление расширения. Оно ускоряет определение языка и уменьшает количество лишних сетевых запросов.'],
        ['zh-Hans', '陛下来日'],
        ['zh-Hans', '部下来社'],
        ['zh-Hans', '以下来年'],
        ['zh-Hans', '提起来年'],
        ['zh-Hans', '真相了解'],
        ['zh-Hant', '太郎了承'],
        ['zh-Hans', '不再生'],
        ['zh-Hant', '把手交換'],
        ['zh-Hant', '別動作'],
        ['zh-Hant', '別急行'],
        ['zh-Hant', '花崗岩'],
        ['zh-Hant', '懶惰'],
        ['zh-Hant', '註釈'],
        ['zh-Hant', '慶應義塾'],
        ['zh-Hant', '國學院大學'],
        ['zh-Hant', '大韓民國'],
        ['zh-Hant', '你去邊度食飯？幾時返屋企？點解睇下先？'],
        ['zh-Hant', '係咪今日去行街買衫睇戲食宵夜？'],
        ['fr', 'Nous sommes très heureux de vous présenter cette nouvelle version. This extension helps readers understand foreign articles quickly.'],
        ['de', 'Diese neue Funktion verbessert die Lesbarkeit erheblich. This extension helps readers understand foreign articles quickly.'],
        ['es', 'Esta actualización mejora el rendimiento en todos los sitios. This extension helps readers understand foreign articles quickly.'],
        ['en', 'This extension helps readers understand foreign articles quickly. It preserves the original layout on every page. Bonjour monde!'],
        ['en', 'This extension helps readers understand foreign articles quickly. It preserves the original layout on every page. Es ist gut.'],
        ['en', 'This extension helps readers understand foreign articles quickly. It preserves the original layout on every page. Je suis ici.'],
        ['en', 'This extension helps readers understand foreign articles quickly. It preserves the original layout on every page. No me digas eso.'],
        ['en', 'I will finish the first part of the project today, und du kannst den zweiten Teil morgen erledigen.'],
        ['es', 'Please check the updated schedule today, pero recuerda que los cambios son definitivos.'],
        ['en', 'The letter reads "Muchas gracias por todo tu apoyo amigo" at the bottom of the first page.'],
    ] as const)('对抗样例绝不误跳过 %s：%s', (target, text) => {
        expect(shouldSkipTranslationForTarget(text, target)).toBe(false);
        expect(shouldSkipTranslationForTarget(text, 'th', [target])).toBe(false);
    });

    it.each([
        'この文書の註釈を確認してください。',
        'その記憶が脳裡に浮かびます。',
        '渡邊さんの資料を確認してください。',
        '慶應義塾大学の案内ページです。',
        '陛下来日のニュースを読みました。',
        '太郎了承の連絡が届きました。',
    ])('含常见旧字体或同形汉字的正常日文句子稳定识别为 ja，不被误判为 mixed：%s', text => {
        expect(identifyTextLanguage(text)).toMatchObject({status: 'identified', languages: ['ja']});
        assertSkipsSameAndExcluded(text, 'ja', 'zh-Hans');
    });

    it('32k 连续共享汉字不发生正则回溯，在线性时间内完成', () => {
        const longSharedHan = '我'.repeat(32_768);
        const start = performance.now();
        expect(classifyChineseHan(longSharedHan)).toBeUndefined();
        expect(performance.now() - start).toBeLessThan(200);
    });
});

describe('语言识别与结果校验的完整分支覆盖边界', () => {
    it('覆盖 identify.ts 的锚点窗口、标签、技术角色、包装小写术语与多句统计分支', () => {
        clearLanguageIdentificationCache();
        // >260 字符单句：API 锚点落在 ±128 字符窗口外（word.end < minStart 与 word.start > maxEnd）
        const pad = '中文说明内容保持连续且完整记录系统行为变化情况'.repeat(7);
        expect(shouldSkipTranslationForTarget(`已启用 API 接口，${pad}，调用 FOO BAR 完成校验，${pad}，再次确认 API 状态。`, 'zh-Hans')).toBe(false);

        // 单句内含两种非 Latin 文字（Han + 更短的 Cyrillic）及 Latin 词
        expect(identifyTextLanguage('这是一段中文说明 при API 补充内容。').status).toBe('mixed');

        // #Hashtag 拒绝对话词与边界词；$TICKER 正常计入
        expect(shouldSkipTranslationForTarget('这段完整的中文段落讨论 #please 标签用法。', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('这段完整的中文段落讨论 #error 标签用法。', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('这段完整的中文段落关注 $NVDA 季度表现。', 'zh-Hans')).toBe(true);

        // 单词普通 TitleCase：边界词 Error 无技术角色拒绝、有技术角色放行；逗号夹带、连字符小写后缀与非标点分隔拒绝
        expect(shouldSkipTranslationForTarget('这段完整的中文正文提到了 Error 这个现象。', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('这段完整的中文正文记录控制台 Error 日志。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('这是中文说明，Apple，继续补充完整内容。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('这段完整的中文说明使用了 Google-cloud 服务完成部署。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('这段完整的中文正文。\nApple — 好的', 'zh-Hans')).toBe(false);

        // 规则 5a/5b 中的 format + 顿号 / 链路
        expect(shouldSkipTranslationForTarget('请配置当前服务的 json、parser 参数选项。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('缓存字段通过 json→stream 链路处理完成。', 'zh-Hans')).toBe(true);

        // 规则 6：单侧包装小写词、句首/句末/逗号后小写词、锚定头词（含通用缩写与未知全大写）与句首/逗号后双词
        expect(shouldSkipTranslationForTarget('这是一段完整的中文技术说明 (debounce)。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('(debounce) 这是一段完整的中文技术说明。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('请先检查缓存字段，debounce 生效后再继续执行。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('debounce 用于限制高频触发时的回调次数。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('debounce，用于限制高频触发时的回调次数。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('这段中文文档介绍了 API client 的调用方式。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('这段中文文档介绍了 FOO client 的调用方式。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('これは新しい API client を使う手順の説明です。', 'ja')).toBe(true);
        expect(shouldSkipTranslationForTarget('これは新しい FOO client を使う手順の説明です。', 'ja')).toBe(true);
        expect(shouldSkipTranslationForTarget('この企画では plan B を用意してから進行します。', 'ja')).toBe(true);
        expect(shouldSkipTranslationForTarget('이 일정에서는 plan B 를 먼저 준비해 두는 편이 안전합니다.', 'ko')).toBe(true);
        expect(shouldSkipTranslationForTarget('这段中文说明主要介绍页面性能与 lazy-loading。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('dark mode 已经成为这款浏览器的默认主题设置。', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('本次系统升级之后，dark mode 已经支持自动切换。', 'zh-Hans')).toBe(true);

        // statisticalWords：纯社交标签回退 fallback
        expect(identifyTextLanguage('#coding #news').status).toBe('unknown');
        expect(detectlang('We track $NVDA and #coding trends every single week in our newsletter.')).toBe('en');

        // containsForeignSentence：仅末尾逗号单句、引号内英语与外语长句、短外语问候与强段落匹配
        expect(shouldSkipTranslationForTarget('This is a clean English sentence without any foreign clauses at all,', 'en')).toBe(true);
        expect(shouldSkipTranslationForTarget('The guide mentions "short phrase" when describing how the button behaves on screen.', 'en')).toBe(true);
        expect(shouldSkipTranslationForTarget('The guide clearly explains "how the browser caches local language detection results" before running additional heuristics.', 'en')).toBe(true);
        expect(shouldSkipTranslationForTarget('The engineering team reviewed the release notes and saw “Muchas gracias por todo tu apoyo amigo” printed clearly at the bottom of the summary.', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('This is an English paragraph with clear wording. Bonjour monde!', 'en')).toBe(false);
        // 含单字希腊符号的多句英语段落（filterStatisticalSegment 跳过非 Latin 词）
        expect(shouldSkipTranslationForTarget('The parameter α controls smoothing across every frame. You can adjust this value in your settings.', 'en')).toBe(true);
        // 英文多句中某句含弱外语同形词（0.75 <= score < 1.5）但整句统计仍高分差归属英语（strongParagraphMatch === true）
        expect(shouldSkipTranslationForTarget(
            'This is a complete English paragraph describing browser workflows and reading ergonomics. Thoughtful English writers happily sketch bright things using les une wooden notebooks walking quietly across shady woodlands together.',
            'en',
        )).toBe(true);
    });

    it('覆盖 resultValidation.ts 单字希腊符号、引号内长假名与 targetResult.ts 排除语言对比', () => {
        expect(isLikelyUntranslatedResponse('α test', 'α test', 'zh-Hans')).toBe(false);
        expect(isClearlyWrongLanguageResponse(
            'This English sentence quotes a Japanese example for the reader.',
            '译文引用了“これはひらがなとカタカナだけでかかれたじゅうぶんにながいいんようです”说明。',
            'zh-Hans',
        )).toBe(false);
        expect(hasDistinctTargetTranslation(
            'Gemini 黑五活动\n\n建议直接申请吉尼斯\n\n史上让最多用户当小丑的营销🤡',
            'Gemini 黑五活动 建议直接申请吉尼斯 史上让最多用户当小丑的营销🤡',
            'en',
            ['zh-Hans'],
        )).toBe(false);
        expect(createLanguageDetectionCopy('Error 500 Failed').text).toContain('Error 500 Failed');
    });
});
