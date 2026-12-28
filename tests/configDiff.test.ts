import {describe, expect, it} from 'vitest';

import {buildConfigDiff, configDiffFieldLabel} from '@/src/core/config/diff';
import {CONFIG_CREDENTIAL_FIELDS} from '@/src/core/config/credentials';
import {EXCLUDED_DIFF_FIELDS} from '@/src/core/config/diffLabels';
import {formatRecord, localizeConfigDiffValue} from '@/src/core/config/diffFormatters';
import {registerUiLanguageBundle, translate, translateLegacyText} from '@/src/core/i18n';
import {UI_LANGUAGE_BUNDLES} from '@/src/core/i18n/bundles';
import {Config} from '@/src/core/config/model';
import {createApiKeyRequirementKey} from '@/src/core/config/validation';

function group(result: ReturnType<typeof buildConfigDiff>, id: string) {
    return result.groups.find((item) => item.id === id);
}

describe('配置差异预览', () => {
    it('工具栏点击行为在历史预览中显示可读选择', () => {
        expect(group(buildConfigDiff({toolbarClickAction: 'popup'}, {toolbarClickAction: 'translate'}), 'general')?.changes).toEqual([
            {key: 'toolbarClickAction', label: '工具栏图标点击行为', before: '打开快捷面板', after: '翻译/显示原文'},
        ]);
        expect(group(buildConfigDiff({uiLanguage: 'zh-CN'}, {uiLanguage: 'zh-TW'}), 'general')?.changes).toEqual([
            {key: 'uiLanguage', label: '界面语言', before: '中文', after: '繁體中文'},
        ]);
    });
    it('用可读选项展示侧边栏范围', () => {
        const result = buildConfigDiff({translationSidepanelScope: 'tab'}, {translationSidepanelScope: 'window'});
        expect(group(result, 'general')?.changes).toEqual([
            {key: 'translationSidepanelScope', label: '侧边栏显示范围', before: '仅当前标签页', after: '整个窗口'},
        ]);
    });
    it('独立比较共享配置节点在另一份配置中的各个副本', () => {
        const shared = {scope: 'tab'};
        const before = {futurePreferences: {first: shared, second: shared}};
        const after = {futurePreferences: {first: {scope: 'tab'}, second: {scope: 'tab'}}};
        expect(buildConfigDiff(before, after).changeCount).toBe(0);
        after.futurePreferences.first.scope = 'window';
        expect(buildConfigDiff(before, after).changeCount).toBe(1);
    });
    it('词典来源在历史与同步预览中显示可读选项', () => {
        expect(group(buildConfigDiff({selectionDictionarySource: 'auto'}, {selectionDictionarySource: 'free-dictionary'}), 'translation')?.changes).toEqual([
            {key: 'selectionDictionarySource', label: '词典来源', before: '默认（自动选择）', after: 'Free Dictionary API'},
        ]);
    });
    it('浏览器默认译文字体以可读设置名称展示启停，独立于原有译文外观', () => {
        expect(configDiffFieldLabel('browserDefaultTranslationFont')).toBe('浏览器默认译文字体');
        expect(configDiffFieldLabel('matchSourceFont')).toBe('译文字体对齐原文');
        expect(group(buildConfigDiff({matchSourceFont: true}, {matchSourceFont: false}), 'general')?.changes).toEqual([
            {key: 'matchSourceFont', label: '译文字体对齐原文', before: '开启', after: '关闭'},
        ]);
        for (const enabled of [true, false]) {
            const result = buildConfigDiff({browserDefaultTranslationFont: !enabled, translationAppearance: {fontFamily: 'mono'}},
                {browserDefaultTranslationFont: enabled, translationAppearance: {fontFamily: 'mono'}});
            expect(result.changeCount).toBe(1);
            expect(group(result, 'general')?.changes).toEqual([{key: 'browserDefaultTranslationFont', label: '浏览器默认译文字体',
                before: enabled ? '关闭' : '开启', after: enabled ? '开启' : '关闭'}]);
        }
    });
    it('组合配置以策略、成员和单成员超时展示，空及旧损坏条目仍可预览', () => {
        expect(configDiffFieldLabel('compositeTranslationProviders')).toBe('组合翻译服务');
        const preview = buildConfigDiff({compositeTranslationProviders: []}, {compositeTranslationProviders: [
            {id: 'composite:work', name: '工作组合', strategy: 'smart', services: ['google', 'microsoft'], timeoutMs: 12_000},
            {id: 'composite:random', name: '随机组合', strategy: 'random', services: ['google'], timeoutMs: 1000},
            {id: 'composite:empty', name: '', services: false},
            42,
        ]});
        const serialized = JSON.stringify(group(preview, 'translationServices'));
        expect(serialized).toContain('工作组合（智能；成员：谷歌翻译');
        expect(serialized).toContain('随机组合（随机');
        expect(serialized).toContain('未命名组合（轮流；成员：无');
        expect(serialized).toContain('单次超时：12000 ms');
        expect(buildConfigDiff({compositeTranslationProviders: null}, {compositeTranslationProviders: []}).groups[0].changes[0].before).toBe('无');
    });

    it('AI 请求超时归入高级设置并使用秒单位预览', () => {
        expect(configDiffFieldLabel('aiRequestTimeoutMs')).toBe('AI 翻译请求超时');
        expect(group(buildConfigDiff({aiRequestTimeoutMs: 120_000}, {aiRequestTimeoutMs: 300_000}), 'advanced')?.changes).toEqual([
            {key: 'aiRequestTimeoutMs', label: 'AI 翻译请求超时', before: '120 秒', after: '300 秒'},
        ]);
        expect(group(buildConfigDiff({aiRequestTimeoutMs: 'invalid'}, {aiRequestTimeoutMs: 120_000}), 'advanced')?.changes[0].before).toBe('invalid');
    });
    it('原生合批偏好按服务展示开启和关闭，不暴露配置字段名', () => {
        expect(configDiffFieldLabel('nativeBatchTranslationEnabled')).toBe('原生翻译合批');
        const result = buildConfigDiff(
            {nativeBatchTranslationEnabled: {google: true, microsoft: false}},
            {nativeBatchTranslationEnabled: {google: false, microsoft: true}},
        );
        expect(group(result, 'translationServices')?.changes).toEqual([
            {key: 'nativeBatchTranslationEnabled.google', label: '谷歌翻译开启合并', before: '开启', after: '关闭'},
            {key: 'nativeBatchTranslationEnabled.microsoft', label: '微软翻译开启合并', before: '关闭', after: '开启'},
        ]);
    });
    it('图片识别方式在历史中使用与设置相同的可读名称', () => {
        expect(group(buildConfigDiff({imageTranslationOcrEngine: 'tesseract'}, {imageTranslationOcrEngine: 'paddle'}), 'imageTranslation')?.changes).toEqual([
            {key: 'imageTranslationOcrEngine', label: '图片识别方式', before: 'Tesseract（轻量模型）', after: 'PaddleOCR（标准模型）'},
        ]);
        expect(group(buildConfigDiff({imageTranslationOcrEngine: 'hybrid'}, {imageTranslationOcrEngine: 'vision'}), 'imageTranslation')?.changes).toEqual([
            {key: 'imageTranslationOcrEngine', label: '图片识别方式', before: '智能混合（推荐）', after: '云端视觉'},
        ]);
        expect(group(buildConfigDiff({imageTranslationInferenceBackend: 'auto'}, {imageTranslationInferenceBackend: 'cpu'}), 'imageTranslation')?.changes).toEqual([
            {key: 'imageTranslationInferenceBackend', label: '本地处理后端', before: '自动', after: 'CPU（WASM）'},
        ]);
    });
    it('云备份只能获得已知设置名称；词库选择和功能偏好保持可辨认摘要', () => {
        expect(configDiffFieldLabel('hotkey')).toBe('鼠标悬浮快捷键');
        expect(configDiffFieldLabel('private-fixture-key')).toBeUndefined();
        const before={documentGlossaryIds:null,videoGlossaryIds:[],selectionTranslatorPresentation:'card',freeTranslationOrder:['google'],freeTranslationMode:'sequential',freeTranslationTimeoutMs:1000,freeTranslationCooldownMs:5000,bilingualSentenceHighlightProfiles:[{name:'一'},'旧样式'],glossaryLibraries:[{entries:[]},{}]};
        const after={documentGlossaryIds:['one'],videoGlossaryIds:'legacy',selectionTranslatorPresentation:'plain',freeTranslationOrder:'legacy',freeTranslationMode:'auto',freeTranslationTimeoutMs:3000,freeTranslationCooldownMs:8000,bilingualSentenceHighlightProfiles:'legacy',glossaryLibraries:'legacy'};
        const result=buildConfigDiff(before,after);
        expect(result.changeCount).toBe(9);
        const preview=JSON.stringify(result.groups);
        expect(preview).toContain('跟随全局词库');expect(preview).toContain('不使用术语库');expect(preview).toContain('指定 1 套词库');
        for (const glossaryIds of [null,[],['one'],'legacy']) expect(buildConfigDiff({quickTranslationProfiles:[]},{quickTranslationProfiles:[{action:'hover',hotkey:'Alt',glossaryIds}]}).changeCount).toBe(1);
    });
    it('漫画预译窗口以用户可理解名称显示，零页可以撤销恢复', () => {
        const changes=group(buildConfigDiff({imageTranslationMangaPrefetchPages:3},{imageTranslationMangaPrefetchPages:0}),'imageTranslation')?.changes;
        expect(changes).toEqual([{key:'imageTranslationMangaPrefetchPages',label:'提前翻译后续页面',before:'3',after:'0'}]);
    });
    it('翻译中心布局在历史中以阅读方式展示', () => {
        expect(group(buildConfigDiff({translationCenterLayout: 'list'}, {translationCenterLayout: 'grid'}), 'tools')?.changes).toEqual([
            {key: 'translationCenterLayout', label: '翻译中心结果布局', before: '列表阅读', after: '并排对比'},
        ]);
    });
    it('双向划词开关使用对用户可见的启停状态', () => {
        for (const enabled of [true, false]) {
            const changes = group(buildConfigDiff(
                {selectionTranslatorBidirectional: !enabled, disableSelectionTranslator: enabled},
                {selectionTranslatorBidirectional: enabled, disableSelectionTranslator: !enabled},
            ), 'translation')?.changes;
            expect(changes).toEqual([
                {key: 'disableSelectionTranslator', label: '划词翻译', before: enabled ? '关闭' : '开启', after: enabled ? '开启' : '关闭'},
                {key: 'selectionTranslatorBidirectional', label: '中英双向划词', before: enabled ? '关闭' : '开启', after: enabled ? '开启' : '关闭'},
            ]);
        }
    });
    it('快捷方案区分局部、悬停与全文动作，局部不借用全文范围', () => {
        for (const [action, label] of [['section', '局部'], ['hover', '悬停'], ['full-page', '全文']] as const) {
            const result = buildConfigDiff({quickTranslationProfiles: []}, {quickTranslationProfiles: [
                {id: 'quick-one', enabled: true, action, hotkey: 'Ctrl+J', fullPageMode: 'all'},
            ]});
            const preview = group(result, 'translation')?.changes[0].after;
            expect(preview).toBe(`${label} Ctrl+J：默认服务，默认语言，默认显示${action === 'full-page' ? '，立即翻译到网页底部' : ''}`);
        }
    });
    it('悬浮球拖动后的高度在配置历史中以比例显示', () => {
        expect(group(buildConfigDiff(
            {floatingBallVerticalPosition: null},
            {floatingBallVerticalPosition: 0.25},
        ), 'translation')?.changes).toEqual([{
            key: 'floatingBallVerticalPosition', label: '悬浮球高度', before: '居中', after: '25%',
        }]);
    });

    it('字幕校时记录保留正负偏移和毫秒单位', () => {
        const changes = group(buildConfigDiff({videoSubtitleOffsetMs: -500}, {videoSubtitleOffsetMs: 1000}), 'videoSubtitles')?.changes;
        expect(changes).toEqual([{key: 'videoSubtitleOffsetMs', label: '字幕时间偏移', before: '-500ms', after: '1000ms'}]);
    });

    it('不翻译的语言以可读语言名预览，清空或非法旧值显示为无', () => {
        const changes = group(buildConfigDiff({excludedLanguages: []}, {excludedLanguages: ['ja', 'zh-Hant']}), 'translation')?.changes;
        expect(changes).toHaveLength(1);
        expect(changes?.[0]).toMatchObject({key: 'excludedLanguages', label: '不翻译的语言', before: '无'});
        expect(changes?.[0].after.split('、')).toHaveLength(2);
        expect(changes?.[0].after).not.toMatch(/\bja\b|zh-Hant/u);
        const legacy = group(buildConfigDiff({excludedLanguages: 'ja'}, {excludedLanguages: ['ja']}), 'translation')?.changes;
        expect(legacy?.[0]).toMatchObject({key: 'excludedLanguages', before: '无'});
        expect(legacy?.[0].after).toBe(changes?.[0].after.split('、')[0]);
    });

    it('只翻译指定源语言以开启关闭预览', () => {
        const changes = group(buildConfigDiff({pageSourceLanguageOnly: false}, {pageSourceLanguageOnly: true}), 'translation')?.changes;
        expect(changes).toEqual([{key: 'pageSourceLanguageOnly', label: '只翻译指定源语言', before: '关闭', after: '开启'}]);
    });

    it('常用服务的添加与删除记录为独立偏好，缺失旧值也能预览', () => {
        const changes = group(buildConfigDiff({favoriteServices: []}, {favoriteServices: ['openai']}), 'translationServices')?.changes;
        expect(changes).toEqual([{key: 'favoriteServices', label: '常用翻译服务', before: '无', after: 'OpenAI'}]);
        expect(group(buildConfigDiff({}, {favoriteServices: ['openai']}), 'translationServices')?.changes[0].after).toBe('OpenAI');
    });

    it('术语库内容变化但规模相同时会标记内容已更新', () => {
        const result = buildConfigDiff(
            {glossaryLibraries: [{name: '产品词库', entries: [{source: 'API', target: '接口'}]}]},
            {glossaryLibraries: [{name: '产品词库', entries: [{source: 'SDK', target: '开发包'}]}]},
        );
        expect(group(result, 'translation')?.changes).toEqual([{
            key: 'glossaryLibraries',
            label: '术语库内容',
            before: '1 套词库，1 条术语',
            after: '1 套词库，1 条术语（内容已更新）',
        }]);
    });

    it('高级设置识别范围以开启关闭预览，撤销时方向可读', () => {
        expect(group(buildConfigDiff({translationScope: 'content'}, {translationScope: 'all'}), 'advanced')?.changes).toEqual([
            {key: 'translationScope', label: '识别全部节点', before: '关闭', after: '开启'},
        ]);
        expect(group(buildConfigDiff({translationScope: 'all'}, {translationScope: 'content'}), 'advanced')?.changes).toEqual([
            {key: 'translationScope', label: '识别全部节点', before: '开启', after: '关闭'},
        ]);
    });

    it('悬浮球进阶设置以用户可见文案预览，禁用名单归入网站规则', () => {
        const result = buildConfigDiff({
            floatingBallToolsDisplay: 'hover',
            floatingBallHoverDelay: 0,
            floatingBallClickAction: 'translate',
            floatingBallCompact: false,
            floatingBallSettingsEntryVisible: true,
            floatingBallCollapsedOpacity: 52,
            floatingBallDefaultMargin: 0,
            floatingBallPopoutMargin: 20,
        }, {
            floatingBallToolsDisplay: 'always',
            floatingBallHoverDelay: 500,
            floatingBallClickAction: 'none',
            floatingBallCompact: true,
            floatingBallSettingsEntryVisible: false,
            floatingBallCollapsedOpacity: 20,
            floatingBallDefaultMargin: -18,
            floatingBallPopoutMargin: -18,
        });

        expect(group(result, 'general')?.changes).toEqual([
            {key: 'floatingBallToolsDisplay', label: '悬浮球按钮显示方式', before: '悬停时显示', after: '始终显示'},
            {key: 'floatingBallHoverDelay', label: '悬浮球展开延迟', before: '0 ms', after: '500 ms'},
            {key: 'floatingBallClickAction', label: '悬浮球点击行为', before: '翻译/显示原文', after: '仅拖动'},
            {key: 'floatingBallCompact', label: '缩小悬浮球', before: '关闭', after: '开启'},
            {key: 'floatingBallSettingsEntryVisible', label: '悬浮球设置入口', before: '开启', after: '关闭'},
            {key: 'floatingBallCollapsedOpacity', label: '悬浮球收起不透明度', before: '52%', after: '20%'},
            {key: 'floatingBallDefaultMargin', label: '悬浮球默认边距', before: '0 px', after: '-18 px'},
            {key: 'floatingBallPopoutMargin', label: '悬浮球弹出边距', before: '20 px', after: '-18 px'},
        ]);

        const domains = buildConfigDiff({floatingBallDisabledDomains: []}, {floatingBallDisabledDomains: ['example.com']});
        expect(group(domains, 'siteRules')?.changes).toEqual([
            {key: 'floatingBallDisabledDomains', label: '禁用悬浮球网站', before: '无', after: 'example.com'},
        ]);
    });

    it('段落处理与侧边栏设置在高级分组预览为可读文案', () => {
        const result = buildConfigDiff({
            sidebarTranslationEnabled: false,
            minTranslationTextLength: 2,
            eagerTranslationCharacters: 4999,
            longParagraphLineBreakEnabled: false,
            translationBeforeOriginal: false,
        }, {
            sidebarTranslationEnabled: true,
            minTranslationTextLength: 6,
            eagerTranslationCharacters: 0,
            longParagraphLineBreakEnabled: true,
            translationBeforeOriginal: true,
        });

        expect(group(result, 'advanced')?.changes).toEqual([
            {key: 'sidebarTranslationEnabled', label: '侧边栏翻译', before: '关闭', after: '开启'},
            {key: 'minTranslationTextLength', label: '翻译段落最少字符数', before: '2 字符', after: '6 字符'},
            {key: 'eagerTranslationCharacters', label: '免滚动预翻译字符数', before: '4999 字符', after: '0 字符'},
            {key: 'longParagraphLineBreakEnabled', label: '长段落自动换行', before: '关闭', after: '开启'},
            {key: 'translationBeforeOriginal', label: '译文在原文之前', before: '关闭', after: '开启'},
        ]);

        const tagDiff = buildConfigDiff({excludedTags: []}, {excludedTags: ['blockquote', '.no-trans']});
        expect(group(tagDiff, 'translation')?.changes).toEqual([
            {key: 'excludedTags', label: '不翻译的标签', before: '无', after: 'blockquote、.no-trans'},
        ]);
        const invalidTagDiff = buildConfigDiff({excludedTags: null}, {excludedTags: ['mark']});
        expect(group(invalidTagDiff, 'translation')?.changes).toEqual([
            {key: 'excludedTags', label: '不翻译的标签', before: '未设置', after: 'mark'},
        ]);
    });

    it('语言配置差异明确标出简体与繁体名称', () => {
        const result = buildConfigDiff({from: 'zh-Hans', to: 'zh-Hans', inputBoxTranslationTarget: 'zh-Hans',
            translationCenterSourceLanguage: 'zh-Hans', translationCenterTargetLanguage: 'zh-Hans'},
        {from: 'zh-Hant', to: 'zh-Hant', inputBoxTranslationTarget: 'zh-Hant',
            translationCenterSourceLanguage: 'zh-Hant', translationCenterTargetLanguage: 'zh-Hant'});
        const languageChanges = result.groups.flatMap(item => item.changes);
        expect(languageChanges).toHaveLength(5);
        expect(languageChanges.every(item => item.before === '简体中文' && item.after === '繁體中文')).toBe(true);
    });

    it('用完整 API 套餐名称预览 DeepL Free 与 Pro 的切换', () => {
        const result = buildConfigDiff({deeplApiPlan: 'free'}, {deeplApiPlan: 'pro'});

        expect(group(result, 'translationServices')?.changes).toEqual([
            {key: 'deeplApiPlan', label: 'DeepL API 套餐', before: 'API Free（免费）', after: 'API Pro（付费）'},
        ]);
    });

    it('格式化界面语言选择，包括西班牙语', () => {
        const result = buildConfigDiff({uiLanguage: 'zh-CN'}, {uiLanguage: 'es-ES'});

        expect(group(result, 'general')?.changes).toEqual([
            {key: 'uiLanguage', label: '界面语言', before: '中文', after: 'Español'},
        ]);
    });

    it('用用户可见名称预览段落加载样式变化', () => {
        const result = buildConfigDiff(
            {translationLoadingStyle: 'minimal'},
            {translationLoadingStyle: 'sparkle'},
        );

        expect(group(result, 'advanced')?.changes).toContainEqual({
            key: 'translationLoadingStyle',
            label: '段落加载样式',
            before: '简洁',
            after: '星光',
        });

        const randomDiff = buildConfigDiff(
            {translationLoadingStyle: 'daily-random'},
            {translationLoadingStyle: 'each-random'},
        );
        expect(group(randomDiff, 'advanced')?.changes).toContainEqual({
            key: 'translationLoadingStyle',
            label: '段落加载样式',
            before: '每日随机',
            after: '每次随机',
        });
    });

    it('预览双语逐句高亮开关', () => {
        const result = buildConfigDiff({bilingualSentenceHighlightEnabled: false}, {
            bilingualSentenceHighlightEnabled: true,
        });

        expect(group(result, 'translation')?.changes).toEqual(expect.arrayContaining([expect.objectContaining({
            key: 'bilingualSentenceHighlightEnabled',
            label: '双语逐句高亮',
            before: '关闭',
            after: '开启',
        })]));
    });

    it('逐句高亮外观作为阅读辅助设置参与差异预览', () => {
        const result = buildConfigDiff({bilingualSentenceHighlightStyle: 'rose'}, {bilingualSentenceHighlightStyle: 'mint'});
        expect(group(result, 'translation')?.changes).toContainEqual({key: 'bilingualSentenceHighlightStyle', label: '逐句高亮样式', before: '柔光粉', after: '薄荷清风'});
    });

    it('逐句高亮 CSS 和命名快照使用可读的配置差异', () => {
        const profile = {id: 'night', name: '夜间阅读', style: 'slate', appearance: {customCss: 'color: navy;'}};
        const added = buildConfigDiff({bilingualSentenceHighlightProfiles: [], activeSentenceHighlightProfileId: '', bilingualSentenceHighlightAppearance: {customCss: ''}}, {
            bilingualSentenceHighlightProfiles: [profile], activeSentenceHighlightProfileId: 'night', bilingualSentenceHighlightAppearance: {customCss: 'color: navy;\ntext-decoration: underline;'},
        });
        expect(group(added, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'bilingualSentenceHighlightProfiles', label: '已保存的逐句高亮样式', before: '无', after: '夜间阅读'},
            {key: 'activeSentenceHighlightProfileId', label: '当前逐句高亮配置', before: '未选择', after: '已选择保存的配置'},
            {key: 'bilingualSentenceHighlightAppearance.customCss', label: 'CSS', before: '跟随预设', after: 'color: navy; text-decoration: underline;'},
        ]));
        const updated = buildConfigDiff({bilingualSentenceHighlightProfiles: [profile], activeSentenceHighlightProfileId: 'night'}, {
            bilingualSentenceHighlightProfiles: [{...profile, appearance: {customCss: 'color: red;'}}], activeSentenceHighlightProfileId: 'another',
        });
        expect(group(updated, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'bilingualSentenceHighlightProfiles', label: '已保存的逐句高亮样式', before: '夜间阅读', after: '夜间阅读（内容已更新）'},
            {key: 'activeSentenceHighlightProfileId', label: '当前逐句高亮配置', before: '已选择保存的配置', after: '已选择保存的配置（内容已更新）'},
        ]));
    });

    it('逐项预览译文外观微调，默认颜色与百分比使用可读文案', () => {
        const defaults = {textColor: '', backgroundColor: '', lineColor: '', fillColor: '', fontScale: 100, fontWeight: 'default', fontFamily: 'default', opacity: 100, customCss: ''};
        const result = buildConfigDiff({style: 1, translationAppearance: defaults}, {
            style: 24,
            translationAppearance: {...defaults, lineColor: '#ef4776', fontScale: 115, fontWeight: 'semibold', fontFamily: 'serif', opacity: 80},
        });

        expect(group(result, 'general')?.changes).toEqual(expect.arrayContaining([
            {key: 'style', label: '译文样式', before: '加粗显示', after: '双下划线'},
            {key: 'translationAppearance.lineColor', label: '线条颜色', before: '默认', after: '#ef4776'},
            {key: 'translationAppearance.fontScale', label: '译文字号', before: '100%', after: '115%'},
            {key: 'translationAppearance.fontWeight', label: '译文字重', before: '默认', after: '中粗'},
            {key: 'translationAppearance.fontFamily', label: '译文字体', before: '默认', after: '衬线'},
            {key: 'translationAppearance.opacity', label: '译文不透明度', before: '100%', after: '80%'},
        ]));
        const reverted = buildConfigDiff({translationAppearance: {fontWeight: 'bold', fontFamily: 'mono', textColor: '#1d4ed8'}}, {
            translationAppearance: {fontWeight: 'normal', fontFamily: 'sans', textColor: '', unknownField: true},
        });
        expect(group(reverted, 'general')?.changes).toEqual(expect.arrayContaining([
            {key: 'translationAppearance.fontWeight', label: '译文字重', before: '加粗', after: '常规'},
            {key: 'translationAppearance.fontFamily', label: '译文字体', before: '等宽', after: '无衬线'},
            {key: 'translationAppearance.textColor', label: '译文颜色', before: '#1d4ed8', after: '默认'},
            {key: 'translationAppearance.unknownField', label: 'unknownField', before: '未设置', after: '开启'},
        ]));
    });

    it('显示圈选的独立翻译方式和服务变更', () => {
        const result = buildConfigDiff({areaTranslationMode: 'standard', areaTranslationService: ''}, {
            areaTranslationMode: 'ai', areaTranslationService: 'microsoft',
        });
        expect(group(result, 'areaTranslation')?.changes).toEqual(expect.arrayContaining([
            {key: 'areaTranslationMode', label: '圈选翻译方式', before: '标准翻译', after: 'AI 上下文增强'},
            {key: 'areaTranslationService', label: '圈选翻译服务', before: '跟随当前服务', after: '微软翻译'},
        ]));
    });

    it('显示圈选快捷键的预设切换与自定义录制', () => {
        const preset = buildConfigDiff({selectionAreaHotkey: 'Shift+Z'}, {selectionAreaHotkey: 'Alt+X'});
        expect(group(preset, 'areaTranslation')?.changes).toEqual(expect.arrayContaining([
            {key: 'selectionAreaHotkey', label: '圈选快捷键', before: 'Shift+Z', after: 'Alt+X'},
        ]));
        const custom = buildConfigDiff({selectionAreaHotkey: 'Shift+Z', customSelectionAreaHotkey: ''}, {
            selectionAreaHotkey: 'custom', customSelectionAreaHotkey: 'Alt+K',
        });
        expect(group(custom, 'areaTranslation')?.changes).toEqual(expect.arrayContaining([
            {key: 'selectionAreaHotkey', label: '圈选快捷键', before: 'Shift+Z', after: '自定义快捷键'},
            {key: 'customSelectionAreaHotkey', label: '自定义圈选快捷键', before: '未设置', after: 'Alt+K'},
        ]));
    });

    it('显示段落复制的开关、快捷键与复制内容口径', () => {
        const changed = buildConfigDiff(
            {paragraphCopyEnabled: true, paragraphCopyHotkey: 'Alt+C', paragraphCopyContent: 'auto'},
            {paragraphCopyEnabled: false, paragraphCopyHotkey: 'Shift+D', paragraphCopyContent: 'bilingual'},
        );
        expect(group(changed, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'paragraphCopyEnabled', label: '段落复制', before: '开启', after: '关闭'},
            {key: 'paragraphCopyHotkey', label: '段落复制快捷键', before: 'Alt+C', after: 'Shift+D'},
            {key: 'paragraphCopyContent', label: '段落复制内容', before: '跟随页面显示', after: '原文和译文'},
        ]));
        const custom = buildConfigDiff({paragraphCopyHotkey: 'Alt+C', customParagraphCopyHotkey: ''}, {
            paragraphCopyHotkey: 'custom', customParagraphCopyHotkey: 'Alt+J',
        });
        expect(group(custom, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'paragraphCopyHotkey', label: '段落复制快捷键', before: 'Alt+C', after: '自定义快捷键'},
            {key: 'customParagraphCopyHotkey', label: '自定义段落复制快捷键', before: '未设置', after: 'Alt+J'},
        ]));
    });

    it('显示局部翻译快捷键的开关与组合', () => {
        const changed = buildConfigDiff(
            {sectionTranslationHotkeyEnabled: false, sectionTranslationHotkey: 'Alt+R', customSectionTranslationHotkey: ''},
            {sectionTranslationHotkeyEnabled: true, sectionTranslationHotkey: 'custom', customSectionTranslationHotkey: 'Alt+J'},
        );
        expect(group(changed, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'sectionTranslationHotkeyEnabled', label: '局部翻译快捷键', before: '关闭', after: '开启'},
            {key: 'sectionTranslationHotkey', label: '局部翻译快捷键组合', before: 'Alt+R', after: '自定义快捷键'},
            {key: 'customSectionTranslationHotkey', label: '自定义局部翻译快捷键', before: '未设置', after: 'Alt+J'},
        ]));
    });

    it('记住的区域在历史中区分自动、提醒和停用状态，并允许预览损坏的旧快照', () => {
        const reminder = {id: 'comments', site: 'example.com/comments/', mode: 'remind', enabled: true};
        const automatic = {id: 'article', site: 'docs.example.com', mode: 'auto', enabled: false};
        const changed = buildConfigDiff(
            {sectionTranslationRules: [reminder, automatic]},
            {sectionTranslationRules: [{...reminder, mode: 'auto'}, {...automatic, mode: 'remind', enabled: true}]},
        );
        expect(group(changed, 'translation')?.changes).toEqual([{
            key: 'sectionTranslationRules', label: '记住的翻译区域',
            before: 'example.com/comments/ · 提醒、docs.example.com · 自动 · 已停用',
            after: 'example.com/comments/ · 自动、docs.example.com · 提醒',
        }]);
        const legacy = buildConfigDiff(
            {sectionTranslationRules: '旧版区域记录'},
            {sectionTranslationRules: [null, '旧版区域记录', automatic]},
        );
        expect(group(legacy, 'translation')?.changes).toEqual([{
            key: 'sectionTranslationRules', label: '记住的翻译区域',
            before: '旧版区域记录',
            after: '未设置、旧版区域记录、docs.example.com · 自动 · 已停用',
        }]);
    });

    it('显示界面皮肤和 Popup 栏目可见性，并安全处理异常栏目值', () => {
        const result = buildConfigDiff({
            interfaceSkin: 'default',
            interfaceVisibility: {
                popupQuickFeatures: true,
                popupSiteRule: true,
                popupFooter: true,
            },
            popupModuleOrder: ['translation', 'siteRule', 'quickFeatures', 'footer'],
            popupQuickFeatureVisibility: {
                hover: true,
                selection: true,
                appearance: true,
                image: true,
                video: true,
                document: true,
            },
            popupQuickFeatureOrder: ['hover', 'selection', 'appearance', 'image', 'video', 'document'],
            popupInlineToolVisibility: {
                highlight: true,
                pageFont: true,
                displayMode: true,
            },
        }, {
            interfaceSkin: 'liquid-glass',
            interfaceVisibility: {
                popupQuickFeatures: false,
                popupSiteRule: true,
                popupFooter: false,
            },
            popupModuleOrder: ['quickFeatures', 'translation', 'siteRule', 'footer'],
            popupQuickFeatureVisibility: {
                hover: true,
                selection: true,
                appearance: true,
                image: false,
                video: true,
                document: true,
            },
            popupQuickFeatureOrder: ['document', 'hover', 'selection', 'appearance', 'image', 'video'],
            popupInlineToolVisibility: {
                highlight: false,
                pageFont: true,
                displayMode: false,
            },
        });

        expect(group(result, 'general')?.changes).toEqual(expect.arrayContaining([
            {key: 'interfaceSkin', label: '界面皮肤', before: '默认经典', after: '液态玻璃'},
            {
                key: 'interfaceVisibility',
                label: '界面栏目',
                before: '快捷功能栏开启、当前网站栏目开启、底部信息栏开启',
                after: '快捷功能栏关闭、当前网站栏目开启、底部信息栏关闭',
            },
            {
                key: 'popupModuleOrder',
                label: '菜单栏布局顺序',
                before: '翻译控制 → 当前网站栏目 → 快捷功能栏 → 底部信息栏',
                after: '快捷功能栏 → 翻译控制 → 当前网站栏目 → 底部信息栏',
            },
            {
                key: 'popupQuickFeatureVisibility',
                label: '快捷功能卡片',
                before: '鼠标悬停翻译：显示、划词翻译：显示、译文显示：显示、图片翻译：显示、文档翻译：显示',
                after: '鼠标悬停翻译：显示、划词翻译：显示、译文显示：显示、图片翻译：隐藏、文档翻译：显示',
            },
            {
                key: 'popupQuickFeatureOrder',
                label: '快捷功能顺序',
                before: '鼠标悬停翻译 → 划词翻译 → 译文显示 → 图片翻译 → video → 文档翻译',
                after: '文档翻译 → 鼠标悬停翻译 → 划词翻译 → 译文显示 → 图片翻译 → video',
            },
            {
                key: 'popupInlineToolVisibility',
                label: '行内工具按钮',
                before: '此页面智能高亮：显示、使用浏览器默认字体：显示、只显示译文：显示',
                after: '此页面智能高亮：隐藏、使用浏览器默认字体：显示、只显示译文：隐藏',
            },
        ]));

        expect(buildConfigDiff({popupInlineToolVisibility: null}, {popupInlineToolVisibility: true}).groups).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    changes: expect.arrayContaining([
                        expect.objectContaining({key: 'popupInlineToolVisibility', label: '行内工具按钮'}),
                    ]),
                }),
            ]),
        );

        const fontResult = buildConfigDiff(
            {interfaceFont: 'inter'},
            {interfaceFont: 'noto-sans-sc'},
        );
        expect(group(fontResult, 'general')?.changes).toContainEqual({
            key: 'interfaceFont',
            label: '界面字体',
            before: 'Inter · 推荐',
            after: 'Noto Sans SC · 中文',
        });

        const paletteResult = buildConfigDiff(
            {interfaceSkin: 'aurora'},
            {interfaceSkin: 'midnight-gold'},
        );
        expect(group(paletteResult, 'general')?.changes).toContainEqual({
            key: 'interfaceSkin',
            label: '界面皮肤',
            before: '极光幻彩',
            after: '黑金典藏',
        });

        expect(configDiffFieldLabel('interfaceSkinMode')).toBe('皮肤切换方式');
        const skinModeResult = buildConfigDiff(
            {interfaceSkinMode: 'fixed'},
            {interfaceSkinMode: 'random-daily'},
        );
        expect(group(skinModeResult, 'general')?.changes).toContainEqual({
            key: 'interfaceSkinMode',
            label: '皮肤切换方式',
            before: '固定皮肤',
            after: '每日随机',
        });
        const skinModeEachResult = buildConfigDiff(
            {interfaceSkinMode: 'random-daily'},
            {interfaceSkinMode: 'random-each'},
        );
        expect(group(skinModeEachResult, 'general')?.changes).toContainEqual({
            key: 'interfaceSkinMode',
            label: '皮肤切换方式',
            before: '每日随机',
            after: '每次随机',
        });

        const malformed = buildConfigDiff(
            {interfaceVisibility: true},
            {interfaceVisibility: false},
        );
        expect(group(malformed, 'general')?.changes[0]).toMatchObject({
            key: 'interfaceVisibility',
            before: '开启',
            after: '关闭',
        });

        const malformedOrder = buildConfigDiff(
            {popupModuleOrder: false},
            {popupModuleOrder: []},
        );
        expect(group(malformedOrder, 'general')?.changes[0]).toMatchObject({
            key: 'popupModuleOrder',
            before: '关闭',
            after: '无',
        });

        const futureOrder = buildConfigDiff(
            {popupModuleOrder: [42, 'futureModule']},
            {popupModuleOrder: ['translation']},
        );
        expect(group(futureOrder, 'general')?.changes[0]).toMatchObject({
            key: 'popupModuleOrder',
            before: '42 → futureModule',
            after: '翻译控制',
        });

        const malformedQuickFeatureVisibility = buildConfigDiff(
            {popupQuickFeatureVisibility: true},
            {popupQuickFeatureVisibility: false},
        );
        expect(group(malformedQuickFeatureVisibility, 'general')?.changes[0]).toMatchObject({
            key: 'popupQuickFeatureVisibility',
            before: '开启',
            after: '关闭',
        });

        const malformedQuickFeatureOrder = buildConfigDiff(
            {popupQuickFeatureOrder: false},
            {popupQuickFeatureOrder: []},
        );
        expect(group(malformedQuickFeatureOrder, 'general')?.changes[0]).toMatchObject({
            key: 'popupQuickFeatureOrder',
            before: '关闭',
            after: '无',
        });

        const futureQuickFeatureOrder = buildConfigDiff(
            {popupQuickFeatureOrder: [42, 'futureFeature']},
            {popupQuickFeatureOrder: ['hover']},
        );
        expect(group(futureQuickFeatureOrder, 'general')?.changes[0]).toMatchObject({
            key: 'popupQuickFeatureOrder',
            before: '42 → futureFeature',
            after: '鼠标悬停翻译',
        });
    });

    it('缓存上限在配置历史中显示中文标签与单位', () => {
        const result = buildConfigDiff(
            {translationCacheMaxBytes: 5242880, translationCacheMaxEntries: 2000},
            {translationCacheMaxBytes: 1048576, translationCacheMaxEntries: 100},
        );
        expect(result.groups).toEqual([{
            id: 'advanced', label: '高级', changes: [
                {key: 'translationCacheMaxBytes', label: '翻译缓存容量上限', before: '5242880 B', after: '1048576 B'},
                {key: 'translationCacheMaxEntries', label: '翻译缓存条数上限', before: '2000 条', after: '100 条'},
            ],
        }]);
    });

    it('按设置页稳定分组并把常用枚举、开关、数组和数字格式化为可读文本', () => {
        const result = buildConfigDiff({
            on: true,
            display: 1,
            service: 'microsoft',
            hotkey: 'Control',
            alwaysTranslateDomains: ['example.com'],
            disableImageTranslator: true,
            videoSubtitleFontSize: 100,
            useCache: true,
            translationCenterServices: ['microsoft'],
            futureSetting: false,
        }, {
            on: false,
            display: 0,
            service: 'openai',
            hotkey: 'Alt',
            alwaysTranslateDomains: ['example.com', 'openai.com'],
            disableImageTranslator: false,
            videoSubtitleFontSize: 140,
            useCache: false,
            translationCenterServices: ['openai', 'deepseek'],
            futureSetting: {mode: 'compact', enabled: true},
        });

        expect(result.groups.map((item) => item.id)).toEqual([
            'general',
            'translation',
            'siteRules',
            'imageTranslation',
            'videoSubtitles',
            'advanced',
            'tools',
            'other',
        ]);
        expect(result.changeCount).toBe(10);
        expect(group(result, 'general')?.changes[0]).toMatchObject({
            key: 'on', label: '插件状态', before: '开启', after: '关闭',
        });
        expect(group(result, 'general')?.changes).toEqual(expect.arrayContaining([expect.objectContaining({
            label: '翻译模式', before: '双语对照模式', after: '仅译文模式',
        })]));
        expect(group(result, 'general')?.changes).toEqual(expect.arrayContaining([expect.objectContaining({
            before: '微软翻译', after: 'OpenAI',
        })]));
        expect(group(result, 'translation')?.changes[0]).toMatchObject({before: 'Ctrl', after: 'Alt'});
        expect(group(result, 'siteRules')?.changes[0]).toMatchObject({
            before: 'example.com', after: 'example.com、openai.com',
        });
        expect(group(result, 'imageTranslation')?.changes[0]).toMatchObject({before: '关闭', after: '开启'});
        expect(group(result, 'videoSubtitles')?.changes[0]).toMatchObject({before: '100%', after: '140%'});
        expect(group(result, 'advanced')?.changes[0]).toMatchObject({before: '开启', after: '关闭'});
        expect(group(result, 'tools')?.changes[0]).toMatchObject({
            before: '微软翻译', after: 'OpenAI、DeepSeek',
        });
        expect(group(result, 'other')?.changes[0]).toMatchObject({
            key: 'futureSetting', label: 'future setting', before: '关闭', after: 'mode：compact；enabled：开启',
        });
    });

    it('把多个快捷翻译方案展示为可辨认的动作、热键和服务摘要', () => {
        const result = buildConfigDiff({quickTranslationProfiles: []}, {
            quickTranslationProfiles: [
                {
                    id: 'hover', enabled: true, action: 'hover', hotkey: 'Ctrl+T',
                    service: 'openai', model: 'gpt-5.6-luna', targetLanguage: 'ja',
                    displayMode: 'bilingual', fullPageMode: 'inherit',
                },
                {
                    id: 'page', enabled: false, action: 'full-page', hotkey: 'Ctrl+Y',
                    service: '', model: '', targetLanguage: '',
                    displayMode: 'translation-only', fullPageMode: 'all',
                },
            ],
        });

        expect(result.changeCount).toBe(1);
        const change = group(result, 'translation')?.changes[0];
        expect(change).toMatchObject({
            key: 'quickTranslationProfiles',
            label: '快捷翻译方案',
            before: '无',
        });
        expect(change?.after).toContain('悬停 Ctrl+T：OpenAI · gpt-5.6-luna，日本語，双语');
        expect(change?.after).toContain('全文 Ctrl+Y（已停用）：默认服务，默认语言，仅译文');
    });

    it('全文方案只改变翻译范围时，diff 仍能直接说明改了什么', () => {
        const profile = {
            id: 'page', enabled: true, action: 'full-page', hotkey: 'Ctrl+Y',
            service: '', model: '', targetLanguage: '', displayMode: 'inherit',
        };
        const result = buildConfigDiff(
            {quickTranslationProfiles: [{...profile, fullPageMode: 'viewport'}]},
            {quickTranslationProfiles: [{...profile, fullPageMode: 'all'}]},
        );
        const change = group(result, 'translation')?.changes[0];

        expect(change?.before).toContain('按阅读进度');
        expect(change?.after).toContain('立即翻译到网页底部');
        expect(change?.before).not.toBe(change?.after);
    });

    it('第 5 至 8 个快捷方案的变化也会出现在历史差异中', () => {
        const profiles = Array.from({length: 8}, (_, index) => ({
            id: `quick-${index + 1}`, enabled: true, action: 'hover',
            hotkey: `Ctrl+${String.fromCharCode(65 + index)}`, service: 'openai',
            model: `model-${index + 1}`, targetLanguage: '', displayMode: 'inherit',
            fullPageMode: 'inherit',
        }));
        const result = buildConfigDiff(
            {quickTranslationProfiles: profiles},
            {quickTranslationProfiles: profiles.map((profile, index) => index === 7
                ? {...profile, model: 'changed-eighth-model'} : profile)},
        );
        const change = group(result, 'translation')?.changes[0];

        expect(change?.before).toContain('model-8');
        expect(change?.after).toContain('changed-eighth-model');
        expect(change?.before).not.toBe(change?.after);
    });

    it('畸形或未完成的快捷方案差异仍可读且不遗漏默认范围', () => {
        const result = buildConfigDiff({quickTranslationProfiles: []}, {
            quickTranslationProfiles: [null, {
                action: 'full-page', hotkey: '', service: '', model: '', targetLanguage: '',
                displayMode: 'inherit', fullPageMode: 'inherit',
            }],
        });
        const after = group(result, 'translation')?.changes[0]?.after || '';

        expect(after).toContain('未设置');
        expect(after).toContain('默认范围');
    });

    it('把任务调度的不限速和退避参数格式化为可读差异', () => {
        const result = buildConfigDiff({
            translationRequestsPerSecond: 0,
            translationRequestsPerMinute: 2,
            translationMaxRetries: 0,
            translationBackoffBaseMs: 1000,
            translationBackoffMaxMs: 30000,
            apiKeyRecoveryMs: 60_000,
        }, {
            translationRequestsPerSecond: 4,
            translationRequestsPerMinute: 0,
            translationMaxRetries: 3,
            translationBackoffBaseMs: 2000,
            translationBackoffMaxMs: 60000,
            apiKeyRecoveryMs: 300_000,
        });

        expect(group(result, 'advanced')?.changes).toEqual(expect.arrayContaining([
            {key: 'translationRequestsPerSecond', label: '每秒最多请求数', before: '不限速', after: '4 次'},
            {key: 'translationRequestsPerMinute', label: '每分钟最多请求数', before: '2 次', after: '不限速'},
            {key: 'translationMaxRetries', label: '失败后最多重试', before: '0 次', after: '3 次'},
            {key: 'translationBackoffBaseMs', label: '退避初始间隔', before: '1000 ms', after: '2000 ms'},
            {key: 'translationBackoffMaxMs', label: '退避最大间隔', before: '30000 ms', after: '60000 ms'},
            {key: 'apiKeyRecoveryMs', label: '失败 Key 冷却时间', before: '1 分钟', after: '5 分钟'},
        ]));

        // 历史配置可能把冷却时间存成字符串；格式化不能把非数值当毫秒换算。
        const legacy = buildConfigDiff(
            {apiKeyRecoveryMs: '60000' as unknown as number},
            {apiKeyRecoveryMs: '300000' as unknown as number},
        );
        expect(group(legacy, 'advanced')?.changes).toEqual(expect.arrayContaining([
            {key: 'apiKeyRecoveryMs', label: '失败 Key 冷却时间', before: '60000', after: '300000'},
        ]));
    });

    it('展开服务对象映射，只报告真正变化的服务项且忽略对象键顺序', () => {
        const unchanged = buildConfigDiff(
            {model: {openai: 'gpt-5', deepseek: 'deepseek-chat'}},
            {model: {deepseek: 'deepseek-chat', openai: 'gpt-5'}},
        );
        expect(unchanged).toEqual({changeCount: 0, groups: []});

        const changed = buildConfigDiff({
            model: {openai: 'gpt-4.1', deepseek: 'deepseek-chat'},
            requireApiKey: {openai: true},
        }, {
            model: {openai: 'gpt-5', deepseek: 'deepseek-chat'},
            requireApiKey: {openai: false},
        });
        expect(changed.changeCount).toBe(2);
        expect(group(changed, 'translationServices')?.changes).toEqual([
            {key: 'model.openai', label: 'OpenAI模型', before: 'gpt-4.1', after: 'gpt-5'},
            {key: 'requireApiKey.openai', label: 'OpenAI API Key 校验', before: '开启', after: '关闭'},
        ]);

        expect(buildConfigDiff({model: 'legacy'}, {model: {openai: 'gpt-5'}}).changeCount).toBe(1);
        expect(buildConfigDiff({model: {openai: 'gpt-5'}}, {model: 'legacy'}).changeCount).toBe(1);
    });

    it('把无碰撞 API Key 校验键显示为可读的服务和模型标签', () => {
        const key = createApiKeyRequirementKey('custom:1', 'vendor:model/latest');
        const result = buildConfigDiff(
            {requireApiKey: {[key]: true}},
            {requireApiKey: {[key]: false}},
        );

        expect(group(result, 'translationServices')?.changes[0]).toEqual({
            key: `requireApiKey.${key}`,
            label: '自定义服务 1 · vendor:model/latest API Key 校验',
            before: '开启',
            after: '关闭',
        });
        expect(group(result, 'translationServices')?.changes[0]?.label).not.toContain('v2:[');

        const defaultModelKey = createApiKeyRequirementKey('openai', '');
        const defaultModelResult = buildConfigDiff(
            {requireApiKey: {[defaultModelKey]: true}},
            {requireApiKey: {[defaultModelKey]: false}},
        );
        expect(group(defaultModelResult, 'translationServices')?.changes[0]?.label)
            .toBe('OpenAI · 默认模型 API Key 校验');
    });

    it('逐服务显示已保存自定义模型列表，而不是暴露原始对象', () => {
        const result = buildConfigDiff(
            {customModels: {grok: ['private-a']}},
            {customModels: {grok: ['private-a', 'private-b']}},
        );

        expect(group(result, 'translationServices')?.changes[0]).toEqual({
            key: 'customModels.grok',
            label: 'Grok (X.AI)自定义模型列表',
            before: 'private-a',
            after: 'private-a、private-b',
        });
    });

    it('按服务显示模型 Thinking 变化并保留具体模型', () => {
        const result = buildConfigDiff(
            {modelThinking: {openai: {'gpt-5.6-luna': false}}},
            {modelThinking: {openai: {'gpt-5.6-luna': true}}},
        );

        expect(group(result, 'translationServices')?.changes[0]).toEqual({
            key: 'modelThinking.openai',
            label: 'OpenAI模型 Thinking',
            before: 'gpt-5.6-luna：关闭',
            after: 'gpt-5.6-luna：开启',
        });
    });

    it('让自定义服务端点和模型变化在导入预览中可辨认且不泄露地址凭据', () => {
        const result = buildConfigDiff({
            service: 'custom:team',
            customOpenAIProviders: [{
                id: 'custom:team',
                name: '团队网关',
                endpoint: 'https://old.example/v1',
                models: ['model-a'],
            }],
        }, {
            service: 'custom:next',
            customOpenAIProviders: [
                {
                    id: 'custom:team',
                    name: '团队网关',
                    endpoint: 'https://user:password@new.example/v1?token=secret',
                    models: ['model-b', 'model-c'],
                },
                'legacy-invalid-item',
            ],
        });

        expect(group(result, 'general')?.changes[0]).toMatchObject({
            before: '自定义服务 team',
            after: '自定义服务 next',
        });
        const profiles = group(result, 'translationServices')?.changes[0];
        expect(profiles?.before).toContain('https://old.example/v1');
        expect(profiles?.before).toContain('model-a');
        expect(profiles?.after).toContain('敏感内容已隐藏');
        expect(profiles?.after).toContain('model-b、model-c');
        expect(profiles?.after).toContain('legacy-invalid-item');
        expect(JSON.stringify(result)).not.toContain('password@new.example');
        expect(JSON.stringify(result)).not.toContain('token=secret');
    });

    it('兼容 legacy、空列表和畸形自定义 profile 的可读预览', () => {
        const result = buildConfigDiff({
            service: 'custom',
            customOpenAIProviders: [],
        }, {
            service: 42,
            customOpenAIProviders: [{
                id: 'custom:unnamed',
                name: '',
                endpoint: '',
                models: 'legacy-model-shape',
            }],
        });

        expect(group(result, 'general')?.changes[0]).toMatchObject({
            before: '自定义接口',
            after: '42',
        });
        expect(group(result, 'translationServices')?.changes[0]).toMatchObject({
            before: '无',
            after: '未命名服务（接口：未设置；模型：无）',
        });

        const omitSystemDiff = buildConfigDiff({
            customOpenAIProviders: [{
                id: 'custom:plamo',
                name: 'PLaMo',
                endpoint: 'https://plamo.example/v1/chat/completions',
                models: ['plamo-3.0-translate-trial'],
            }],
        }, {
            customOpenAIProviders: [{
                id: 'custom:plamo',
                name: 'PLaMo',
                endpoint: 'https://plamo.example/v1/chat/completions',
                models: ['plamo-3.0-translate-trial'],
                omitSystemRole: true,
            }],
        });
        expect(group(omitSystemDiff, 'translationServices')?.changes[0]).toMatchObject({
            before: 'PLaMo（接口：https://plamo.example/v1/chat/completions；模型：plamo-3.0-translate-trial）',
            after: 'PLaMo（接口：https://plamo.example/v1/chat/completions；模型：plamo-3.0-translate-trial；省略 system 角色）',
        });
    });

    it('完全剔除凭据字段、疑似凭据字段和非用户配置元数据', () => {
        const result = buildConfigDiff({
            token: {openai: 'old-token'},
            ak: 'old-ak',
            sk: 'old-sk',
            appid: 'old-app',
            key: 'old-key',
            youdaoAppKey: 'old-youdao-key',
            youdaoAppSecret: 'old-youdao-secret',
            tencentSecretId: 'old-id',
            tencentSecretKey: 'old-secret',
            extra: {authorization: 'Bearer old'},
            apiToken: 'old-api-token',
            accountPassword: 'old-password',
            authorization: 'Bearer old',
            authorizationHeader: 'Bearer old-header',
            customBody: {openai: '{"Authorization":"Bearer old-body-token"}'},
            count: 1,
            persistCredentials: false,
            videoServiceDefaultMigrated: false,
            selectionTranslatorMultiClickDefaultMigrated: false,
            __fluentConfigRevision: 2,
        }, {
            token: {openai: 'new-token'},
            ak: 'new-ak',
            sk: 'new-sk',
            appid: 'new-app',
            key: 'new-key',
            youdaoAppKey: 'new-youdao-key',
            youdaoAppSecret: 'new-youdao-secret',
            tencentSecretId: 'new-id',
            tencentSecretKey: 'new-secret',
            extra: {authorization: 'Bearer new'},
            apiToken: 'new-api-token',
            accountPassword: 'new-password',
            authorization: 'Bearer new',
            authorizationHeader: 'Bearer new-header',
            customBody: {openai: '{"Authorization":"Bearer new-body-token"}'},
            count: 2,
            persistCredentials: true,
            videoServiceDefaultMigrated: true,
            selectionTranslatorMultiClickDefaultMigrated: true,
            __fluentConfigRevision: 3,
        });
        expect(result.changeCount).toBe(1);
        expect(JSON.stringify(result)).not.toContain('old-body-token');
        expect(JSON.stringify(result)).not.toContain('new-body-token');
        expect(group(result, 'translationServices')?.changes[0]).toMatchObject({
            key: 'customBody.openai',
            before: '0 个公开字段（内容已摘要）',
            after: '0 个公开字段（内容已摘要）',
        });
    });

    it('摘要长提示词和自定义请求体，并遮罩嵌套认证内容及地址凭据', () => {
        const longPrompt = '请保持术语一致。'.repeat(30);
        const result = buildConfigDiff({
            system_role: {openai: ''},
            customBody: {openai: '{"temperature":0.2,"Authorization":"Bearer old-secret"}'},
            proxy: {openai: ''},
            notes: '',
        }, {
            system_role: {openai: longPrompt},
            customBody: {openai: '{"temperature":0.8,"Authorization":"Bearer new-secret","password":"hidden"}'},
            proxy: {openai: 'https://user:password@example.com?token=secret'},
            notes: '普通说明。'.repeat(40),
        });
        const serialized = JSON.stringify(result);

        expect(serialized).not.toContain(longPrompt);
        expect(serialized).not.toContain('old-secret');
        expect(serialized).not.toContain('new-secret');
        expect(serialized).not.toContain('password@example.com');
        expect(group(result, 'translationServices')?.changes).toEqual([
            {
                key: 'customBody.openai',
                label: 'OpenAI自定义请求体',
                before: '1 个公开字段（内容已摘要）',
                after: '1 个公开字段（内容已摘要）',
            },
            {
                key: 'proxy.openai',
                label: 'OpenAI代理地址',
                before: '未设置',
                after: expect.stringContaining('敏感内容已隐藏'),
            },
            {
                key: 'system_role.openai',
                label: 'OpenAI System 提示词',
                before: '未设置',
                after: `已配置（${longPrompt.length} 字符）`,
            },
        ]);
        expect(group(result, 'other')?.changes[0]).toMatchObject({
            key: 'notes',
            before: '未设置',
            after: expect.stringMatching(/^长文本（\d+ 字符）$/u),
        });
    });

    it('脱敏后的显示摘要相同，也不会吞掉真实配置变化', () => {
        const result = buildConfigDiff(
            {customBody: {openai: '{"Authorization":"Bearer secret-a"}'}},
            {customBody: {openai: '{"Authorization":"Bearer secret-b"}'}},
        );

        expect(result.changeCount).toBe(1);
        expect(group(result, 'translationServices')?.changes[0]).toMatchObject({
            key: 'customBody.openai',
            before: '0 个公开字段（内容已摘要）',
            after: '0 个公开字段（内容已摘要）',
        });
        expect(JSON.stringify(result)).not.toContain('secret-a');
        expect(JSON.stringify(result)).not.toContain('secret-b');
    });

    it('把无效输入视为空配置，并安全处理新增、删除、空数组和循环引用', () => {
        const cyclic: Record<string, unknown> = {enabled: true};
        cyclic.self = cyclic;
        const result = buildConfigDiff(null, {
            alwaysTranslateDomains: [],
            removedLater: cyclic,
        });

        expect(result.changeCount).toBe(2);
        expect(group(result, 'siteRules')?.changes[0]).toEqual({
            key: 'alwaysTranslateDomains',
            label: '始终翻译网站',
            before: '未设置',
            after: '无',
        });
        expect(group(result, 'other')?.changes[0]?.after).toContain('循环引用');

        const removed = buildConfigDiff({theme: 'dark'}, undefined);
        expect(group(removed, 'general')?.changes[0]).toMatchObject({before: '暗色主题', after: '未设置'});
    });

    it('覆盖所有已知页面字段，并对异常旧值保持可预览而不泄露内容', () => {
        const cyclicArray: unknown[] = [];
        cyclicArray.push(cyclicArray);
        const result = buildConfigDiff({
            on: undefined,
            from: 'auto',
            to: 'zh-Hans',
            theme: 'auto',
            display: 1,
            style: 1,
            contextMenuEnabled: true,
            fullPageTranslationMode: 'viewport',
            disableFloatingBall: true,
            floatingBallPosition: 'right',
            floatingBallHotkey: 'Alt+T',
            customFloatingBallHotkey: '',
            translationProgressPanelEnabled: false,
            service: 'microsoft',
            model: 'legacy-invalid-model-map',
            customModel: {},
            requireApiKey: {},
            minimaxBillingPlan: 'payg',
            minimaxRegion: 'cn',
            mimoBillingPlan: 'payg',
            mimoRegion: 'cn',
            customBody: {},
            proxy: {},
            custom: '',
            deeplx: '',
            newApiUrl: '',
            azureOpenaiEndpoint: '',
            system_role: {},
            user_role: {},
            deepseekApiType: 'auto',
            deepseekThinkingMode: 'disabled',
            hotkey: 'Control',
            customHotkey: '',
            mouseHoverTranslationDelay: undefined,
            disableSelectionTranslator: true,
            selectionTranslatorMode: 'disabled',
            selectionTranslatorTrigger: 'icon',
            selectionTranslatorHotkey: 'Control',
            customSelectionTranslatorHotkey: '',
            selectionTranslatorDelay: 300,
            selectionTtsVoices: [],
            inputBoxTranslationTrigger: 'disabled',
            inputBoxTranslationTarget: 'en',
            autoTranslate: false,
            alwaysTranslateDomains: [],
            disabledExtensionDomains: [],
            disableImageTranslator: true,
            selectionAreaEnabled: false,
            videoTranslationEnabled: false,
            videoService: 'microsoft',
            videoSubtitleVisible: true,
            videoSubtitleDisplayMode: 'bilingual',
            videoSubtitleFontSize: 100,
            useCache: true,
            enableAIContext: false,
            maxConcurrentTranslations: 6,
            animations: true,
            documentService: 'microsoft',
            documentModel: {},
            documentCustomModel: {},
            translationCenterServices: 'microsoft',
            translationCenterSourceLanguage: '',
            translationCenterTargetLanguage: '',
            vocabularyBookEnabled: false,
            oddValue: false,
            blankValue: 'visible',
        }, {
            on: 'legacy-enabled',
            from: 'en',
            to: 'ja',
            theme: 'sepia',
            display: 0,
            style: 23,
            contextMenuEnabled: false,
            fullPageTranslationMode: 'all',
            disableFloatingBall: false,
            floatingBallPosition: 'left',
            floatingBallHotkey: 'F9',
            customFloatingBallHotkey: 'Meta+T',
            translationProgressPanelEnabled: true,
            service: 'openai',
            model: 'another-invalid-model-map',
            customModel: {openai: 'my-model', unlistedProvider: 'future-model'},
            requireApiKey: {openai: false},
            minimaxBillingPlan: 'token-plan',
            minimaxRegion: 'global',
            mimoBillingPlan: 'token-plan',
            mimoRegion: 'sgp',
            customBody: {
                openai: '[1,2,3]',
                deepseek: '{not-json',
                custom: 42,
                grok: 'token=hidden',
            },
            proxy: {openai: 'https://proxy.example.com'},
            custom: 'https://custom.example.com',
            deeplx: 'https://deeplx.example.com',
            newApiUrl: 'https://new-api.example.com',
            azureOpenaiEndpoint: 'https://example.openai.azure.com/chat/completions',
            system_role: {openai: 42, deepseek: 'short prompt'},
            user_role: {openai: 'authorization: Bearer hidden'},
            deepseekApiType: 'responses',
            deepseekThinkingMode: 'enabled',
            hotkey: 'Alt',
            customHotkey: 'Meta+H',
            mouseHoverTranslationDelay: 'fast',
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'translation-only',
            selectionTranslatorTrigger: 'dot',
            selectionTranslatorHotkey: 'Shift',
            customSelectionTranslatorHotkey: 'Meta+S',
            selectionTranslatorDelay: 450,
            selectionTtsVoices: ['a', 'b', 'c', 'd', 'e'],
            selectionTtsMode: 'local-first',
            inputBoxTranslationTrigger: 'triple_space',
            inputBoxTranslationTarget: 'de',
            autoTranslate: true,
            alwaysTranslateDomains: ['a.example'],
            disabledExtensionDomains: ['b.example'],
            disableImageTranslator: false,
            selectionAreaEnabled: true,
            videoTranslationEnabled: true,
            videoService: 'deepseek',
            videoSubtitleVisible: false,
            videoSubtitleDisplayMode: 'original-only',
            videoSubtitleFontSize: 'large',
            useCache: false,
            enableAIContext: true,
            maxConcurrentTranslations: 8,
            animations: false,
            documentService: 'openai',
            documentModel: {openai: 'gpt-5'},
            documentCustomModel: {openai: 'document-model'},
            translationCenterServices: ['openai'],
            translationCenterSourceLanguage: 'en',
            translationCenterTargetLanguage: 'ja',
            vocabularyBookEnabled: true,
            manyItems: ['a', 'b', 'c', 'd', 'e'],
            manyValues: {openai: 'model', one: 1, two: 2, three: 3, four: 4},
            emptyPublicMap: {password: 'hidden'},
            invalidNumber: Number.NaN,
            oddValue: () => 'legacy',
            blankValue: '   ',
            '---': cyclicArray,
        });

        expect(result.changeCount).toBeGreaterThan(60);
        expect(JSON.stringify(result)).not.toContain('Bearer hidden');
        expect(group(result, 'translationServices')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'model', before: 'legacy-invalid-model-map', after: 'another-invalid-model-map'}),
            expect.objectContaining({key: 'customBody.openai', after: '3 项 JSON（内容已摘要）'}),
            expect.objectContaining({key: 'customBody.deepseek', after: '文本请求体（9 字符，内容已摘要）'}),
            expect.objectContaining({key: 'customBody.custom', after: '已配置（内容已摘要）'}),
            expect.objectContaining({key: 'system_role.openai', after: '42'}),
        ]));
        expect(group(result, 'translation')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'mouseHoverTranslationDelay', after: 'fast'}),
            expect.objectContaining({key: 'selectionTtsVoices', after: '5 项：a、b、c、d 等'}),
            expect.objectContaining({key: 'selectionTtsMode', after: '本地优先'}),
        ]));
        expect(group(result, 'other')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'manyValues', after: expect.stringContaining('5 项：')}),
            expect.objectContaining({key: 'emptyPublicMap', after: '无'}),
            expect.objectContaining({key: 'invalidNumber', after: '未设置'}),
            expect.objectContaining({key: '---', label: '---', after: expect.stringContaining('循环引用')}),
        ]));
    });

    it('双语输出顺序在配置历史中显示用户可读名称', () => {
        expect(group(buildConfigDiff({inputBoxTranslationOutputMode: 'append'}, {inputBoxTranslationOutputMode: 'prepend'}), 'translation')?.changes).toEqual([
            {key: 'inputBoxTranslationOutputMode', label: '输入框翻译输出方式', before: '原文在前，译文在后', after: '译文在前，原文在后'},
        ]);
        expect(group(buildConfigDiff({inputBoxTranslationOutputMode: 'replace'}, {inputBoxTranslationOutputMode: 'append'}), 'translation')?.changes[0].before).toBe('替换原文');
    });

    it('输入框翻译独立配置在历史差异中显示间隔、服务、模型和提示词摘要', () => {
        const result = buildConfigDiff({
            inputBoxTranslationInterval: 1000,
            inputBoxTranslationService: 'microsoft',
            inputBoxTranslationModel: '',
            inputBoxTranslationPrompt: '',
            inputBoxTranslationSystemPrompt: '',
        }, {
            inputBoxTranslationInterval: 1500,
            inputBoxTranslationService: 'deepseek',
            inputBoxTranslationModel: 'deepseek-chat',
            inputBoxTranslationPrompt: 'Translate {{origin}} into {{to}}.',
            inputBoxTranslationSystemPrompt: 'Return only the translation.',
        });

        expect(group(result, 'translation')?.changes).toEqual([
            {key: 'inputBoxTranslationInterval', label: '输入框翻译触发间隔', before: '1000 ms', after: '1500 ms'},
            {key: 'inputBoxTranslationService', label: '输入框翻译服务', before: '微软翻译', after: 'DeepSeek'},
            {key: 'inputBoxTranslationModel', label: '输入框翻译模型', before: '未设置', after: 'deepseek-chat'},
            {key: 'inputBoxTranslationPrompt', label: '输入框翻译提示词', before: '未设置', after: '已配置（33 字符）'},
            {key: 'inputBoxTranslationSystemPrompt', label: '输入框翻译系统提示词', before: '未设置', after: '已配置（28 字符）'},
        ]);
        // 旧版历史记录没有专用模型字段，升级后的第一次编辑也必须可预览。
        expect(group(buildConfigDiff({}, {inputBoxTranslationModel: 'input-model'}), 'translation')?.changes).toEqual([
            {key: 'inputBoxTranslationModel', label: '输入框翻译模型', before: '未设置', after: 'input-model'},
        ]);
    });
});


