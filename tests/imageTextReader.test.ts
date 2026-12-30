import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {createImageTextReader} from '@/src/features/image-translation/content/textReader';

let reader: ReturnType<typeof createImageTextReader>;
let window: ReturnType<typeof parseHTML>['window'];
const writeText = vi.fn();
const onClose = vi.fn();
function event(target: Element, type = 'click', trusted = true, key = '') {
    const value = new window.Event(type, {bubbles: true, cancelable: true});
    Object.defineProperties(value, {isTrusted: {value: trusted}, key: {value: key}});
    target.dispatchEvent(value);
    return value;
}
const compare = () => reader.element.querySelector<HTMLButtonElement>('.fr-image-reader-compare')!;
const copy = () => reader.element.querySelector('footer button')!;
const body = () => reader.element.querySelector('.fr-image-reader-body')!;
const feedback = () => reader.element.querySelector('[role=status]')!;
beforeEach(() => {
    vi.useFakeTimers();vi.clearAllMocks();
    const dom = parseHTML('<html><body></body></html>');window = dom.window;
    vi.stubGlobal('document', dom.document);vi.stubGlobal('navigator', {clipboard:{writeText}});
    writeText.mockResolvedValue(undefined);
    reader = createImageTextReader(text => text, onClose);
    dom.document.body.append(reader.element);
});
afterEach(() => {reader.dispose();vi.useRealTimers();vi.unstubAllGlobals();});

