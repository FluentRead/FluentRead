/**
 * @file tests/pagePrimaryLanguage.test.ts
 * 文件职责：验证自动全文翻译页面主语言抽样与排除门控（#1553），覆盖无重排有界抽样、错误 html[lang] 纠偏、多语混排不误杀与 SPA 路由重判。
 * 主要内容：针对 samplePageTextBlocks、detectPagePrimaryLanguage、shouldSkipAutoTranslationForExcludedPageLanguage 提供全分支单元测试。
 * 模块边界：仅操作 linkedom 只读 DOM 与纯语言规则，不启动浏览器或翻译请求。
 */
import {describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    detectPagePrimaryLanguage,
    samplePageTextBlocks,
    shouldSkipAutoTranslationForExcludedPageLanguage,
} from '@/src/core/language/pagePrimaryLanguage';

describe('page primary language sampling and auto-translation gate (#1553)', () => {
    it('samples visible primary content blocks with zero layout thrash and respects bounds', () => {
        const {document, window} = parseHTML(`
            <html lang="en">
            <head><title>国内技术社区文章详情页</title></head>
            <body>
                <nav><p>Login Sign up Pricing Docs English Navigation Bar</p></nav>
                <header><p>Header English Banner Should Be Skipped</p></header>
                <main>
                    <p>这是一篇关于前端架构演进和浏览器扩展性能优化的深度技术文章。</p>
                    <p>这是一篇关于前端架构演进和浏览器扩展性能优化的深度技术文章。</p>
                    <p>短词</p>
                    <div hidden>Hidden English content should be ignored completely.</div>
                    <div aria-hidden="true">Aria hidden English text should be ignored.</div>
                    <div data-fluent-read-ui>Extension UI English text should be ignored.</div>
                    <div data-fr-translation-owned="true">Owned translation artifact text.</div>
                    <div style="display: none">Inline hidden English content should be ignored.</div>
                    <div style="visibility: hidden">Inline visibility hidden English text.</div>
                    <pre><code>const englishCodeSnippet = "should be skipped";</code></pre>
                    <section>
                        直接挂载在通用容器中的中文长句说明文字，用于验证直属文本抽样路径。
                        <p>文章详细分析了状态同步、缓存策略与界面响应速度之间的权衡关系。</p>
                    </section>
                </main>
                <footer><p>Footer Copyright English Notice</p></footer>
            </body>
            </html>
        `);
        const getComputedStyleSpy = vi.fn(() => ({display: 'block'}));
        Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: getComputedStyleSpy});
        const rectSpy = vi.fn(() => ({top: 0, bottom: 100, width: 500, height: 100}));
        for (const el of Array.from(document.querySelectorAll('*'))) {
            Object.defineProperty(el, 'getBoundingClientRect', {configurable: true, value: rectSpy});
        }

        const samples = samplePageTextBlocks(document);
        expect(getComputedStyleSpy).not.toHaveBeenCalled();
        expect(rectSpy).not.toHaveBeenCalled();
        expect(samples).toContain('这是一篇关于前端架构演进和浏览器扩展性能优化的深度技术文章。');
        expect(samples).toContain('直接挂载在通用容器中的中文长句说明文字，用于验证直属文本抽样路径。');
        expect(samples).toContain('文章详细分析了状态同步、缓存策略与界面响应速度之间的权衡关系。');
        expect(samples).toContain('国内技术社区文章详情页');
        expect(samples.some(item => item.includes('English'))).toBe(false);
        // 重复段落去重
        expect(samples.filter(item => item.includes('前端架构演进'))).toHaveLength(1);
    });

    it('falls back to body when primary landmark is empty/skipped, handles missing body, and stops at bounds', () => {
        const emptyDom = parseHTML('<html lang="zh-CN"><head><title>空壳应用标题测试</title></head><body><main></main><p></p></body></html>');
        expect(samplePageTextBlocks(emptyDom.document)).toEqual([]);

        const hiddenMainDom = parseHTML('<html lang="zh-CN"><body><main hidden>Hidden landmark content that is long enough to exceed threshold.</main></body></html>');
        expect(samplePageTextBlocks(hiddenMainDom.document)).toEqual([]);

        const noBodyDoc = {body: null} as unknown as Document;
        expect(samplePageTextBlocks(noBodyDoc)).toEqual([]);

        const manyBlocks = Array.from({length: 30}, (_, index) =>
            `<p>这是第 ${index + 1} 段用于验证有界抽样上限的完整简体中文正文内容。</p>`,
        ).join('');
        const boundedDom = parseHTML(`<html><body><main>短</main>${manyBlocks}</body></html>`);
        const bounded = samplePageTextBlocks(boundedDom.document);
        expect(bounded).toHaveLength(16);

        // 验证字符总量上限（3000 chars）及直接文本节点触发上限
        const longDirectDivs = Array.from({length: 12}, (_, index) =>
            `<div>第${index}组${'这是一段非常长的直属中文文本说明用于快速达到总字符预算上限。'.repeat(12)}</div>`,
        ).join('');
        const charCapDom = parseHTML(`<html><body>${longDirectDivs}</body></html>`);
        const charCapped = samplePageTextBlocks(charCapDom.document);
        expect(charCapped.length).toBeGreaterThan(0);
        expect(charCapped.length).toBeLessThan(12);

        // 验证遍历节点数上限（MAX_VISITED_ELEMENTS = 200）
        const deepNoise = '<div></div>'.repeat(220);
        const visitedCapDom = parseHTML(`<html><body>${deepNoise}<p>这段位于两百个空节点之后的正文不应被扫描到。</p></body></html>`);
        expect(samplePageTextBlocks(visitedCapDom.document)).toEqual([]);
    });

    it('detects domestic Chinese sites even with misdeclared html[lang="en"] and does not skip multilingual feeds', () => {
        // 1. 国内中文站错误声明 lang="en"，且夹杂少量英文按钮文案
        const domesticChinese = parseHTML(`
            <html lang="en"><body><main>
                <h1>如何在生产环境中排查浏览器扩展性能瓶颈</h1>
                <p>本文结合真实线上案例，系统介绍内存泄漏、布局抖动以及异步队列调度的定位方法。</p>
                <p>当页面存在大量动态节点时，合理的节流与缓存策略能够显著降低主线程占用。</p>
                <p>Login or Sign up</p>
            </main></body></html>
        `).document;
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(domesticChinese, ['zh-Hans'])).toBe(true);
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(domesticChinese, ['ja'])).toBe(false);

        // 2. 英文站错误声明 lang="zh-CN" -> 不能被误跳过
        const englishWithWrongLang = parseHTML(`
            <html lang="zh-CN"><body><main>
                <h1>Building resilient browser extensions with modern web standards</h1>
                <p>This guide explains how to design predictable content scripts without disrupting page layout or host frameworks.</p>
                <p>Careful viewport anchoring prevents distracting jumps while reading long technical articles.</p>
            </main></body></html>
        `).document;
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(englishWithWrongLang, ['zh-Hans'])).toBe(false);

        // 3. X/Twitter 多语混排时间线（中英各半）-> 返回 undefined，不跳过自动翻译
        const mixedTimeline = parseHTML(`
            <html lang="en"><body><main>
                <p>今天体验了最新发布的开源本地模型，推理速度和翻译质量都有明显提升。</p>
                <p>We just shipped a major performance improvement for streaming translation across dynamic timelines.</p>
                <p>大家平时阅读英文论文时更习惯双语对照还是仅显示译文模式？欢迎讨论。</p>
                <p>Here is a detailed breakdown of how our scroll stability algorithm avoids jumping upward.</p>
            </main></body></html>
        `).document;
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(mixedTimeline, ['zh-Hans'])).toBe(false);

        // 4. 繁体中文站仅排除简体中文时不跳过
        const traditionalChinese = parseHTML(`
            <html lang="zh-TW"><body><main>
                <p>這是一篇介紹瀏覽器擴充功能設計與跨平台相容性的技術文章，內容涵蓋效能調整與測試驗證。</p>
                <p>透過完善的單元測試與覆蓋率檢查，可以確保每次更新都維持穩定可靠的閱讀體驗。</p>
            </main></body></html>
        `).document;
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(traditionalChinese, ['zh-Hans'])).toBe(false);
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(traditionalChinese, ['zh-Hant'])).toBe(true);
    });

    it('handles single long block, neutral Han tie-breaking, runner-up scoring, mixed samples, and borderline docLang confirmation', () => {
        // 空文档或空排除列表直接放行
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(undefined, ['zh-Hans'])).toBe(false);
        expect(shouldSkipAutoTranslationForExcludedPageLanguage(parseHTML('<html><body></body></html>').document, [])).toBe(false);

        // 空样本 / 证据不足返回 undefined
        expect(detectPagePrimaryLanguage(['', '   ', '12345'])).toBeUndefined();
        expect(detectPagePrimaryLanguage(['这是一段短中文说明文字。'])).toBeUndefined();

        // 单段足够长的可信文本（>= 60 chars）可直接判定
        const singleLong = '这是一段足够长的完整简体中文技术文档正文，用于验证在单段长文场景下页面主语言识别模块也能稳定给出高置信度的语言判定结论。';
        expect(detectPagePrimaryLanguage([singleLong])).toBe('zh-Hans');

        // 简繁共享汉字（中性汉字，含中文语法/常用词证据但无简繁专属字）由显式简/繁证据或 documentLang 消歧
        const neutralHan = '我可以先在本地保存主要方案，大家都可以安心使用，太好了！';
        const hansEvidence = '这是一个包含简体特征字的补充说明段落，用于确定简繁体系。';
        const hantEvidence = '這是一個包含繁體特徵字的補充說明段落，用於確定簡繁體系。';
        expect(detectPagePrimaryLanguage([neutralHan, neutralHan])).toBeUndefined();
        expect(detectPagePrimaryLanguage([neutralHan, neutralHan], 'zh-CN')).toBe('zh-Hans');
        expect(detectPagePrimaryLanguage([neutralHan, neutralHan], 'zh-TW')).toBe('zh-Hant');
        expect(detectPagePrimaryLanguage([neutralHan, hansEvidence])).toBe('zh-Hans');
        expect(detectPagePrimaryLanguage([neutralHan, hantEvidence])).toBe('zh-Hant');

        // 三语混合场景触发 runnerUpScore 更新分支并拒绝误跳过
        expect(detectPagePrimaryLanguage([
            'This is a full English paragraph discussing software architecture and design patterns.',
            '这是一段完整的简体中文正文段落，用来测试多语种竞争时的次高分比较逻辑。',
            'これは日本語の段落であり、多言語ページで誤判定しないことを確認します。',
        ])).toBeUndefined();

        // 混合状态样本拉低主语言占比；在 70%-75% 边界时，仅当 documentLang 匹配且 runner-up <= 15% 才确认
        const zhBlock = '这是一段用于测试页面主语言边界比例确认机制的完整简体中文技术说明段落。'; // 35 chars
        const mixedBlock = '这是一段中文句子 and this is an English sentence.'; // 41 chars
        // 3 个 zhBlock (105) + 1 个 mixedBlock (41) => zh share = 105 / 146 ≈ 0.719 (介于 0.70 和 0.75，runnerUp = 0)
        const borderlineSamples = [zhBlock, zhBlock, zhBlock, mixedBlock];
        expect(detectPagePrimaryLanguage(borderlineSamples)).toBeUndefined();
        expect(detectPagePrimaryLanguage(borderlineSamples, 'en')).toBeUndefined();
        expect(detectPagePrimaryLanguage(borderlineSamples, 'zh-CN')).toBe('zh-Hans');
    });
});