it('previews area recognition choices, user prompt edits, and per-model capability overrides', () => {
    const result = buildConfigDiff(
        {areaRecognitionMode:'ocr',areaVisionPrompt:'original',modelVision:{}},
        {areaRecognitionMode:'prefer-vision',areaVisionPrompt:'keep line breaks',modelVision:{openai:{'private-model':true}}},
    );
    expect(group(result,'areaTranslation')?.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({key:'areaRecognitionMode',before:'本地 OCR',after:'优先模型识图'}),
        expect.objectContaining({key:'areaVisionPrompt',before:'已配置（8 字符）',after:'已配置（16 字符）'}),
    ]));
    expect(group(result,'translationServices')?.changes[0]).toMatchObject({key:'modelVision',after:expect.stringContaining('private-model')});
    expect(group(buildConfigDiff({areaRecognitionMode:'prefer-vision'}, {areaRecognitionMode:'ocr'}),'areaTranslation')?.changes[0].after).toBe('本地 OCR');
});

it('previews per-service API key rotation switches', () => {
    expect(group(buildConfigDiff({apiKeyRotationEnabled: {}}, {apiKeyRotationEnabled: {openai: true}}), 'translationServices')?.changes)
        .toEqual([{key: 'apiKeyRotationEnabled', label: '自动轮换', before: '无', after: 'OpenAI：开启'}]);
});


