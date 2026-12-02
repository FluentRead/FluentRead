import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const mockConfig = vi.hoisted(() => ({style: 1, to: 'zh-Hans', matchSourceFont: true}));
vi.mock('@/src/services/config/store', () => ({
    config: mockConfig,
}));
vi.mock('@/src/core/config/catalog', () => ({
    options: {
        styles: [
            {value: 0, label: '朴素模式', class: 'fluent-display-default', group: 'basic'},
            {value: 1, label: '加粗显示', class: 'fluent-display-bold', group: 'basic'},
            {value: 20, label: '代码风格', class: 'fluent-display-tech', group: 'pro', usesFont: true},
            {value: 21, label: '书籍风格', class: 'fluent-display-elegant', group: 'pro', usesFont: true},
            {value: 30, label: '楷体手札', class: 'fluent-display-kaiti', group: 'basic', usesFont: true},
        ],
    },
}));

import {
    CJK_TRANSLATION_FONT_STACKS,
    CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY,
    LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY,
    detectHostFontCategory,
    detectTranslationTextScript,
    resolveTargetTranslationScript,
    resolveTranslationFontFamily,
} from '@/src/core/translation/font';
import {
    appendBilingualTranslation,
    appendSingleTranslationSlots,
} from '@/src/features/full-page-translation/content/renderer';

const JAPANESE_SOURCE = 'これはテストです。スレッドの説明を読んでください。';
const SIMPLIFIED_SOURCE = '这些线程可以互相发送信号，并让对象继续运行。';
const ENGLISH_SOURCE = 'The history of civilization is the history of wheat.';

function fixture(html: string) {
    const {document} = parseHTML(`<html><body>${html}</body></html>`);
    return document;
}

/**
 * 渲染层在真实浏览器中依赖 DOMParser 与 document 全局；linkedom 文档需要临时
 * 注入同一 realm 的绑定，测试结束后恢复，避免污染其他用例。
 */
function withDocumentRealm<T>(document: Document, callback: () => T): T {
    const realm = document.defaultView as unknown as Record<string, unknown>;
    const globalRecord = globalThis as unknown as Record<string, unknown>;
    const bindings: Record<string, unknown> = {
        document,
        window: document.defaultView,
        DOMParser: class FixtureDOMParser {
            parseFromString(source: string): Document {
                return parseHTML(`<html><head></head><body>${source}</body></html>`).document;
            }
        },
        Element: realm.Element,
        HTMLElement: realm.HTMLElement,
        Node: realm.Node,
    };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    Object.entries(bindings).forEach(([name, value]) => {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalRecord, name, {configurable: true, writable: true, value});
    });
    try {
        return callback();
    } finally {
        previous.forEach((descriptor, name) => {
            if (descriptor) Object.defineProperty(globalRecord, name, descriptor);
            else delete globalRecord[name];
        });
    }
}

function stubComputedFontFamily(document: Document, fontFamily: string | ((el: Element) => {fontFamily: string})): void {
    const view = document.defaultView as unknown as Record<string, unknown>;
    view.getComputedStyle = typeof fontFamily === 'function'
        ? fontFamily
        : () => ({fontFamily});
}

afterEach(() => {
    mockConfig.style = 1;
    mockConfig.to = 'zh-Hans';
    mockConfig.matchSourceFont = true;
    vi.restoreAllMocks();
});

describe('译文书写体系识别', () => {
    it('假名判定日文，谚文判定韩文，汉字沿用保守的简繁判定', () => {
        expect(detectTranslationTextScript(JAPANESE_SOURCE)).toBe('Jpan');
        expect(detectTranslationTextScript('カタカナのみ')).toBe('Jpan');
        expect(detectTranslationTextScript('한국어 문장입니다')).toBe('Kore');
        expect(detectTranslationTextScript(SIMPLIFIED_SOURCE)).toBe('Hans');
        expect(detectTranslationTextScript('這些執行緒會互相發送訊號並繼續運作')).toBe('Hant');
    });

    it('纯拉丁与无法确认的汉字文本不给出结论', () => {
        expect(detectTranslationTextScript('More interesting is that QObjects can be used.')).toBeUndefined();
        expect(detectTranslationTextScript('')).toBeUndefined();
        expect(detectTranslationTextScript('日本語')).toBeUndefined();
    });
});