describe('图片文字独立阅读面板', () => {
    it('不确定的数字在显示和复制时提示核对原图', async () => {
        reader.setLines([{text:'08:45',numericUncertain:true},{text:'12:34',numericUncertain:true}]);reader.open();
        expect(body().querySelectorAll('.fr-image-reader-note')).toHaveLength(2);
        expect(body().textContent).toContain('数字识别可能有误，请对照原图');
        event(copy());await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('08:45\n数字识别可能有误，请对照原图\n\n12:34\n数字识别可能有误，请对照原图');
    });
    it('数字附近无法绘制时在对应译文显示原因，复制仍只包含文字', async () => {
        reader.setLines([{sourceText:'Close',text:'近',renderSkipped:true},{sourceText:'90%',text:'90%'}]);
        reader.open();
        expect(body().querySelector('.fr-image-reader-note')?.textContent).toBe('为保留原文，此译文未绘制到图片');
        expect(body().querySelectorAll('.fr-image-reader-note')).toHaveLength(1);
        event(copy());await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('近\n\n90%');
    });
    it('多段均未绘制时共用保留提示，混合结果和数字提示仍对应各段', () => {
        const notice = '为保留原文，此译文未绘制到图片';
        const skipped = [
            {sourceText: 'Keep clear', text: '保持通道畅通', renderSkipped: true},
            {sourceText: 'Gate 12', text: '12 号门', renderSkipped: true, numericUncertain: true},
        ] as const;
        const paintNotices = () => Array.from(body().querySelectorAll('.fr-image-reader-note'))
            .filter(note => note.textContent === notice);
        reader.setLines([...skipped]);
        reader.open();
        expect(paintNotices()).toEqual([body().firstElementChild]);
        expect(body().querySelector('article:nth-of-type(2) .fr-image-reader-note')?.textContent)
            .toBe('数字识别可能有误，请对照原图');
        event(compare());
        expect(paintNotices()).toEqual([body().firstElementChild]);
        expect(body().querySelectorAll('.fr-image-reader-source')).toHaveLength(2);
        reader.setLines([...skipped, {sourceText: 'Exit', text: '出口'}]);
        expect(paintNotices()).toHaveLength(2);
        expect(paintNotices().every(note => note.parentElement?.tagName === 'ARTICLE')).toBe(true);
    });
    it('安全呈现原文和译文，切换对照不会把识别内容当 HTML 执行', () => {
        reader.setLines([{sourceText:'<img src=x onerror=evil()>',text:'译文'}, {text:'仅译文'}]);
        expect(reader.element.hidden).toBe(true);
        reader.open();expect(reader.element.hidden).toBe(false);
        expect(body().textContent).toBe('译文仅译文');
        event(compare(), 'click', false);expect(compare().getAttribute('aria-pressed')).toBe('false');
        event(compare());expect(compare().getAttribute('aria-pressed')).toBe('true');
        expect(body().textContent).toContain('<img src=x onerror=evil()>');
        expect(body().querySelector('img')).toBeNull();
        reader.refreshLanguage();expect(body().textContent).toContain('译文');
        event(compare());expect(body().textContent).toBe('译文仅译文');
        reader.setLines([{text:'没有原文'}]);expect((compare() as HTMLElement).hidden).toBe(true);
    });
    it('原文、译文和保留原文各使用对应语言，换结果后未知原文不继承旧语言', () => {
        const paragraphs = () => Array.from(body().querySelectorAll('pre'), node => [
            node.textContent, node.getAttribute('lang'), node.getAttribute('dir'),
        ]);
        const lines = [{sourceText: 'Look ahead', text: '骨直令羽'}, {sourceText: 'A12', text: 'A12'}];
        reader.setLines(lines, {source: 'en', target: 'zh-Hans'});
        reader.open();
        expect(paragraphs()).toEqual([['骨直令羽', 'zh-Hans', 'auto'], ['A12', 'en', 'auto']]);
        event(compare());
        expect(paragraphs()).toEqual([
            ['Look ahead', 'en', 'auto'], ['骨直令羽', 'zh-Hans', 'auto'], ['A12', 'en', 'auto'],
        ]);
        reader.setLines([{sourceText: '留意', text: 'Attention'}], {source: '', target: 'fr'});
        expect(paragraphs()).toEqual([['留意', '', 'auto'], ['Attention', 'fr', 'auto']]);
    });
    it('只复制当前展示模式并提供成功或可手动复制的失败提示', async () => {
        reader.setLines([{sourceText:'Hello',text:'你好'}, {text:'第二段'}]);reader.open();
        event(copy());await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('你好\n\n第二段');
        expect(feedback().textContent).toBe('已复制');
        expect((feedback() as HTMLElement).dataset.state).toBe('copied');
        await vi.advanceTimersByTimeAsync(2500);expect(feedback().textContent).toContain('识别内容仅供参考');
        expect((feedback() as HTMLElement).dataset.state).toBeUndefined();
        event(compare());event(copy());await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('Hello\n你好\n\n第二段');
        writeText.mockRejectedValueOnce(new Error('denied'));
        event(copy());await Promise.resolve();expect(feedback().textContent).toContain('手动复制');
        expect((feedback() as HTMLElement).dataset.state).toBe('error');
    });
    it('支持点击单条复制按钮，按当前模式复制并自动复位勾选状态', async () => {
        reader.setLines([{sourceText:'Hello',text:'你好'}, {sourceText:'19.47 m',text:'19.47 m'}]);reader.open();
        const itemButtons = () => Array.from(body().querySelectorAll<HTMLButtonElement>('.fr-image-reader-item-copy'));
        expect(itemButtons()).toHaveLength(2);
        expect(body().textContent).toBe('你好19.47 m');
        event(itemButtons()[0]);await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('你好');
        expect(itemButtons()[0].dataset.copied).toBe('true');
        expect(feedback().textContent).toBe('已复制');
        await vi.advanceTimersByTimeAsync(2500);
        expect(itemButtons()[0].dataset.copied).toBeUndefined();
        expect(feedback().textContent).toContain('识别内容仅供参考');
        event(compare());
        event(itemButtons()[0]);await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('Hello\n你好');
        expect(itemButtons()[0].dataset.copied).toBe('true');
        event(itemButtons()[1]);await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('19.47 m');
        expect(itemButtons()[0].dataset.copied).toBeUndefined();
        expect(itemButtons()[1].dataset.copied).toBe('true');
        event(body());
        expect(writeText).toHaveBeenCalledTimes(3);
        reader.close();
        expect(itemButtons()[1].dataset.copied).toBeUndefined();
    });
    it.each(['old-fails', 'old-succeeds'] as const)('较早复制迟到时不覆盖较新的复制反馈：%s', async outcome => {
        let resolveOld!: () => void, rejectOld!: (error: Error) => void;
        let resolveNew!: () => void, rejectNew!: (error: Error) => void;
        writeText.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {resolveOld = resolve;rejectOld = reject;}));
        writeText.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {resolveNew = resolve;rejectNew = reject;}));
        reader.setLines([{sourceText:'Hello',text:'你好'}]);reader.open();
        event(copy());event(copy());
        if (outcome === 'old-fails') resolveNew();else rejectNew(new Error('new failure'));
        await Promise.resolve();
        const expected = outcome === 'old-fails' ? '已复制' : '复制失败，请选中文字后手动复制';
        expect(feedback().textContent).toBe(expected);
        if (outcome === 'old-fails') rejectOld(new Error('old failure'));else resolveOld();
        await Promise.resolve();expect(feedback().textContent).toBe(expected);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(2500);expect(feedback().textContent).toContain('识别内容仅供参考');
    });
    it('切换对照后旧复制结果和旧反馈计时器不能覆盖新模式', async () => {
        let finish!: () => void;
        writeText.mockImplementationOnce(() => new Promise<void>(resolve => {finish = resolve;}));
        reader.setLines([{sourceText:'Hello',text:'你好'}]);reader.open();event(copy());
        event(compare());event(compare());finish();await Promise.resolve();
        expect(feedback().textContent).toContain('识别内容仅供参考');expect(vi.getTimerCount()).toBe(0);
        event(compare());
        event(copy());await Promise.resolve();expect(feedback().textContent).toBe('已复制');
        event(compare());expect(feedback().textContent).toContain('识别内容仅供参考');expect(vi.getTimerCount()).toBe(0);
    });
    it('新复制开始时清除旧反馈计时器，结果只保留自己的完整展示时间', async () => {
        let finish!: () => void;
        reader.setLines([{text:'译文'}]);reader.open();event(copy());await Promise.resolve();
        expect(feedback().textContent).toBe('已复制');await vi.advanceTimersByTimeAsync(2000);
        writeText.mockImplementationOnce(() => new Promise<void>(resolve => {finish = resolve;}));
        event(copy());expect(feedback().textContent).toContain('识别内容仅供参考');expect(vi.getTimerCount()).toBe(0);
        finish();await Promise.resolve();await vi.advanceTimersByTimeAsync(500);
        expect(feedback().textContent).toBe('已复制');await vi.advanceTimersByTimeAsync(2000);
        expect(feedback().textContent).toContain('识别内容仅供参考');
    });
    it('复制进行中切换界面语言后，用当前语言显示完成结果', async () => {
        let finish!: () => void;
        let language = 'zh';
        reader.dispose();
        reader = createImageTextReader(text => language === 'en' && text === '已复制' ? 'Copied' : text, onClose);
        document.body.append(reader.element);
        writeText.mockImplementationOnce(() => new Promise<void>(resolve => {finish = resolve;}));
        reader.setLines([{text:'译文'}]);reader.open();event(copy());
        language = 'en';reader.refreshLanguage();finish();await Promise.resolve();
        expect(feedback().textContent).toBe('Copied');
    });
    it('复制完成后隐藏面板，反馈计时器不再改写隐藏内容，重开时显示当前状态', async () => {
        reader.setLines([{text:'译文'}]); reader.open(); event(copy()); await Promise.resolve();
        expect(feedback().textContent).toBe('已复制');
        reader.element.hidden = true;
        await vi.advanceTimersByTimeAsync(2500);
        expect(feedback().textContent).toBe('已复制');
        reader.open(); expect(feedback().textContent).toContain('识别内容仅供参考');
    });
    it('面板内部键盘与滚轮被隔离，Escape 和关闭按钮归还入口焦点', () => {
        reader.open();const host = vi.fn();document.body.addEventListener('wheel', host);
        event(body(), 'wheel');expect(host).not.toHaveBeenCalled();
        event(body(),'keydown',false,'Escape');expect(reader.element.hidden).toBe(false);
        event(body(),'keydown',true,'Enter');expect(reader.element.hidden).toBe(false);
        expect(event(body(),'keydown',true,'Escape').defaultPrevented).toBe(true);
        expect(reader.element.hidden).toBe(true);expect(onClose).toHaveBeenCalledOnce();
        reader.open();event(reader.element.querySelector('.fr-image-reader-close')!);
        expect(onClose).toHaveBeenCalledTimes(2);
    });
    it.each([
        ['replace', 'resolve'], ['replace', 'reject'], ['close', 'resolve'], ['close', 'reject'],
        ['hide', 'resolve'], ['hide', 'reject'], ['dispose', 'resolve'], ['dispose', 'reject'],
    ] as const)('复制异步 %s 后迟到 %s 不覆盖阅读面板', async (action, outcome) => {
        let complete!: () => void;
        let fail!: (error: Error) => void;
        writeText.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {complete = resolve;fail = reject;}));
        reader.setLines([{text:'旧结果'}]);reader.open();event(copy());
        if(action==='replace') reader.setLines([{text:'新结果'}]);
        else if(action==='close') reader.close();
        else if(action==='hide') reader.element.hidden=true;
        else reader.dispose();
        if (outcome === 'resolve') complete();else fail(new Error('late failure'));
        await Promise.resolve();expect(feedback().textContent).toContain('识别内容仅供参考');
        expect(vi.getTimerCount()).toBe(0);
    });
    it('卸载后即使收到保留的可信回调也不再执行动作', () => {
        reader.dispose();
        const callbacks: EventListener[]=[];
        const create=document.createElement.bind(document);
        vi.spyOn(document,'createElement').mockImplementation(tag=>{
            const node=create(tag);const add=node.addEventListener.bind(node);
            node.addEventListener=((type:string,callback:EventListener,options?:any)=>{if(type==='click')callbacks.push(callback);add(type,callback,options);}) as typeof node.addEventListener;
            return node;
        });
        reader=createImageTextReader(text=>text,onClose);const target=reader.element.querySelector('.fr-image-reader-compare')!;
        reader.dispose();callbacks[0]({isTrusted:true,target,stopPropagation:vi.fn()} as unknown as Event);
        expect(target.getAttribute('aria-pressed')).toBe('false');expect(onClose).not.toHaveBeenCalled();
    });
});