describe('逐句高亮自定义外观差异', () => {
    it('按字段展示颜色、透明度、线型与粗细，并识别回到预设', () => {
        const before = {bilingualSentenceHighlightAppearance: {backgroundColor: '', backgroundOpacity: null, lineStyle: 'default', lineThickness: null}};
        const after = {bilingualSentenceHighlightAppearance: {backgroundColor: '#123456', backgroundOpacity: 34, lineStyle: 'dashed', lineThickness: 3}};
        expect(group(buildConfigDiff(before, after), 'translation')?.changes).toEqual([
            {key: 'bilingualSentenceHighlightAppearance.backgroundColor', label: '高亮底色', before: '跟随预设', after: '#123456'},
            {key: 'bilingualSentenceHighlightAppearance.backgroundOpacity', label: '底色不透明度', before: '跟随预设', after: '34%'},
            {key: 'bilingualSentenceHighlightAppearance.lineStyle', label: '下划线形态', before: '跟随预设', after: '虚线'},
            {key: 'bilingualSentenceHighlightAppearance.lineThickness', label: '线条粗细', before: '跟随预设', after: '3px'},
        ]);
        expect(group(buildConfigDiff(after, before), 'translation')?.changes.every(item => item.after === '跟随预设')).toBe(true);
        expect(group(buildConfigDiff({}, {bilingualSentenceHighlightAppearance: {lineColor: '#abcdef', lineOpacity: 0, unknown: true}}), 'translation')?.changes).toEqual([
            {key: 'bilingualSentenceHighlightAppearance.lineColor', label: '下划线颜色', before: '跟随预设', after: '#abcdef'},
            {key: 'bilingualSentenceHighlightAppearance.lineOpacity', label: '下划线不透明度', before: '跟随预设', after: '0%'},
            {key: 'bilingualSentenceHighlightAppearance.unknown', label: 'unknown', before: '跟随预设', after: '开启'},
        ]);
    });
});