describe('目标语言书写体系解析', () => {
    it('只接受明确声明 CJK 书写体系的目标语言', () => {
        expect(resolveTargetTranslationScript('zh-Hans')).toBe('Hans');
        expect(resolveTargetTranslationScript('zh-TW')).toBe('Hant');
        expect(resolveTargetTranslationScript('ja')).toBe('Jpan');
        expect(resolveTargetTranslationScript('ja-JP')).toBe('Jpan');
        expect(resolveTargetTranslationScript('KO')).toBe('Kore');
        expect(resolveTargetTranslationScript('ko_KR')).toBe('Kore');
    });

    it('拉丁语言、auto 与空值返回 undefined', () => {
        expect(resolveTargetTranslationScript('en')).toBeUndefined();
        expect(resolveTargetTranslationScript('auto')).toBeUndefined();
        expect(resolveTargetTranslationScript('')).toBeUndefined();
    });
});

describe('宿主字体风格识别', () => {
    it('准确识别衬线、无衬线、等宽、手写与圆体五类风格', () => {
        expect(detectHostFontCategory('Georgia, "Times New Roman", serif')).toBe('serif');
        expect(detectHostFontCategory('"Charter", serif')).toBe('serif');
        expect(detectHostFontCategory('ui-serif, Cambria')).toBe('serif');
        expect(detectHostFontCategory('"Hiragino Mincho ProN", "Yu Mincho", serif')).toBe('serif');
        expect(detectHostFontCategory('fangsong')).toBe('serif');

        expect(detectHostFontCategory('"Inter", -apple-system, BlinkMacSystemFont, sans-serif')).toBe('sans');
        expect(detectHostFontCategory('ui-sans-serif, system-ui')).toBe('sans');
        expect(detectHostFontCategory('"PingFang SC", "Microsoft YaHei"')).toBe('sans');

        expect(detectHostFontCategory('"JetBrains Mono", "Fira Code", Menlo, monospace')).toBe('mono');
        expect(detectHostFontCategory('ui-monospace, Consolas')).toBe('mono');
        expect(detectHostFontCategory('monospace')).toBe('mono');

        expect(detectHostFontCategory('"Comic Sans MS", cursive')).toBe('cursive');
        expect(detectHostFontCategory('"Caveat", "Dancing Script", sans-serif')).toBe('cursive');
        expect(detectHostFontCategory('"LXGW WenKai", "Kaiti SC", serif')).toBe('cursive');
        expect(detectHostFontCategory('cursive')).toBe('cursive');

        expect(detectHostFontCategory('ui-rounded, "Yuanti SC", sans-serif')).toBe('rounded');
        expect(detectHostFontCategory('"Quicksand", "Varela Round", sans-serif')).toBe('rounded');
    });

    it('遵循左侧优先规则，正确处理引号内逗号、无回退自定义字族与图标字体', () => {
        expect(detectHostFontCategory('"Spectral", -apple-system, BlinkMacSystemFont, sans-serif')).toBe('serif');
        expect(detectHostFontCategory('"UnknownBrandFace", Georgia, serif')).toBe('serif');
        expect(detectHostFontCategory('\'Brand, Custom\', "Palatino Linotype", serif')).toBe('serif');
        expect(detectHostFontCategory('"Apple Color Emoji", "Font Awesome 6 Free", Georgia')).toBe('serif');
        expect(detectHostFontCategory('KaTeX_Main, "Material Icons"')).toBeUndefined();
        expect(detectHostFontCategory('"PostScriptFont"')).toBeUndefined();
        expect(detectHostFontCategory('"CompletelyUnknownFace"')).toBeUndefined();
        expect(detectHostFontCategory(' , "" , ')).toBeUndefined();
    });
});