it('对照与复制不重复相同结果，混合结果仍展示正常译文', async () => {
    reader.setLines([{sourceText: 'Café', text: 'Cafe\u0301'}, {sourceText: 'Read every day', text: '每天阅读'}]);
    reader.open(); event(compare());
    expect(body().querySelectorAll('pre')).toHaveLength(3);
    expect(body().textContent).toBe('CaféRead every day每天阅读');
    event(copy()); await Promise.resolve();
    expect(writeText).toHaveBeenLastCalledWith('Café\n\nRead every day\n每天阅读');
    reader.setLines([{sourceText: 'Hello world', text: ' Hello  world '}]);
    expect((compare() as HTMLElement).hidden).toBe(true);
    expect(body().querySelectorAll('pre')).toHaveLength(1);
    expect(body().textContent).toBe('Hello world');
});

describe('图片文字半成功失败段落标注', () => {
    it('翻译失败段落带有 is-failed 标记与本地化说明，保留原文且复制不混入提示', async () => {
        let language = 'zh';
        reader.dispose();
        reader = createImageTextReader(
            text => language === 'en' && text === '此段翻译失败，已保留原文' ? 'This segment failed to translate; original kept' : text,
            onClose,
        );
        document.body.append(reader.element);
        reader.setLines([
            {sourceText: 'Hello', text: '你好'},
            {sourceText: 'Retry me', text: 'Retry me', translationFailed: true},
        ], {source: 'en', target: 'zh-Hans'});
        reader.open();
        const articles = Array.from(body().querySelectorAll('article'));
        expect(articles).toHaveLength(2);
        expect(articles[0].classList.contains('is-failed')).toBe(false);
        expect(articles[1].classList.contains('is-failed')).toBe(true);
        expect(articles[1].classList.contains('is-original')).toBe(true);
        const note = articles[1].querySelector('.fr-image-reader-note')!;
        expect(note.textContent).toBe('此段翻译失败，已保留原文');
        expect(articles[1].querySelector('pre')?.getAttribute('lang')).toBe('en');
        expect((compare() as HTMLElement).hidden).toBe(false);

        event(copy());
        await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith('你好\n\nRetry me');

        language = 'en';
        reader.refreshLanguage();
        expect(note.textContent).toBe('This segment failed to translate; original kept');
    });
});