describe('native video ASR private diff rendering', () => {
    it('names provider choices and hides every configured endpoint', () => {
        const change = group(buildConfigDiff({videoTranscriptionProvider: 'browser'}, {videoTranscriptionProvider: 'native-qwen'}), 'videoSubtitles')!;
        expect(change.changes[0]).toMatchObject({before: '浏览器内 Whisper', after: '本机 Qwen3 ASR'});
        for (const value of [undefined, 'invalid']) {
            expect(group(buildConfigDiff({videoTranscriptionProvider: value}, {videoTranscriptionProvider: 'native-qwen'}), 'videoSubtitles')!.changes[0].before).toBe('未设置');
        }
        for (const value of [undefined, null, '']) {
            const result = buildConfigDiff({videoNativeAsrBaseUrl: value}, {videoNativeAsrBaseUrl: 'http://127.0.0.1:8000'});
            expect(group(result, 'videoSubtitles')!.changes[0]).toMatchObject({before: '未设置', after: '已设置（内容隐藏）'});
            expect(JSON.stringify(result)).not.toContain('127.0.0.1');
        }
        const changed = buildConfigDiff({videoNativeAsrBaseUrl: 'http://127.0.0.1:8000'}, {videoNativeAsrBaseUrl: 'http://127.0.0.1:9000'});
        expect(JSON.stringify(changed)).not.toContain('127.0.0.1');
    });
});