describe('译文字体族解析', () => {
    it('英文等非 CJK 衬线/等宽/手写/圆体译为 CJK 时保留原拉丁字体并衔接目标同风格字体栈', () => {
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Charter, Georgia, serif'))
            .toBe(`Charter, Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', '"Spectral", -apple-system, BlinkMacSystemFont, sans-serif'))
            .toBe(`"Spectral", ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', '"Spectral", "Helvetica Neue", Arial, sans-serif'))
            .toBe(`"Spectral", ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hant', 'Georgia, serif'))
            .toBe(`Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hant.serif}, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'ja', '"JetBrains Mono", Menlo, monospace'))
            .toBe(`"JetBrains Mono", Menlo, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Jpan.mono}, monospace`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', '"Caveat", cursive'))
            .toBe(`"Caveat", ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.cursive}, cursive, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', '"Quicksand", sans-serif'))
            .toBe(`"Quicksand", ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.rounded}, sans-serif`);
        // 仅声明通用族时补齐拉丁同风格前缀，避免内嵌英文落入中文字体自带西文字形。
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'serif'))
            .toBe(`${LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY.serif}, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
    });

    it('宿主已提供匹配目标书写体系和风格的 CJK 字体时保留站点原有排版，不强行覆盖', () => {
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Georgia, "Noto Serif SC", serif')).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hant', 'Georgia, "Songti TC", serif')).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'ja', 'Georgia, "Hiragino Mincho ProN", serif')).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'ko', 'Georgia, "AppleMyungjo", serif')).toBeUndefined();
        // 宿主 CJK 回退与主风格冲突（衬线配黑体）或书写体系不匹配（日文明朝译简中）时仍执行对齐。
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Georgia, "PingFang SC", sans-serif'))
            .toBe(`Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Georgia, "Hiragino Mincho ProN", serif'))
            .toBe(`Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        // 遇到图标或未知字体前已收集的兼容前缀正常保留。
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Georgia, "Apple Color Emoji", serif'))
            .toBe(`Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
    });

    it('跨 CJK 书写体系开启对齐时按宿主风格切换（如日文明朝对齐中文宋体），关闭对齐时回退默认无衬线保护', () => {
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans', '"Hiragino Mincho ProN", "Yu Mincho", serif'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, "Hiragino Mincho ProN", "Yu Mincho", serif`);
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans', '"Hiragino Mincho ProN", "Yu Mincho", serif', {matchSourceFont: false}))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, "Hiragino Mincho ProN", "Yu Mincho", serif`);
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans', '"Yu Gothic", Meiryo, sans-serif'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, "Yu Gothic", Meiryo, sans-serif`);
        expect(resolveTranslationFontFamily('한국어 문장입니다', 'zh-Hant', 'Malgun Gothic'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hant}, Malgun Gothic`);
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'ja', 'PingFang SC'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Jpan}, PingFang SC`);
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'ko', 'Meiryo'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Kore}, Meiryo`);
    });

    it('CJK 衬线/手写等原文译为英文等字母语言时对齐对应拉丁字体族，已有同风格拉丁首位则保持原样', () => {
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'en', '"Songti SC", "SimSun", serif'))
            .toBe(`${LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY.serif}, "Songti SC", "SimSun", serif`);
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'en-US', '"Kaiti SC", cursive'))
            .toBe(`${LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY.cursive}, "Kaiti SC", cursive`);
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'en', 'serif'))
            .toBe(`${LATIN_TRANSLATION_FONT_STACKS_BY_CATEGORY.serif}, serif`);
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'en', 'Georgia, "Songti SC", serif')).toBeUndefined();
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'ar', '"Songti SC", serif')).toBeUndefined();
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'auto', '"Songti SC", serif')).toBeUndefined();
    });

    it('跨 CJK 拿不到宿主字体栈时补一个通用字体，并裁掉末尾分隔符', () => {
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans'))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, sans-serif`);
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans', '   '))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, sans-serif`);
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'zh-Hans', 'Meiryo, '))
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, Meiryo`);
    });

    it('同书写体系、关闭对齐或无法识别宿主字体时保持网页原有排版', () => {
        expect(resolveTranslationFontFamily(SIMPLIFIED_SOURCE, 'zh-Hans', 'PingFang SC')).toBeUndefined();
        expect(resolveTranslationFontFamily(JAPANESE_SOURCE, 'en', 'Meiryo', {matchSourceFont: false})).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'Georgia', {matchSourceFont: false})).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'zh-Hans', 'UnknownCustomFace')).toBeUndefined();
        expect(resolveTranslationFontFamily(ENGLISH_SOURCE, 'en', 'Georgia, serif')).toBeUndefined();
        expect(resolveTranslationFontFamily('   ', 'zh-Hans', 'Georgia, serif')).toBeUndefined();
    });
});

describe('译文节点字体渲染', () => {
    it('英文衬线段落译成简体中文时，双语译文自动对齐为衬线字体族', () => {
        const document = fixture('<p id="host">The history of civilization is the history of wheat.</p>');
        stubComputedFontFamily(document, 'Charter, Georgia, serif');
        const node = document.querySelector<HTMLElement>('#host')!;

        const content = withDocumentRealm(document, () => appendBilingualTranslation(node, '文明史就是小麦史。', {
            targetLanguage: 'zh-Hans',
            sourceText: ENGLISH_SOURCE,
        }));

        expect(content.style.fontFamily)
            .toBe(`Charter, Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
    });

    it('预设自带专属字体时（如书籍风格、代码风格、楷体手札）不被原文字体对齐覆盖', () => {
        const document = fixture('<p id="host">Hello world.</p>');
        const readFontFamily = vi.fn(() => '"Inter", sans-serif');
        stubComputedFontFamily(document, () => ({
            get fontFamily() { return readFontFamily(); },
        }));
        const node = document.querySelector<HTMLElement>('#host')!;

        const content = withDocumentRealm(document, () => appendBilingualTranslation(node, '你好世界。', {
            targetLanguage: 'zh-Hans',
            sourceText: 'Hello world.',
            style: 21,
        }));

        expect(content.classList.contains('fluent-display-elegant')).toBe(true);
        expect(content.getAttribute('style')).toBeNull();
        expect(readFontFamily).not.toHaveBeenCalled();
    });

    it('日文段落译成简体中文时，双语译文改用简体字体族并保留衬线/无衬线风格', () => {
        const document = fixture('<p id="host">これはテストです。</p><p id="serif">これはテストです。</p>');
        stubComputedFontFamily(document, (element) => ({
            fontFamily: element.id === 'serif' ? '"Hiragino Mincho ProN", serif' : '"Yu Gothic", Meiryo, sans-serif',
        }));
        const node = document.querySelector<HTMLElement>('#host')!;
        const serifNode = document.querySelector<HTMLElement>('#serif')!;

        const [content, serifContent] = withDocumentRealm(document, () => [
            appendBilingualTranslation(node, '这是一个测试。', {
                targetLanguage: 'zh-Hans',
                sourceText: JAPANESE_SOURCE,
            }),
            appendBilingualTranslation(serifNode, '这是一个测试。', {
                targetLanguage: 'zh-Hans',
                sourceText: JAPANESE_SOURCE,
            }),
        ]);

        expect(content.style.fontFamily)
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, "Yu Gothic", Meiryo, sans-serif`);
        expect(serifContent.style.fontFamily)
            .toBe(`${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, "Hiragino Mincho ProN", serif`);
    });

    it('宿主视图缺失或计算样式不可用时，跨 CJK 仍前置目标字体族，拉丁原文不写空样式', () => {
        const detached = fixture('<p id="host">これはテストです。</p><p id="en">Hello</p>');
        Object.defineProperty(detached, 'defaultView', {configurable: true, value: null});
        const withoutView = detached.querySelector<HTMLElement>('#host')!;
        const withoutViewEn = detached.querySelector<HTMLElement>('#en')!;
        const [rendered, renderedEn] = withDocumentRealm(fixture(''), () => [
            appendBilingualTranslation(withoutView, '这是一个测试。', {
                targetLanguage: 'zh-Hans',
                sourceText: JAPANESE_SOURCE,
            }),
            appendBilingualTranslation(withoutViewEn, '你好', {
                targetLanguage: 'zh-Hans',
                sourceText: ENGLISH_SOURCE,
            }),
        ]);
        expect(rendered.style.fontFamily).toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, sans-serif`);
        expect(renderedEn.getAttribute('style')).toBeNull();

        const throwing = fixture('<p id="host">これはテストです。</p>');
        stubComputedFontFamily(throwing, () => {
            throw new Error('computed style unavailable');
        });
        const node = throwing.querySelector<HTMLElement>('#host')!;
        const content = withDocumentRealm(throwing, () => appendBilingualTranslation(node, '这是一个测试。', {
            targetLanguage: 'zh-Hans',
            sourceText: JAPANESE_SOURCE,
        }));
        expect(content.style.fontFamily).toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, sans-serif`);
    });

    it('关闭原文字体对齐或缺少原文时，英文原文不读取 fontFamily 也不写入字体样式', () => {
        mockConfig.matchSourceFont = false;
        const document = fixture('<p id="english">Hello</p><p id="missing">Hello</p>');
        const readFontFamily = vi.fn(() => 'Georgia, serif');
        const computedStyle = vi.fn(() => ({
            display: 'block', cssFloat: 'none', tableLayout: 'auto',
            get fontFamily() { return readFontFamily(); },
        }));
        (document.defaultView as unknown as Record<string, unknown>).getComputedStyle = computedStyle;
        const english = document.querySelector<HTMLElement>('#english')!;
        const missing = document.querySelector<HTMLElement>('#missing')!;

        const [englishContent, missingContent] = withDocumentRealm(document, () => [
            appendBilingualTranslation(english, '你好', {
                targetLanguage: 'zh-Hans',
                sourceText: 'Hello, this is an ordinary English paragraph.',
            }),
            appendBilingualTranslation(missing, '你好', {targetLanguage: 'zh-Hans'}),
        ]);

        expect(englishContent.getAttribute('style')).toBeNull();
        expect(missingContent.getAttribute('style')).toBeNull();
        // 关闭对齐时无需改字族，不读取 fontFamily；布局模块仍可读取 display/float/tableLayout。
        expect(readFontFamily).not.toHaveBeenCalled();
    });

    it('仅译文模式的文本槽同样对齐原父元素字体风格与目标书写体系', () => {
        const document = fixture('<p id="host">これはテストです。</p><p id="serif">Wheat <code id="mono">code</code></p>');
        stubComputedFontFamily(document, (element) => ({
            fontFamily: element.id === 'mono'
                ? '"JetBrains Mono", monospace'
                : element.id === 'serif'
                    ? 'Georgia, serif'
                    : '"Yu Gothic", Meiryo',
        }));
        const owner = document.querySelector<HTMLElement>('#host')!;
        const source = owner.firstChild as Text;
        const serifOwner = document.querySelector<HTMLElement>('#serif')!;
        const serifText = serifOwner.firstChild as Text;
        const monoText = serifOwner.querySelector('#mono')!.firstChild as Text;

        const created: HTMLElement[] = [];
        const createElement = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
            const element = createElement(tag) as HTMLElement;
            created.push(element);
            return element;
        }) as typeof document.createElement);

        const [hosts, serifHosts] = withDocumentRealm(document, () => [
            appendSingleTranslationSlots(
                owner,
                [{node: source, text: '这是一个测试。'}],
                {targetLanguage: 'zh-Hans'},
            ),
            appendSingleTranslationSlots(
                serifOwner,
                [{node: serifText, text: '小麦 '}, {node: monoText, text: '代码'}],
                {targetLanguage: 'zh-Hans'},
            ),
        ]);

        expect(hosts).toHaveLength(1);
        expect(serifHosts).toHaveLength(2);
        expect(created[1]!.style.fontFamily)
            .toBe(`${CJK_TRANSLATION_FONT_STACKS.Hans}, "Yu Gothic", Meiryo`);
        expect(created[3]!.style.fontFamily)
            .toBe(`Georgia, ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.serif}, serif`);
        expect(created[5]!.style.fontFamily)
            .toBe(`"JetBrains Mono", ${CJK_TRANSLATION_FONT_STACKS_BY_CATEGORY.Hans.mono}, monospace`);
    });

    it('空原文与纯空白原文都不触发字体判定', () => {
        const document = fixture('<p id="empty"></p><p id="blank"> </p>');
        stubComputedFontFamily(document, '"Yu Gothic"');
        const empty = document.querySelector<HTMLElement>('#empty')!;
        const blank = document.querySelector<HTMLElement>('#blank')!;
        const emptySource = document.createTextNode('');
        empty.appendChild(emptySource);

        const created: HTMLElement[] = [];
        const createElement = document.createElement.bind(document);
        vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
            const element = createElement(tag) as HTMLElement;
            created.push(element);
            return element;
        }) as typeof document.createElement);

        withDocumentRealm(document, () => {
            appendSingleTranslationSlots(empty, [{node: emptySource, text: ''}], {targetLanguage: 'zh-Hans'});
            appendSingleTranslationSlots(blank, [{node: blank.firstChild as Text, text: ' '}], {targetLanguage: 'zh-Hans'});
        });

        expect(created[1]!.getAttribute('style')).toBeNull();
        expect(created[3]!.getAttribute('style')).toBeNull();
    });
});