describe('文章阅读模式、字号调节、安全令牌高亮与智能复制', () => {
    it('enables article layout mode with role attributes, safe inline token code elements, XSS safety, font scale controls, and smart copy', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.assign(navigator, {clipboard: {writeText}});
        reader = createImageTextReader(text => text, vi.fn());
        document.body.append(reader.element);
        reader.setLines([
            {text: 'r/ios • 2 天前', sourceText: 'r/ios • 2d ago', role: 'metadata'},
            {text: '讨论', sourceText: 'Discussion', role: 'badge'},
            {text: 'AirPods 存储问题', sourceText: 'AirPods storage bug', role: 'title'},
            {text: '排查过程', sourceText: 'Investigation', role: 'heading'},
            {
                text: '路径 /private/var/db/assets 和 https://mesu.apple.com/a/b.xml 以及 r/ios 与 u/test <script>alert(1)</script> 末尾。',
                sourceText: 'Path /private/var/db/assets at https://mesu.apple.com/a/b.xml by r/ios and u/test <script>alert(1)</script> end.',
                role: 'body',
            },
            {text: '截至今天依然错误。', sourceText: 'Still wrong today.', role: 'inline-continuation'},
        ], {source: 'en', target: 'zh-CN'});
        reader.open();

        expect(reader.element.dataset.layout).toBe('article');
        expect(reader.element.dataset.fontScale).toBe('md');
        const fontGroup = reader.element.querySelector<HTMLElement>('.fr-image-reader-font-controls')!;
        expect(fontGroup.hidden).toBe(false);
        const [fontDown, fontUp] = Array.from(fontGroup.querySelectorAll<HTMLButtonElement>('button'));
        expect(fontDown.disabled).toBe(false);
        expect(fontUp.disabled).toBe(false);
        expect(fontDown.getAttribute('aria-label')).toBe('减小文字面板字号');
        expect(fontUp.getAttribute('aria-label')).toBe('增大文字面板字号');

        // Step down to sm (disables A-) and guard extra click at lower bound.
        event(fontDown);
        expect(reader.element.dataset.fontScale).toBe('sm');
        expect(fontDown.disabled).toBe(true);
        event(fontDown);
        expect(reader.element.dataset.fontScale).toBe('sm');

        // Step up through md to lg (disables A+) and guard extra click at upper bound.
        event(fontUp);
        expect(reader.element.dataset.fontScale).toBe('md');
        event(fontUp);
        expect(reader.element.dataset.fontScale).toBe('lg');
        expect(fontUp.disabled).toBe(true);
        event(fontUp);
        expect(reader.element.dataset.fontScale).toBe('lg');

        // Check role attributes and safe token highlighting with zero XSS elements.
        const articles = Array.from(reader.element.querySelectorAll('article'));
        expect(articles.map(a => a.dataset.role)).toEqual(['metadata', 'badge', 'title', 'heading', 'body', 'inline-continuation']);
        expect(reader.element.querySelector('script')).toBeNull();
        const tokens = Array.from(articles[4].querySelectorAll('code.fr-image-reader-token')).map(el => el.textContent);
        expect(tokens).toEqual(['/private/var/db/assets', 'https://mesu.apple.com/a/b.xml', 'r/ios', 'u/test']);

        // Smart copy prefixes title (#) and heading (##) in translation-only mode.
        event(reader.element.querySelector('.fr-image-reader-copy')!);
        await Promise.resolve();
        expect(writeText).toHaveBeenLastCalledWith([
            'r/ios • 2 天前',
            '讨论',
            '# AirPods 存储问题',
            '## 排查过程',
            '路径 /private/var/db/assets 和 https://mesu.apple.com/a/b.xml 以及 r/ios 与 u/test <script>alert(1)</script> 末尾。',
            '截至今天依然错误。',
        ].join('\n\n'));

        // In compare mode, source tokens are also safely highlighted and copy omits markdown headings.
        event(compare());
        expect(reader.element.querySelectorAll('pre.fr-image-reader-source code.fr-image-reader-token').length).toBeGreaterThanOrEqual(4);
        event(reader.element.querySelector('.fr-image-reader-copy')!);
        await Promise.resolve();
        expect(writeText.mock.calls.at(-1)![0]).not.toContain('# AirPods 存储问题');
        expect(writeText.mock.calls.at(-1)![0]).toContain('AirPods storage bug\nAirPods 存储问题');

        // Switching to non-article lines hides font controls and removes data-layout.
        reader.setLines([{text: '你好', sourceText: 'Hello'}], {source: 'en', target: 'zh-CN'});
        expect(reader.element.dataset.layout).toBeUndefined();
        expect(fontGroup.hidden).toBe(true);

        // Explicit articleMode: true with untokenized text / trailing token / empty text exercises all highlight branches.
        reader.setLines([
            {text: 'plain sentence without tokens'},
            {text: ''},
            {text: 'see https://example.com/end'},
            {text: 'prefix r/ios'},
        ], {source: 'en', target: 'zh-CN', articleMode: true});
        expect(reader.element.dataset.layout).toBe('article');
        expect(reader.element.querySelectorAll('article[data-role]').length).toBe(0);
        expect(Array.from(reader.element.querySelectorAll('code.fr-image-reader-token')).map(el => el.textContent))
            .toEqual(['https://example.com/end', 'r/ios']);
    });

    it('keeps translated controls visible in 1-click for article mode without hovering', async () => {
        const {createImageControls} = await import('@/src/features/image-translation/content/controls');
        const controls = createImageControls({onAction: vi.fn(), onPrepare: vi.fn()});
        document.body.append(controls.element, controls.feedback);
        controls.setHovered(false);
        controls.setLines([
            {text: '标题', sourceText: 'Title', role: 'title'},
            {text: '第一段', sourceText: 'Para 1', role: 'body'},
            {text: '第二段', sourceText: 'Para 2', role: 'body'},
        ], {source: 'en', target: 'zh-CN'});
        controls.update('translated', '已翻译 · 点击恢复原图');
        expect(controls.element.dataset.articleMode).toBe('true');
        expect(controls.element.hidden).toBe(false);
        expect(controls.element.querySelector<HTMLButtonElement>('.fr-image-inspect')!.hidden).toBe(false);

        controls.setLines([]);
        expect(controls.element.dataset.articleMode).toBe('false');
        expect(controls.element.hidden).toBe(true);
        controls.dispose();
    });
});
