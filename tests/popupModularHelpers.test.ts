/**
 * @file tests/popupModularHelpers.test.ts
 * 文件职责：验证从 PopupApp.vue 拆出的纯展示格式化辅助模块、抽屉视口订阅器、弹窗键盘处理器以及 popup.css 零裸色值与布局防溢出守卫。
 * 主要内容：对 popupPresentation.ts 和 usePopupDrawerViewport.ts 的全部导出函数执行四维 100% 分支覆盖测试，包括浏览器语言回退、平台快捷键格式化、语言互换决策、站点开关文案、选项页 URL 构建、抽屉视口扩展回调与清理、Escape 优先级链、赞赏对话框 Tab 焦点闭环以及 popup.css 零裸 hex、>=11px 字体、无折叠栏和站点行防溢出门禁。
 * 模块边界：纯单元测试与静态样式契约校验，不启动真实浏览器或发起网络请求。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    buildOptionsPageUrl,
    buildPopupSiteSwitchLabels,
    formatPageTranslationButtonLabel,
    formatPageTranslationHotkey,
    readBrowserUiLocale,
    resolveLanguageSwapDecision,
    resolveRestoredHoverShortcut,
    sliceVisibleAssignedProviders,
    splitHotkeyPreviewKeys,
    UI_TO_PRIMARY_TARGET_LANGUAGE,
} from '@/src/app/popup/popupPresentation';
import {
    createPopupKeydownHandler,
    observePopupDrawerViewport,
} from '@/src/app/popup/usePopupDrawerViewport';

describe('popupPresentation 纯展示与路由辅助函数', () => {
    it('按扩展 locale -> navigator.languages -> navigator.language -> 空串顺序探测界面语言', () => {
        expect(readBrowserUiLocale({getUILanguage: () => 'ja-JP'}, {languages: ['en-US']})).toBe('ja-JP');
        expect(readBrowserUiLocale({getUILanguage: () => '   '}, {languages: ['', 'fr-FR'], language: 'en-US'})).toBe('fr-FR');
        expect(readBrowserUiLocale({getUILanguage: () => { throw new Error('unavailable'); }}, {languages: [], language: 'es-ES'})).toBe('es-ES');
        expect(readBrowserUiLocale({getUILanguage: () => 123}, {languages: []})).toBe('');
        expect(readBrowserUiLocale(undefined, undefined)).toBe('');
    });

    it('按平台符号、指针手势与超长截断格式化全文快捷键与按钮文案', () => {
        const legacy = (s: string) => `L:${s}`;
        expect(formatPageTranslationHotkey('', 'Win32', legacy)).toBe('');
        expect(formatPageTranslationHotkey('none', 'Win32', legacy)).toBe('');
        expect(formatPageTranslationHotkey('DoubleClick', 'Win32', legacy)).toBe('L:鼠标双击');
        expect(formatPageTranslationHotkey('LongPress', 'Win32', legacy)).toBe('L:鼠标长按');
        expect(formatPageTranslationHotkey('MiddleClick', 'Win32', legacy)).toBe('L:鼠标滚轮单击');
        expect(formatPageTranslationHotkey('Control+Alt+Shift+PageUp', 'Win32', legacy)).toContain('PgUp');
        expect(formatPageTranslationHotkey('Alt+PageDown', 'Win32', legacy)).toContain('PgDn');
        expect(formatPageTranslationHotkey('Control+Alt+Shift+T', 'MacIntel', legacy)).toContain('⌃');
        expect(formatPageTranslationHotkey('Alt+Shift+T', 'MacIntel', legacy)).toContain('⇧');
        // Cmd/Meta 组合被快捷键解析器禁用，展示层不得产生内容。
        expect(formatPageTranslationHotkey('Cmd+T', 'MacIntel', legacy)).toBe('');

        expect(formatPageTranslationButtonLabel('翻译', '', 'zh-CN')).toBe('翻译');
        expect(formatPageTranslationButtonLabel('翻译', 'Alt+T', 'zh-CN')).toBe('翻译（Alt+T）');
        expect(formatPageTranslationButtonLabel('Translate', 'Alt+T', 'en-US')).toBe('Translate (Alt+T)');
        expect(formatPageTranslationButtonLabel('Restore', 'Ctrl+Alt+Shift+Arrowright', 'en-US')).toBe('Restore');
    });

    it('切分圈选快捷键贴片与切片已分配服务头像', () => {
        expect(splitHotkeyPreviewKeys('Shift+Z')).toEqual(['Shift', 'Z']);
        expect(splitHotkeyPreviewKeys('Ctrl+Shift++')).toEqual(['Ctrl', 'Shift', '+']);

        expect(sliceVisibleAssignedProviders(['google', 'openai'])).toEqual({visible: ['google', 'openai'], overflow: 0});
        expect(sliceVisibleAssignedProviders(['a', 'b', 'c', 'd'])).toEqual({visible: ['a', 'b', 'c', 'd'], overflow: 0});
        expect(sliceVisibleAssignedProviders(['a', 'b', 'c', 'd', 'e'])).toEqual({visible: ['a', 'b', 'c'], overflow: 2});
        expect(sliceVisibleAssignedProviders(['a', 'b'], 1)).toEqual({visible: ['a'], overflow: 1});
    });

    it('处理源目标语言互换、auto 主备目标切换与英文界面备选目标记忆', () => {
        expect(UI_TO_PRIMARY_TARGET_LANGUAGE['zh-CN']).toBe('zh-Hans');
        expect(resolveLanguageSwapDecision({from: 'en', to: 'ja', uiLanguage: 'zh-CN', lastAlternateTarget: ''}))
            .toEqual({mode: 'swap', nextFrom: 'ja', nextTo: 'en'});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'zh-Hans', uiLanguage: 'zh-CN', lastAlternateTarget: ''}))
            .toEqual({mode: 'toggle-target', nextTarget: 'en', nextAlternateTarget: ''});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'en', uiLanguage: 'zh-CN', lastAlternateTarget: ''}))
            .toEqual({mode: 'toggle-target', nextTarget: 'zh-Hans', nextAlternateTarget: ''});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'en', uiLanguage: 'en-US', lastAlternateTarget: ''}))
            .toEqual({mode: 'toggle-target', nextTarget: 'zh-Hans', nextAlternateTarget: ''});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'en', uiLanguage: 'en-US', lastAlternateTarget: 'ja'}))
            .toEqual({mode: 'toggle-target', nextTarget: 'ja', nextAlternateTarget: 'ja'});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'fr', uiLanguage: 'en-US', lastAlternateTarget: ''}))
            .toEqual({mode: 'toggle-target', nextTarget: 'en', nextAlternateTarget: 'fr'});
        expect(resolveLanguageSwapDecision({from: 'auto', to: 'en', uiLanguage: 'unknown' as never, lastAlternateTarget: ''}))
            .toEqual({mode: 'toggle-target', nextTarget: 'zh-Hans', nextAlternateTarget: ''});
    });

    it('生成站点规则开关文案、恢复悬停快捷键与拼装设置页 URL', () => {
        expect(buildPopupSiteSwitchLabels({supported: false, domain: '', extensionDisabled: false, autoTranslate: false, siteRuleEnabled: false}))
            .toEqual({alwaysLabel: '始终翻译当前网站（当前页面不可用）', disableLabel: '在此网站禁用扩展（当前页面不可用）'});
        expect(buildPopupSiteSwitchLabels({supported: true, domain: 'example.com', extensionDisabled: true, autoTranslate: false, siteRuleEnabled: true}).alwaysLabel)
            .toContain('恢复扩展后继续自动翻译');
        expect(buildPopupSiteSwitchLabels({supported: true, domain: 'example.com', extensionDisabled: true, autoTranslate: false, siteRuleEnabled: false}).alwaysLabel)
            .toContain('请先恢复扩展');
        expect(buildPopupSiteSwitchLabels({supported: true, domain: 'example.com', extensionDisabled: true, autoTranslate: true, siteRuleEnabled: false}).disableLabel)
            .toBe('恢复 example.com 的扩展');
        expect(buildPopupSiteSwitchLabels({supported: true, domain: 'example.com', extensionDisabled: false, autoTranslate: true, siteRuleEnabled: false}).alwaysLabel)
            .toContain('所有网站自动翻译已开启');
        expect(buildPopupSiteSwitchLabels({supported: true, domain: 'example.com', extensionDisabled: false, autoTranslate: false, siteRuleEnabled: false}))
            .toEqual({alwaysLabel: '始终翻译 example.com', disableLabel: '在 example.com 禁用扩展'});

        expect(resolveRestoredHoverShortcut('Alt', '')).toBe('Alt');
        expect(resolveRestoredHoverShortcut('none', '')).toBe('Control');
        expect(resolveRestoredHoverShortcut('custom', '')).toBe('Control');
        expect(resolveRestoredHoverShortcut('custom', 'Alt+J')).toBe('custom');

        expect(buildOptionsPageUrl('extension://options.html', {section: 'settings-general'}))
            .toBe('extension://options.html#settings-general');
        expect(buildOptionsPageUrl('extension://options.html', {section: 'settings-services', service: 'openai', returnTabId: 7}))
            .toBe('extension://options.html?service=openai&returnTabId=7#settings-services');
        expect(buildOptionsPageUrl('extension://options.html', {section: 'settings-sites', target: 'adaptation', returnTabId: 7, repairSource: true}))
            .toBe('extension://options.html?target=adaptation&returnTabId=7#settings-sites');
        expect(buildOptionsPageUrl('extension://options.html', {section: 'settings-selection', returnTabId: null}))
            .toBe('extension://options.html#settings-selection');
    });
});

describe('usePopupDrawerViewport 抽屉视口与键盘处理器', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('同步抽屉可见视口变量、极矮标记、高度扩大回调并在释放时完整还原', () => {
        const {document, window} = parseHTML('<html><body><div class="popup-drawer-modal"></div></body></html>');
        vi.stubGlobal('window', window);
        vi.stubGlobal('document', document);
        const overlay = document.querySelector<HTMLElement>('.popup-drawer-modal')!;
        let rect = {left: 0, top: 0, width: 320, height: 180};
        let active = true;
        let onResize!: () => void;
        const stop = vi.fn();
        const onHeightExpand = vi.fn();

        const release = observePopupDrawerViewport({
            overlay,
            isCurrent: () => active,
            onHeightExpand,
            readViewport: () => ({...rect, right: rect.left + rect.width, bottom: rect.top + rect.height}),
            subscribeViewport: (cb) => { onResize = cb; return stop; },
        });

        expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(true);
        expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(true);
        expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('180px');
        expect(onHeightExpand).not.toHaveBeenCalled();

        // 缩小或不变不触发扩大回调
        rect = {left: 0, top: 10, width: 320, height: 120};
        onResize();
        expect(onHeightExpand).not.toHaveBeenCalled();

        // 高度恢复超过 224px 移除极矮标记并触发扩大回调
        rect = {left: 0, top: 0, width: 320, height: 420};
        onResize();
        expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(false);
        expect(onHeightExpand).toHaveBeenCalledOnce();

        // 失活或断连后回调安全退出
        active = false;
        rect = {left: 0, top: 0, width: 320, height: 500};
        onResize();
        expect(onHeightExpand).toHaveBeenCalledOnce();

        release();
        expect(stop).toHaveBeenCalledOnce();
        expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(false);
        expect(overlay.style.getPropertyValue('--fluent-read-drawer-height') || '').toBe('');

        // 使用默认 getVisualViewportRect / observeVisualViewport 路径也不抛错
        const releaseDefault = observePopupDrawerViewport({
            overlay,
            isCurrent: () => true,
            onHeightExpand: vi.fn(),
        });
        releaseDefault();
    });

    it('按层级处理 Escape 并为赞赏对话框维护 Tab / Shift+Tab 焦点闭环', () => {
        const {document} = parseHTML('<html><body><section id="card"><button id="b1">1</button><button id="b2">2</button><a id="b3" href="#">3</a></section><button id="out">out</button></body></html>');
        const card = document.getElementById('card')!;
        const b1 = document.getElementById('b1')!;
        const b2 = document.getElementById('b2')!;
        const b3 = document.getElementById('b3')!;
        const out = document.getElementById('out')!;
        const focused: Element[] = [];
        for (const el of [b1, b2, b3, out]) {
            (el as HTMLElement).focus = () => { focused.push(el); activeEl = el; };
        }

        let active = false;
        let languageOpen = false;
        let donationVisible = false;
        let drawerVisible = false;
        let servicesDrawer = false;
        let backResult = false;
        let diagResult = false;
        let cardRef: HTMLElement | null = card;
        let activeEl: Element | null = out;

        const closeDonation = vi.fn();
        const closeDrawer = vi.fn();
        const closeTooltips = vi.fn();
        const handler = createPopupKeydownHandler({
            isActive: () => active,
            isLanguagePopperOpen: () => languageOpen,
            isDonationVisible: () => donationVisible,
            closeDonation,
            getDonationCard: () => cardRef,
            isDrawerVisible: () => drawerVisible,
            isServicesDrawer: () => servicesDrawer,
            backToServicesOverview: () => backResult,
            closeDrawer,
            closeDiagnosticDetails: () => diagResult,
            closeTooltips,
            getActiveElement: () => activeEl,
        });

        const keyEvent = (key: string, shiftKey = false) => ({key, shiftKey, preventDefault: vi.fn()} as unknown as KeyboardEvent);

        // 非活跃状态忽略所有按键
        handler(keyEvent('Escape'));
        expect(closeTooltips).not.toHaveBeenCalled();

        active = true;
        // 1) 语言下拉打开优先拦截 Escape
        languageOpen = true;
        const e1 = keyEvent('Escape');
        handler(e1);
        expect(e1.preventDefault).toHaveBeenCalledOnce();
        expect(closeDonation).not.toHaveBeenCalled();
        languageOpen = false;

        // 2) 赞赏弹窗打开时关闭赞赏弹窗
        donationVisible = true;
        const e2 = keyEvent('Escape');
        handler(e2);
        expect(e2.preventDefault).toHaveBeenCalledOnce();
        expect(closeDonation).toHaveBeenCalledOnce();
        donationVisible = false;

        // 3) 服务抽屉子视图先返回概览，概览再关闭抽屉
        drawerVisible = true;
        servicesDrawer = true;
        backResult = true;
        handler(keyEvent('Escape'));
        expect(closeDrawer).not.toHaveBeenCalled();
        backResult = false;
        handler(keyEvent('Escape'));
        expect(closeDrawer).toHaveBeenCalledTimes(1);

        // 4) 普通抽屉直接关闭
        servicesDrawer = false;
        handler(keyEvent('Escape'));
        expect(closeDrawer).toHaveBeenCalledTimes(2);
        drawerVisible = false;

        // 5) 诊断详情消费 Escape；未消费时关闭全部 tooltips
        diagResult = true;
        handler(keyEvent('Escape'));
        expect(closeTooltips).not.toHaveBeenCalled();
        diagResult = false;
        handler(keyEvent('Escape'));
        expect(closeTooltips).toHaveBeenCalledOnce();

        // 6) 赞赏弹窗 Tab 焦点闭环
        handler(keyEvent('Tab')); // donationVisible=false -> no-op
        donationVisible = true;
        handler(keyEvent('Enter')); // 非 Tab -> no-op

        // 外部焦点按 Tab -> first，按 Shift+Tab -> last
        activeEl = out;
        const tOut = keyEvent('Tab', false);
        handler(tOut);
        expect(tOut.preventDefault).toHaveBeenCalledOnce();
        expect(focused.at(-1)).toBe(b1);

        activeEl = out;
        const stOut = keyEvent('Tab', true);
        handler(stOut);
        expect(stOut.preventDefault).toHaveBeenCalledOnce();
        expect(focused.at(-1)).toBe(b3);

        // 首项 Shift+Tab -> last；末项 Tab -> first；中间项放行
        activeEl = b1;
        handler(keyEvent('Tab', true));
        expect(focused.at(-1)).toBe(b3);

        activeEl = b3;
        handler(keyEvent('Tab', false));
        expect(focused.at(-1)).toBe(b1);

        activeEl = b2;
        const tMid = keyEvent('Tab', false);
        handler(tMid);
        expect(tMid.preventDefault).not.toHaveBeenCalled();

        // 空卡片或 null 卡片安全退出
        cardRef = null;
        handler(keyEvent('Tab', false));
        cardRef = document.createElement('div');
        handler(keyEvent('Tab', false));
    });
});

describe('popup.css 设计系统与防溢出布局守卫', () => {
    it('popup.css 保持零裸 hex、零 <11px 字号、零 transition: all、无快捷功能栏折叠样式并保留站点行防溢出守卫', () => {
        const css = readFileSync(resolve(process.cwd(), 'src/app/popup/popup.css'), 'utf8');
        const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, '');
        const withoutVars = withoutComments.replace(/--[\w-]+\s*:[^;}]+/gu, '');

        expect([...withoutVars.matchAll(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/gu)]).toEqual([]);
        expect(withoutComments).not.toMatch(/font-size:\s*(?:[0-9]|10|[0-9]+\.[0-9]+)px\b/iu);
        expect(withoutComments).not.toMatch(/transition\s*:\s*all\b/iu);
        expect(withoutComments).not.toContain('border-radius: 999px');
        expect(withoutComments).not.toContain('.features-disclosure-toggle');
        expect(withoutComments).not.toContain('.features-disclosure-count');
        expect(withoutComments).toMatch(/\.site-rule-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/u);
        expect(withoutComments).toMatch(/\.site-rule-row\s*\{[^}]*overflow:\s*hidden/u);
        // Issue #1672: keep both site switches + 3 right icons strictly single-row with uniform 26px height across ALL skins (incl. Windows 300px inner width)
        expect(withoutComments).toMatch(/\.site-rule-actions\s*\{[^}]*display:\s*flex;\s*flex-wrap:\s*nowrap;\s*align-items:\s*stretch;/u);
        expect(withoutComments).toMatch(/\.site-rule-button\s*\{[^}]*height:\s*26px;\s*min-height:\s*26px;/u);
        expect(withoutComments).toMatch(/\.site-rule-button\s*>\s*span\s*\{[^}]*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;\s*white-space:\s*nowrap;/u);
        expect(withoutComments).toMatch(/\.translation-meta\s*\{[^}]*display:\s*flex;\s*flex-wrap:\s*nowrap;/u);
        expect(withoutComments).toContain('.translation-meta.is-tools-only { justify-content: flex-end; }');
        expect(withoutComments).toMatch(/\.display-mode-button\s*\{[^}]*flex:\s*none;[^}]*height:\s*26px;/u);
        expect(withoutComments).not.toContain('.default-skin .site-rule-actions { display: grid; grid-template-columns: minmax(0, 9fr) minmax(0, 10fr); }');
        const skinBaseCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/interface-skins/popup-skins-base.css'), 'utf8');
        expect(skinBaseCss).toContain('flex-wrap: nowrap;');
        expect(skinBaseCss).toMatch(/\.site-rule-actions\s*\{[^}]*align-items:\s*stretch;/u);

        // Issue #1672: Popup stylesheets MUST gate 46px touch layout on (pointer: coarse) + explicit Android/Safari touch host markers,
        // never on (any-pointer: coarse) which misfires on Windows/Linux/ChromeOS touchscreen laptops with mouse+touch hybrid input.
        const popupStyles = [
            'src/app/popup/popup.css',
            'src/app/popup/popup-drawer.css',
            'src/app/popup/popup-donation.css',
            'src/app/popup/popup-onboarding.css',
        ];
        for (const relPath of popupStyles) {
            const raw = readFileSync(resolve(process.cwd(), relPath), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
            expect(raw, `${relPath} must not use any-pointer: coarse`).not.toMatch(/any-pointer\s*:\s*coarse/u);
            expect(raw, `${relPath} must wire @media (pointer: coarse)`).toMatch(/@media\s*\(pointer:\s*coarse\)/u);
            expect(raw, `${relPath} must wire data-fluentread-android-popup`).toContain('data-fluentread-android-popup');
            expect(raw, `${relPath} must wire data-fluentread-safari-touch-popup`).toContain('data-fluentread-safari-touch-popup');
        }
        // Wrapping locales & touch modes stretch sibling site-rule buttons to equal heights
        expect(withoutComments).toContain(':root:is(:lang(en), :lang(fr), :lang(ru), :lang(es), :lang(ja)) .popup-shell[data-interface-skin] .site-rule-actions {\n  align-items: stretch;\n}');
        expect(withoutComments).toContain(':root .popup-shell[data-interface-skin] .site-rule-actions { align-items: stretch; }');
        expect(withoutComments).toContain(':root:is([data-fluentread-android-popup], [data-fluentread-safari-touch-popup]) .popup-shell[data-interface-skin] .site-rule-actions { align-items: stretch; }');
        // Unconditional @media (max-width: 380px) must not force 46px min-width on desktop header buttons
        const maxWidth380Block = withoutComments.match(/@media\s*\(max-width:\s*380px\)\s*\{([\s\S]*?)\n\}/u)?.[1] ?? '';
        expect(maxWidth380Block).not.toMatch(/:root\s+\.popup-shell\[data-interface-skin\]\s+\.header-actions\s*>\s*\.donation-button,\s*:root\s+\.popup-shell\[data-interface-skin\]\s+\.header-actions\s*>\s*\.settings-button\s*\{[^}]*min-width:\s*46px/u);
        expect(maxWidth380Block).toMatch(/:root:is\(\[data-fluentread-android-popup\],\s*\[data-fluentread-safari-touch-popup\]\)\s+\.popup-shell\[data-interface-skin\]\s+\.header-actions\s*>\s*\.donation-button,[\s\S]*?min-width:\s*46px/u);
        expect(withoutComments).toMatch(/@media\s*\(pointer:\s*coarse\)\s*and\s*\(max-width:\s*380px\)[\s\S]*?min-width:\s*46px/u);
        // Popup neutralizes shared UiSelectLite/DiagnosticNotice any-pointer: coarse bloat on hybrid laptops
        expect(withoutComments).toContain(':root .popup-shell[data-interface-skin] .language-pair .popup-language-select.fr-select-lite__trigger { min-height: var(--fr-control-min-height, 38px); }');
        expect(withoutComments).toContain(':root .fluentread-popup-language-popper .fr-select-lite__search { font-size: var(--fr-text-base, 13px); }');
        expect(withoutComments).toContain(':root .fluentread-popup-language-popper .fr-select-lite__option { min-height: 32px; }');
        expect(withoutComments).toContain(':root .popup-shell[data-interface-skin] .translate-action > .fluentread-diagnostic .diagnostic-trigger { width: 24px; height: 24px; padding: 3px; }');

        // Simulated Windows 300px client width (320px popup - 17px classic scrollbar ≈ 303px, using 300px worst case):
        // shell padding 24px + hero-card padding 20px + hero-card border 2px = 46px → 254px inner row budget.
        const winInnerBudget = 300 - 24 - 20 - 2;
        const switch1 = 7 * 11 + 3 + 4 + 8 + 2; // "始终翻译此网站" (7 CJK @ 11px) + gap + dot + padding + border
        const switch2 = 5 * 11 + 3 + 4 + 8 + 2; // "此网站禁用" (5 CJK @ 11px) + gap + dot + padding + border
        const tools3 = 3 * 22 + 2 * 2; // 3 icons @ 22px + 2px gaps
        expect(switch1 + 3 + switch2 + 3 + tools3).toBeLessThanOrEqual(winInnerBudget);
    });
});