describe('配置差异与等值比较边界覆盖', () => {
    it('覆盖共享嵌套引用、忽略未定义右值、深层摘要、脱敏记录与剩余字段格式化', () => {
        const sharedNested = {nested: {flag: true}, ignored: undefined};
        const deepNode: Record<string, unknown> = {};
        let cursor = deepNode;
        for (let i = 0; i < 40; i += 1) {
            const next: Record<string, unknown> = {};
            cursor.child = next;
            cursor = next;
        }

        expect(buildConfigDiff(
            {futureA: {first: sharedNested, second: sharedNested}},
            {futureA: {first: {nested: {flag: true}, extraUndefined: undefined}, second: {nested: {flag: true}}}},
        ).changeCount).toBe(0);

        const deepDiff = buildConfigDiff(
            {futureDeep: {plain: 1}, futureRec: {openai: 'ok', apiKey: 'secret-val'}},
            {futureDeep: deepNode, futureRec: {openai: 'next', apiKey: 'secret-val-2'}},
        );
        expect(group(deepDiff, 'other')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'futureDeep', after: '已配置（内容已摘要）'}),
            expect.objectContaining({key: 'futureRec', before: 'OpenAI：ok', after: 'OpenAI：next'}),
        ]));
        expect(group(buildConfigDiff({futureDeep: deepNode}, {futureDeep: {plain: 1}}), 'other')?.changes)
            .toEqual([expect.objectContaining({key: 'futureDeep', before: '已配置（内容已摘要）'})]);
        expect(group(buildConfigDiff({customBody: {}}, {customBody: {openai: deepNode, ignored: undefined}}), 'translationServices')?.changes)
            .toEqual([expect.objectContaining({key: 'customBody.openai', after: '已配置（内容已摘要）'})]);
        expect(buildConfigDiff({}, {theme: undefined}).changeCount).toBe(0);
        expect(formatRecord({openai: 'ok', apiKey: 'secret'})).toBe('OpenAI：ok');

        // 映射字段在仅敏感子键变化或旧值非对象时保持安全输出
        expect(buildConfigDiff(
            {model: {apiKey: 'old-secret'}},
            {model: {apiKey: 'new-secret'}},
        ).changeCount).toBe(0);
        const dictDiff = buildConfigDiff(
            {model: 'legacy-scalar', disabledTranslationServices: ['google'], selectionDictionaryWorkspace: {a: 1}, selectionTtsMode: 'online'},
            {model: {openai: 'gpt-4.1', apiKey: 'hidden'}, disabledTranslationServices: 'legacy', selectionDictionaryWorkspace: {a: 2}, selectionTtsMode: 'local'},
        );
        expect(group(dictDiff, 'translationServices')?.changes).toEqual(expect.arrayContaining([
            {key: 'disabledTranslationServices', label: '已关闭翻译服务', before: '谷歌翻译', after: 'legacy'},
            {key: 'model.openai', label: 'OpenAI模型', before: '未设置', after: 'gpt-4.1'},
        ]));
        expect(group(dictDiff, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'selectionDictionaryWorkspace', label: '词典与学习卡', before: '已更新', after: '已更新（内容已更新）'},
        ]));

        // 目标对象独有的排除/凭据/敏感字段不会进入差异
        expect(buildConfigDiff(
            {},
            {count: 5, token: {openai: 'sk-x'}, customSecretField: 'hidden'},
        ).changeCount).toBe(0);

        // 覆盖 smartRouting、视频快捷键与个人校订字段格式化
        const extended = buildConfigDiff(
            {
                smartRouting: {
                    enabled: false,
                    mode: 'thinking-only',
                    fastService: '',
                    deepService: 'openai',
                    simpleMaxChars: 80,
                    customFlag: 'a',
                },
                videoSubtitleModeHotkey: 'Alt+S',
                customVideoSubtitleModeHotkey: 'Alt+A',
                videoSubtitleModeHotkeyAction: 'bilingual-original',
                selectionTtsRate: 1,
                commandPaletteHotkey: 'Alt+K',
                personalCorrectionsEnabled: false,
            },
            {
                smartRouting: {
                    enabled: true,
                    mode: 'hybrid',
                    fastService: 'deepseek',
                    deepService: '',
                    simpleMaxChars: 120,
                    customFlag: 'b',
                },
                videoSubtitleModeHotkey: 'custom',
                customVideoSubtitleModeHotkey: 'Alt+B',
                videoSubtitleModeHotkeyAction: 'cycle-all',
                selectionTtsRate: 1.5,
                commandPaletteHotkey: 'custom',
                personalCorrectionsEnabled: true,
            },
        );
        expect(group(extended, 'general')?.changes).toEqual(expect.arrayContaining([
            {key: 'commandPaletteHotkey', label: '全局命令面板快捷键', before: 'Alt+K', after: '自定义快捷键'},
        ]));
        expect(group(extended, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'selectionTtsRate', label: '朗读语速', before: '1x', after: '1.5x'},
        ]));
        expect(group(extended, 'translationServices')?.changes).toEqual(expect.arrayContaining([
            {key: 'smartRouting.enabled', label: '智能分级路由开关', before: '关闭', after: '开启'},
            {key: 'smartRouting.mode', label: '智能路由模式', before: '仅自动调节思考档位', after: '混合（分级服务 + 思考档位）'},
            {key: 'smartRouting.fastService', label: '快速档服务', before: '跟随当前服务', after: 'DeepSeek'},
            {key: 'smartRouting.deepService', label: '深度档服务', before: 'OpenAI', after: '跟随当前服务'},
            {key: 'smartRouting.simpleMaxChars', label: '简单文本字符上限', before: '80 字符', after: '120 字符'},
            {key: 'smartRouting.customFlag', label: 'customFlag', before: 'a', after: 'b'},
        ]));
        expect(group(extended, 'videoSubtitles')?.changes).toEqual(expect.arrayContaining([
            {key: 'videoSubtitleModeHotkey', label: '视频字幕模式切换组合键', before: 'Alt+S', after: '自定义快捷键'},
            {key: 'customVideoSubtitleModeHotkey', label: '自定义视频字幕模式快捷键', before: 'Alt+A', after: 'Alt+B'},
            {key: 'videoSubtitleModeHotkeyAction', label: '视频字幕快捷键切换方式', before: '双语 ↔ 原文', after: '双语 → 译文 → 原文 → 关闭'},
        ]));
        expect(group(extended, 'tools')?.changes).toEqual(expect.arrayContaining([
            {key: 'personalCorrectionsEnabled', label: '个人校订', before: '关闭', after: '开启'},
        ]));
        const multiClickDisableDiff = buildConfigDiff(
            {selectionTranslatorMultiClick: true},
            {selectionTranslatorMultiClick: false},
        );
        expect(group(multiClickDisableDiff, 'translation')?.changes).toEqual([
            {key: 'selectionTranslatorMultiClick', label: '双击/三击选词触发', before: '开启', after: '关闭'},
        ]);
        const multiClickEnableDiff = buildConfigDiff(
            {selectionTranslatorMultiClick: false},
            {selectionTranslatorMultiClick: true},
        );
        expect(group(multiClickEnableDiff, 'translation')?.changes).toEqual([
            {key: 'selectionTranslatorMultiClick', label: '双击/三击选词触发', before: '关闭', after: '开启'},
        ]);
        expect(buildConfigDiff(new Config(), new Config())).toEqual({changeCount: 0, groups: []});
    });

    it('Config 全部公开字段均注册中文标签，不回退到原始英文键名', () => {
        const excluded = new Set<string>([...EXCLUDED_DIFF_FIELDS, ...CONFIG_CREDENTIAL_FIELDS]);
        const missing = Object.keys(new Config())
            .filter(field => !excluded.has(field) && !configDiffFieldLabel(field));
        expect(missing).toEqual([]);
    });

    it('网站正文适配与视频本地识别模型以简洁中文摘要呈现，不泄露内部规则对象或 CSS 选择器', () => {
        const denseRule = {
            id: 'x-com',
            name: 'X',
            match: {hosts: ['x.com']},
            mode: 'augment',
            protect: ['time', '[role="progressbar"]', '[data-testid="app-bar-back"]', '.x'.repeat(120)],
            exclude: ['[data-testid="tweetTextarea_0"]', '.ad-slot'],
        };
        const nineRules = Array.from({length: 9}, (_, i) => ({...denseRule, id: `rule-${i}`}));
        const siteDiff = buildConfigDiff(
            {siteAdaptation: {enabled: true, disabledRuleIds: [], custom: {version: 1, rules: []}}},
            {siteAdaptation: {enabled: true, disabledRuleIds: [], custom: {version: 1, rules: nineRules}}},
        );
        expect(group(siteDiff, 'siteRules')?.changes).toEqual([{
            key: 'siteAdaptation',
            label: '网站适配',
            before: '开启 · 默认规则',
            after: '开启 · 9 条自定义规则',
        }]);
        const serialized = JSON.stringify(siteDiff);
        expect(serialized).not.toContain('tweetTextarea_0');
        expect(serialized).not.toContain('disabledRuleIds');
        expect(serialized).not.toContain('version');
        expect(serialized).not.toContain('长文本');

        const disabledAndCustom = buildConfigDiff(
            {siteAdaptation: {enabled: false, disabledRuleIds: [], custom: {version: 1, rules: []}}},
            {siteAdaptation: {enabled: true, disabledRuleIds: ['builtin-a', 'builtin-b'], custom: {version: 1, rules: nineRules.slice(0, 3)}}},
        );
        expect(group(disabledAndCustom, 'siteRules')?.changes).toEqual([{
            key: 'siteAdaptation',
            label: '网站适配',
            before: '关闭',
            after: '开启 · 已停用 2 条内置规则 · 3 条自定义规则',
        }]);

        const contentEdited = buildConfigDiff(
            {siteAdaptation: {enabled: true, disabledRuleIds: [], custom: {version: 1, rules: [denseRule]}}},
            {siteAdaptation: {enabled: true, disabledRuleIds: [], custom: {version: 1, rules: [{...denseRule, name: 'X Updated'}]}}},
        );
        expect(group(contentEdited, 'siteRules')?.changes).toEqual([{
            key: 'siteAdaptation',
            label: '网站适配',
            before: '开启 · 1 条自定义规则',
            after: '开启 · 1 条自定义规则（内容已更新）',
        }]);

        const malformedSite = buildConfigDiff(
            {siteAdaptation: null},
            {siteAdaptation: {enabled: false, disabledRuleIds: 'bad', custom: null}},
        );
        expect(group(malformedSite, 'siteRules')?.changes).toEqual([{
            key: 'siteAdaptation',
            label: '网站适配',
            before: '未设置',
            after: '关闭',
        }]);

        const modelDiff = buildConfigDiff({videoLocalModel: 'base'}, {videoLocalModel: 'small'});
        expect(group(modelDiff, 'videoSubtitles')?.changes).toEqual([{
            key: 'videoLocalModel',
            label: '本地语音识别模型',
            before: 'Whisper Base（标准模型）',
            after: 'Whisper Small（质量模型）',
        }]);
        const tinyDiff = buildConfigDiff({videoLocalModel: 'tiny'}, {videoLocalModel: 'future-whisper'});
        expect(group(tinyDiff, 'videoSubtitles')?.changes).toEqual([{
            key: 'videoLocalModel',
            label: '本地语音识别模型',
            before: 'Whisper Tiny（轻量模型）',
            after: 'future-whisper',
        }]);
    });

    it('复杂嵌套对象与新增公开字段均输出可读中文摘要且无原始英文属性名', () => {
        const result = buildConfigDiff({
            translationStyleProfiles: [],
            activeTranslationStyleProfileId: '',
            serviceRegion: {openai: 'us-east'},
            privacyProtection: {enabled: false, mode: 'mask', categories: ['email', 'secret']},
            requestHeaderRules: [],
            serviceRequestLimits: {},
            modelRequestLimits: {},
            featureModels: {},
            discoveredModels: {},
            smartRouting: {thinkingByTier: {simple: 'off', standard: 'low', complex: 'high'}},
            videoBilibiliEnabled: false,
            videoCourseAutoStart: {bilibili: false, udemy: true, edx: false},
            videoSourceLanguage: 'auto',
            videoSubtitleAppearance: {skin: 'classic', position: 'bottom', fontScale: 100, backgroundVisible: true, backgroundOpacity: 56, bilingualOrder: 'original-first', outlineStyle: 'skin', karaoke: false, readingAnnotation: false},
            videoSentenceLearningAppearance: {layout: 'compact', position: 'top-right', width: 360, fontScale: 100, backgroundOpacity: 94},
            imageTranslationMangaSites: [],
            informationHighlight: {enabled: false, style: 'heatmap', color: 'rose', density: 'high', intensity: 'standard', hotkeyEnabled: false, hotkey: 'Alt+H'},
            contextMenuEntries: {},
            contextMenuShowTargetLanguage: true,
            contextMenuShowShortcut: true,
            selectionClickSelectEnabled: false,
            selectionClickSelectHotkey: 'Alt+Shift+S',
            selectionTranslatorAutoDismiss: true,
            selectionTtsLocalVoice: 'auto',
            selectionTtsOnlineSources: ['edge', 'youdao'],
            selectionTtsOpenAiVoice: 'alloy',
            shareCard: {theme: 'coral', format: 'auto', fontSize: 'medium', translationFirst: false, showSource: true},
            writing: {enabled: true, service: '', model: '', language: 'target', referenceLanguage: 'off', length: 'auto', tone: 'auto', customPrompt: '', writingHotkey: 'Alt+Shift+W', disabledDomains: []},
            harness: {enabled: false, trigger: 'click', customHotkey: 'Alt+R', service: '', model: '', explanationDepth: 'concise', learningLevel: 'intermediate', contextMode: 'paragraph', memoryEnabled: false},
        }, {
            translationStyleProfiles: [{id: 'p1', name: '夜间纸面'}, 'legacy-profile'],
            activeTranslationStyleProfileId: 'p1',
            serviceRegion: {openai: 'eu-west'},
            privacyProtection: {enabled: true, mode: 'block', categories: ['email', 'phone', 'network', 'customCat']},
            requestHeaderRules: [
                {domain: 'api.example.com', removeOrigin: true, removeReferer: true},
                {domain: 'plain.example.com', removeOrigin: false, removeReferer: false},
                'invalid-rule',
            ],
            serviceRequestLimits: {
                openai: {enabled: true, limits: {maxConcurrentTranslations: 4, translationRequestsPerSecond: 0, translationRequestsPerMinute: 60}},
                deepseek: {enabled: false, limits: {maxConcurrentTranslations: 2, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0}},
                google: 'bad-pref',
                microsoft: {enabled: true, limits: 'bad-limits'},
                deepl: {enabled: true, limits: {maxConcurrentTranslations: 3, translationRequestsPerSecond: 2, translationRequestsPerMinute: 0}},
                apiKey: {enabled: true},
            },
            modelRequestLimits: {
                openai: {'gpt-5': {enabled: true, limits: {maxConcurrentTranslations: 2, translationRequestsPerSecond: 1, translationRequestsPerMinute: 30}}, apiKey: {enabled: true}},
                deepseek: 'invalid-models',
                apiKey: {m: {enabled: true}},
            },
            featureModels: {
                hover: {openai: 'gpt-5', apiKey: 'hidden'},
                customFeature: {deepseek: 'deepseek-chat'},
                badFeature: 'invalid',
                apiKey: {openai: 'hidden'},
            },
            discoveredModels: {
                openai: ['gpt-5', 'gpt-4.1'],
                deepseek: 'legacy-list',
                apiKey: ['hidden'],
            },
            smartRouting: {thinkingByTier: {simple: false, standard: 'medium', complex: 'max', extraTier: 'on', apiKey: 'hidden'}},
            videoBilibiliEnabled: true,
            videoCourseAutoStart: {bilibili: true, udemy: false, edx: true, customSite: true, apiKey: true},
            videoSourceLanguage: 'ja',
            videoSubtitleAppearance: {skin: 'glass', position: 'top', fontScale: 120, backgroundVisible: false, backgroundOpacity: 0, bilingualOrder: 'translation-first', outlineStyle: 'stroke', karaoke: true, readingAnnotation: true},
            videoSentenceLearningAppearance: {layout: 'comfortable', position: 'bottom-left', width: 420, fontScale: 115, backgroundOpacity: 80},
            imageTranslationMangaSites: [
                {hostname: 'manga.example.com', pathPrefix: '/read', selector: 'img.page'},
                {hostname: 'root.example.com', pathPrefix: '/', selector: 'img'},
                null,
            ],
            informationHighlight: {enabled: true, style: 'underline', color: 'blue', density: 'low', intensity: 'strong', hotkeyEnabled: true, hotkey: 'Alt+H', clickToTranslate: true},
            contextMenuEntries: {translateSelection: false, toggleSite: true, unknownEntry: true, apiKey: true},
            contextMenuShowTargetLanguage: false,
            contextMenuShowShortcut: false,
            selectionClickSelectEnabled: true,
            selectionClickSelectHotkey: 'Alt+Q',
            selectionTranslatorAutoDismiss: false,
            selectionTtsLocalVoice: 'zf_001',
            selectionTtsOnlineSources: ['edge', 'google', 'openai'],
            selectionTtsOpenAiVoice: 'coral',
            shareCard: {theme: 'sky', format: 'square', fontSize: 'large', translationFirst: true, showSource: false},
            writing: {enabled: false, service: 'openai', model: 'gpt-5', language: 'en', referenceLanguage: 'ui', length: 'short', tone: 'professional', customPrompt: '简洁', writingHotkey: '', disabledDomains: ['mail.example.com']},
            harness: {enabled: true, trigger: 'shortcut', customHotkey: 'Alt+E', service: 'deepseek', model: 'deepseek-chat', explanationDepth: 'detailed', learningLevel: 'advanced', contextMode: 'selection', memoryEnabled: true},
        });

        expect(group(result, 'general')?.changes).toEqual(expect.arrayContaining([
            {key: 'translationStyleProfiles', label: '我的样式', before: '无', after: '夜间纸面、legacy-profile'},
            {key: 'activeTranslationStyleProfileId', label: '选择样式', before: '未选择', after: '已选择保存的配置'},
        ]));
        expect(group(result, 'translationServices')?.changes).toEqual(expect.arrayContaining([
            {key: 'serviceRegion.openai', label: 'OpenAI服务区域', before: 'us-east', after: 'eu-west'},
            {key: 'smartRouting.thinkingByTier', label: '分级思考档位', before: '简单：关闭；标准：低；复杂：高', after: '简单：关闭；标准：中；复杂：最大；extraTier：开启'},
            {key: 'discoveredModels', label: '已发现模型目录', before: '无', after: 'OpenAI 2 个模型、DeepSeek：legacy-list'},
        ]));
        expect(group(result, 'translation')?.changes).toEqual(expect.arrayContaining([
            {key: 'informationHighlight', label: '信息高亮', before: '按需开启 · 热力聚焦 · 玫红 · 丰富 · 标准', after: '默认开启 · 轻下划线 · 海蓝 · 克制 · 醒目 · 快捷键 Alt+H · 点击查词'},
            {key: 'contextMenuEntries', label: '右键菜单入口', before: '默认', after: '划词翻译：关闭、网站开关：开启、unknownEntry：开启'},
            {key: 'contextMenuShowTargetLanguage', label: '右键菜单显示目标语言', before: '开启', after: '关闭'},
            {key: 'contextMenuShowShortcut', label: '右键菜单显示快捷键', before: '开启', after: '关闭'},
            {key: 'selectionClickSelectEnabled', label: '两点选取', before: '关闭', after: '开启'},
            {key: 'selectionClickSelectHotkey', label: '点击选区快捷键', before: 'Alt+Shift+S', after: 'Alt+Q'},
            {key: 'selectionTranslatorAutoDismiss', label: '继续阅读时自动收起', before: '开启', after: '关闭'},
            {key: 'selectionTtsLocalVoice', label: '本地朗读音色', before: '按语言自动选择', after: '中文女声 001'},
            {key: 'selectionTtsOnlineSources', label: '在线朗读来源顺序', before: 'Edge 神经语音、有道发音', after: 'Edge 神经语音、Google 朗读、OpenAI / 兼容 TTS'},
            {key: 'selectionTtsOpenAiVoice', label: 'OpenAI 朗读音色', before: 'Alloy', after: 'Coral'},
            {key: 'featureModels', label: '按功能模型覆盖', before: '无', after: '悬浮翻译 · OpenAI（gpt-5）；customFeature · DeepSeek（deepseek-chat）'},
        ]));
        expect(group(result, 'imageTranslation')?.changes).toEqual(expect.arrayContaining([
            {key: 'imageTranslationMangaSites', label: '自定义漫画网站', before: '无', after: 'manga.example.com/read、root.example.com、未设置'},
        ]));
        expect(group(result, 'videoSubtitles')?.changes).toEqual(expect.arrayContaining([
            {key: 'videoBilibiliEnabled', label: '在 B 站启用视频字幕', before: '关闭', after: '开启'},
            {key: 'videoCourseAutoStart', label: '课程网站自动翻译', before: 'B站：关闭、Udemy：开启、edX：关闭', after: 'B站：开启、Udemy：关闭、edX：开启、customSite：开启'},
            {key: 'videoSourceLanguage', label: '视频原语言', before: '自动检测', after: '日本語'},
            {key: 'videoSubtitleAppearance', label: '视频字幕外观', before: '经典 · 底部 · 字号 100% · 背景透明度 56%', after: '玻璃 · 顶部 · 字号 120% · 无背景 · 译文在上 · 轮廓：描边 · 逐字高亮 · 读音标注'},
            {key: 'videoSentenceLearningAppearance', label: '完整句学习外观', before: '紧凑 · 右上 · 宽 360px · 字号 100% · 透明度 94%', after: '舒适 · 左下 · 宽 420px · 字号 115% · 透明度 80%'},
        ]));
        expect(group(result, 'advanced')?.changes).toEqual(expect.arrayContaining([
            {key: 'privacyProtection', label: '翻译隐私防护', before: '关闭 · 脱敏后翻译 · 邮箱、密钥凭据', after: '开启 · 阻止发送 · 邮箱、电话、网络地址、customCat'},
            {key: 'requestHeaderRules', label: '移除来源请求头', before: '无', after: 'api.example.com（移除 Origin / Referer）、plain.example.com、invalid-rule'},
            {key: 'serviceRequestLimits', label: '服务请求限制', before: '无', after: expect.stringContaining('5 项：OpenAI（并发 4 / 每秒 不限 / 每分 60）；DeepSeek（未启用）')},
            {key: 'modelRequestLimits', label: '模型请求限制', before: '无', after: 'OpenAI · gpt-5（并发 2 / 每秒 1 / 每分 30）'},
        ]));
        expect(group(result, 'tools')?.changes).toEqual(expect.arrayContaining([
            {key: 'shareCard', label: '双语卡片', before: '珊瑚 · 自适应 · 中号', after: '晴空 · 方形 · 大号 · 译文优先 · 隐藏来源'},
            {key: 'writing', label: '写作助手', before: '开启 · 快捷键 Alt+Shift+W', after: '关闭 · OpenAI / gpt-5 · English · 简短 · 专业 · 对照界面语言 · 无快捷键 · 禁用 1 个网站 · 含自定义要求'},
            {key: 'harness', label: 'AI 深入讲解', before: '关闭 · 点击触发 · 简洁讲解 · 中级', after: '开启 · 快捷键触发（Alt+E） · DeepSeek / deepseek-chat · 详细讲解 · 高级 · 仅选区 · 学习记忆开启'},
        ]));
    });

    it('新增格式化器在非法或边界输入下保持安全回退', () => {
        const edge = buildConfigDiff({
            translationStyleProfiles: 'legacy',
            privacyProtection: 'legacy',
            requestHeaderRules: 'legacy',
            serviceRequestLimits: 'legacy',
            modelRequestLimits: 'legacy',
            featureModels: 'legacy',
            discoveredModels: 'legacy',
            smartRouting: {thinkingByTier: 'legacy'},
            videoCourseAutoStart: 'legacy',
            videoSubtitleAppearance: 'legacy',
            videoSentenceLearningAppearance: 'legacy',
            imageTranslationMangaSites: 'legacy',
            informationHighlight: 'legacy',
            contextMenuEntries: 'legacy',
            selectionTtsOnlineSources: 'legacy',
            shareCard: 'legacy',
            writing: 'legacy',
            harness: 'legacy',
        }, {
            translationStyleProfiles: [],
            privacyProtection: {enabled: false, mode: 'mask', categories: []},
            requestHeaderRules: [],
            serviceRequestLimits: {},
            modelRequestLimits: {},
            featureModels: {},
            discoveredModels: {},
            smartRouting: {thinkingByTier: {}},
            videoCourseAutoStart: {},
            videoSubtitleAppearance: {skin: 'classic', position: 'bottom', fontScale: 100, backgroundVisible: true, backgroundOpacity: 50},
            videoSentenceLearningAppearance: {layout: 'compact', position: 'top-right', width: 360, fontScale: 100, backgroundOpacity: 94},
            imageTranslationMangaSites: [],
            informationHighlight: {enabled: false, style: 'heatmap', color: 'rose', density: 'high', intensity: 'standard'},
            contextMenuEntries: {},
            selectionTtsOnlineSources: [],
            shareCard: {theme: 'coral', format: 'auto', fontSize: 'medium'},
            writing: {enabled: true, service: 'openai', model: '', referenceLanguage: 'zh-Hans'},
            harness: {enabled: false, trigger: 'shortcut', customHotkey: '', service: 'openai', model: ''},
        });
        expect(edge.changeCount).toBe(18);
        expect(group(edge, 'advanced')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'privacyProtection', before: 'legacy', after: '关闭 · 脱敏后翻译 · 无类别'}),
        ]));
        expect(group(edge, 'tools')?.changes).toEqual(expect.arrayContaining([
            expect.objectContaining({key: 'writing', before: 'legacy', after: '开启 · OpenAI · 对照 简体中文'}),
            expect.objectContaining({key: 'harness', before: 'legacy', after: '关闭 · 快捷键触发 · OpenAI · 简洁讲解 · 未设置'}),
        ]));
        const noCategories = buildConfigDiff(
            {privacyProtection: {enabled: true, mode: 'mask', categories: 'bad'}},
            {privacyProtection: {enabled: false, mode: 'mask', categories: []}},
        );
        expect(group(noCategories, 'advanced')?.changes[0]).toMatchObject({
            before: '开启 · 脱敏后翻译 · 默认类别',
            after: '关闭 · 脱敏后翻译 · 无类别',
        });
    });

    it('配置差异本地化区分布尔关闭与弹窗关闭，并正确翻译英文动态标签与复合值', () => {
        registerUiLanguageBundle('en-US', UI_LANGUAGE_BUNDLES['en-US']);
        const tEn = (key: string) => translate(key, 'en-US');
        const legacyEn = (text: string) => translateLegacyText(text, 'en-US');

        expect(localizeConfigDiffValue('关闭', tEn, legacyEn)).toBe('Off');
        expect(localizeConfigDiffValue('开启', tEn, legacyEn)).toBe('On');
        expect(localizeConfigDiffValue('关闭 · 脱敏后翻译 · 邮箱、电话', tEn, legacyEn)).toBe('Off · Mask before translating · 邮箱、电话'.replace('邮箱、电话', legacyEn('邮箱、电话')));
        expect(localizeConfigDiffValue('开启 · 默认规则', tEn, legacyEn)).toBe('On · Default rules');
        expect(localizeConfigDiffValue('热力聚焦', tEn, legacyEn)).toBe('Heatmap focus');

        expect(legacyEn('DeepSeek模型 Thinking')).toBe('DeepSeek Model Thinking');
        expect(legacyEn('已停用 2 条内置规则')).toBe('2 built-in rules disabled');
        expect(legacyEn('3 条自定义规则')).toBe('3 custom rules');
        expect(legacyEn('并发 4 / 每秒 5 / 每分 不限')).toBe('Concurrency 4 / 5/s / Unlimited/min');
        expect(legacyEn('划词翻译：开启、全文翻译：关闭')).toContain('Off');
        expect(legacyEn('划词翻译：开启、全文翻译：关闭')).not.toContain('Close');
        expect(legacyEn('简单：关闭；标准：低；复杂：高')).toBe('Simple: Off; Standard: Low; Complex: High');
        expect(legacyEn('简单：低；标准：中；复杂：高')).toBe('Simple: Low; Standard: Medium; Complex: High');
    });
});
