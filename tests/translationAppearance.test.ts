import {describe, expect, it} from 'vitest';
import {options} from '@/src/core/config/catalog';
import {normalizeConfig} from '@/src/core/config/model';
import {
    DEFAULT_TRANSLATION_APPEARANCE,
    TRANSLATION_BACKGROUND_COLOR_SWATCHES,
    MAX_TRANSLATION_STYLE_PROFILES,
    TRANSLATION_APPEARANCE_SELECTOR,
    TRANSLATION_FILL_COLOR_SWATCHES,
    TRANSLATION_FONT_FAMILY_OPTIONS,
    TRANSLATION_FONT_WEIGHT_OPTIONS,
    TRANSLATION_LINE_COLOR_SWATCHES,
    TRANSLATION_STYLE_CATEGORIES,
    TRANSLATION_STYLE_LEGACY_GROUPS,
    TRANSLATION_STYLE_PRESETS,
    TRANSLATION_TEXT_COLOR_SWATCHES,
    buildTranslationAppearanceCss,
    buildTranslationStyleOptions,
    getTranslationAppearanceDeclarations,
    getTranslationAppearanceStyle,
    getTranslationPresetAppearance,
    getTranslationStylePreset,
    isDefaultTranslationAppearance,
    normalizeTranslationAppearance,
    normalizeTranslationColor,
    normalizeTranslationStyleProfiles,
    parseTranslationCustomCss,
} from '@/src/core/config/translationAppearance';

describe('译文样式预设注册表', () => {
    it('保持稳定编号与唯一类名，并按六个分类组织全部预设', () => {
        const values = TRANSLATION_STYLE_PRESETS.map((preset) => preset.value);
        expect([...values].sort((left, right) => left - right)).toEqual(Array.from({length: 71}, (_, index) => index));
        expect(new Set(TRANSLATION_STYLE_PRESETS.map((preset) => preset.className)).size).toBe(71);
        expect(TRANSLATION_STYLE_PRESETS.every((preset) => preset.className.startsWith('fluent-display-'))).toBe(true);
        expect(TRANSLATION_STYLE_CATEGORIES.map(({value}) => value)).toEqual(['text', 'color', 'line', 'mark', 'card', 'fun']);
        const counts = Object.fromEntries(TRANSLATION_STYLE_CATEGORIES.map((category) => [
            category.value,
            TRANSLATION_STYLE_PRESETS.filter((preset) => preset.category === category.value).length,
        ]));
        expect(counts).toEqual({text: 12, color: 12, line: 14, mark: 9, card: 12, fun: 12});
        const groups = new Set(TRANSLATION_STYLE_LEGACY_GROUPS.map((group) => group.value));
        expect(TRANSLATION_STYLE_PRESETS.every((preset) => groups.has(preset.legacyGroup))).toBe(true);
        expect(TRANSLATION_STYLE_PRESETS.filter((preset) => preset.category === 'line').every((preset) => preset.usesLine)).toBe(true);
        expect(TRANSLATION_STYLE_PRESETS.filter((preset) => preset.category === 'mark').every((preset) => preset.usesFill)).toBe(true);
        expect(TRANSLATION_STYLE_PRESETS.filter((preset) => preset.category === 'text').some((preset) => preset.usesLine || preset.usesFill)).toBe(false);
    });

    it('追加的彩色文字单列在颜色分类，旧样式与默认外观保持原意', () => {
        const colors = TRANSLATION_STYLE_PRESETS.filter((preset) => preset.category === 'color');
        expect(colors.map(({value, className, label}) => ({value, className, label}))).toEqual([
            {value: 49, className: 'fluent-display-text-green', label: '森林绿'},
            {value: 50, className: 'fluent-display-text-blue', label: '澄澈蓝'},
            {value: 51, className: 'fluent-display-text-purple', label: '优雅紫'},
            {value: 52, className: 'fluent-display-text-orange', label: '暖橙'},
            {value: 53, className: 'fluent-display-text-teal', label: '青碧'},
            {value: 54, className: 'fluent-display-text-brand', label: 'FluentRead 粉'},
            {value: 55, className: 'fluent-display-text-berry', label: '莓果红'},
            {value: 56, className: 'fluent-display-text-gold', label: '暖金'},
            {value: 57, className: 'fluent-display-text-graphite', label: '石墨灰'},
            {value: 40, className: 'fluent-display-gradient-text', label: '渐变文字'},
            {value: 41, className: 'fluent-display-neon', label: '霓虹微光'},
            {value: 42, className: 'fluent-display-rainbow-marker', label: '彩虹荧光'},
        ]);
        expect(TRANSLATION_STYLE_PRESETS.filter(({category}) => category === 'text').every(({value}) => value < 49)).toBe(true);
        expect(normalizeConfig({}).style).toBe(1);
        expect(DEFAULT_TRANSLATION_APPEARANCE.textColor).toBe('');
        expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === 'brand')).toMatchObject({
            value: '#ef4776', labelKey: 'settings.translationStyle.colors.brand',
        });
    });

    it('按编号查找预设，未知值和字符串编号不命中', () => {
        expect(getTranslationStylePreset(6)?.className).toBe('fluent-display-wavy');
        expect(getTranslationStylePreset(28)).toMatchObject({label: '模糊遮罩', category: 'text'});
        expect(getTranslationStylePreset(48)).toMatchObject({label: '黑幕遮挡', category: 'fun', inlineText: true, revealOnHover: true});
        expect(getTranslationStylePreset(99)).toBeUndefined();
        expect(getTranslationStylePreset('6')).toBeUndefined();
    });

    it('派生的旧版选项保留原有分组与顺序，新预设追加到所属分组末尾', () => {
        const legacy = buildTranslationStyleOptions();
        expect(options.styles).toEqual(legacy);
        expect(legacy.filter((item) => item.disabled).map((item) => [item.value, item.label])).toEqual([
            ['basic', '基础样式'], ['underline', '下划线系列'], ['card', '卡片系列'], ['highlight', '高亮系列'],
            ['background', '背景色系列'], ['special', '特殊效果'], ['pro', '专业样式'], ['transparent', '透明效果'], ['fun', '趣味效果'],
        ]);
        expect(legacy.filter((item) => !item.disabled).map((item) => item.value)).toEqual([
            0, 1, 2, 3, 29, 30, 31, 32, 49, 50, 51, 52, 53, 54, 55, 56, 57, 4, 5, 6, 24, 25, 33, 7, 8, 9, 39, 58, 59, 60, 61, 62, 63, 64,
            10, 11, 12, 13, 14, 15, 37, 38, 16, 17, 18, 19, 26, 27, 28, 34, 35, 36, 20, 21, 22, 23,
            40, 41, 42, 43, 44, 45, 46, 47, 48, 65, 66, 67, 68, 69, 70,
        ]);
        expect(legacy.find((item) => item.value === 1)).toEqual({value: 1, label: '加粗显示', class: 'fluent-display-bold', group: 'basic'});
        // 逐行绘制的预设把标记带到旧版选项，渲染器据此包裹行内译文。
        expect(legacy.filter((item) => item.inlineText).map((item) => item.value)).toEqual([10, 11, 38, 42, 43, 48]);
    });
});

describe('译文外观归一化', () => {
    it('颜色名称、RGB 与三位或六位十六进制统一为安全的小写六位色值', () => {
        expect(normalizeTranslationColor('#ABCDEF')).toBe('#abcdef');
        expect(normalizeTranslationColor(' #aBc ')).toBe('#aabbcc');
        expect(normalizeTranslationColor('ReBeccAPurple')).toBe('#663399');
        expect(normalizeTranslationColor('rgb(1, 2, 255)')).toBe('#0102ff');
        for (const invalid of ['banana', 'transparent', '#12', '#12345g', 'rgb(256, 2, 3)', 'red; background: url(https://example.com)', 123, null, undefined]) {
            expect(normalizeTranslationColor(invalid)).toBe('');
        }
    });

    it('保留旧配置中仅含字母的裸 hex，仍拒绝带透明度或损坏的值', () => {
        for (const [input, expected] of [
            ['bad', '#bbaadd'], ['abcf', '#aabbcc'], ['ABCDEF', '#abcdef'],
            ['abcdefff', '#abcdef'], [' abcf ', '#aabbcc'],
            ['abcd', ''], ['abcdeffe', ''], ['abcdeg', ''],
        ]) {
            expect(normalizeTranslationColor(input)).toBe(expected);
        }
    });

    it('缺失、损坏或越界的外观回到默认值并按步长取整', () => {
        expect(normalizeTranslationAppearance(undefined)).toEqual(DEFAULT_TRANSLATION_APPEARANCE);
        expect(normalizeTranslationAppearance('broken')).toEqual(DEFAULT_TRANSLATION_APPEARANCE);
        expect(normalizeTranslationAppearance({
            textColor: '#1D4ED8', backgroundColor: 'rgb(10, 20, 30)', lineColor: 'blue', fillColor: '#abc', fontScale: 107, fontWeight: 'semibold',
            fontFamily: 'serif', opacity: 72,
        })).toEqual({
            textColor: '#1d4ed8', backgroundColor: '#0a141e', lineColor: '#0000ff', fillColor: '#aabbcc', fontScale: 107, fontWeight: 'semibold',
            fontFamily: 'serif', opacity: 70, customCss: '',
        });
        expect(normalizeTranslationAppearance({fontScale: 400, opacity: 10})).toMatchObject({fontScale: 250, opacity: 40});
        expect(normalizeTranslationAppearance({fontScale: 10, opacity: 101})).toMatchObject({fontScale: 50, opacity: 100});
        expect(normalizeTranslationAppearance({fontScale: '120', opacity: ' '})).toMatchObject({fontScale: 120, opacity: 100});
        expect(normalizeTranslationAppearance({fontScale: Number.NaN, opacity: {}})).toMatchObject({fontScale: 100, opacity: 100});
        expect(normalizeTranslationAppearance({fontWeight: 'heavy', fontFamily: 'cursive'})).toMatchObject({fontWeight: 'default', fontFamily: 'default'});
    });

    it('只有全部字段都等于默认值时才视为默认外观', () => {
        expect(isDefaultTranslationAppearance(undefined)).toBe(true);
        expect(isDefaultTranslationAppearance({...DEFAULT_TRANSLATION_APPEARANCE, fontScale: '100'})).toBe(true);
        expect(isDefaultTranslationAppearance({...DEFAULT_TRANSLATION_APPEARANCE, opacity: 95})).toBe(false);
        expect(isDefaultTranslationAppearance({...DEFAULT_TRANSLATION_APPEARANCE, lineColor: '#ef4776'})).toBe(false);
        expect(isDefaultTranslationAppearance({...DEFAULT_TRANSLATION_APPEARANCE, backgroundColor: 'red'})).toBe(false);
        expect(isDefaultTranslationAppearance({...DEFAULT_TRANSLATION_APPEARANCE, customCss: 'border-radius: 6px;'})).toBe(false);
    });

    it('仅解析安全的译文 CSS 声明，拒绝选择器、定位和远程资源', () => {
        expect(parseTranslationCustomCss('color: rebeccapurple; background: rgb(255, 248, 204); font-size: 117%; border-radius: 6px;')).toEqual({
            declarations: [
                {property: 'color', value: 'rebeccapurple'},
                {property: 'background', value: 'rgb(255, 248, 204)'},
                {property: 'font-size', value: '117%'},
                {property: 'border-radius', value: '6px'},
            ], invalidCount: 0,
        });
        const unsafe = parseTranslationCustomCss('color: red; position: fixed; background: url(https://example.com/x); } body { color: blue;');
        expect(unsafe).toEqual({declarations: [{property: 'color', value: 'red'}], invalidCount: 3});
        expect(buildTranslationAppearanceCss({customCss: 'color: red; } body { color: blue;'})).toBe(
            `${TRANSLATION_APPEARANCE_SELECTOR} {\n    color: red !important;\n    -webkit-text-fill-color: currentColor !important;\n}\n`,
        );
    });

    it('色板与选项引用存在的 i18n key，且色值已归一化', () => {
        for (const swatch of [...TRANSLATION_TEXT_COLOR_SWATCHES, ...TRANSLATION_BACKGROUND_COLOR_SWATCHES, ...TRANSLATION_LINE_COLOR_SWATCHES, ...TRANSLATION_FILL_COLOR_SWATCHES]) {
            expect(normalizeTranslationColor(swatch.value)).toBe(swatch.value);
            expect(swatch.labelKey).toBe(`settings.translationStyle.colors.${swatch.id}`);
        }
        expect(TRANSLATION_FONT_WEIGHT_OPTIONS.map((option) => option.value)).toEqual(['default', 'normal', 'semibold', 'bold']);
        expect(TRANSLATION_FONT_FAMILY_OPTIONS.map((option) => option.value)).toEqual(['default', 'sans', 'serif', 'mono']);
        // 字体族均以通用族结尾，浏览器才会按译文 lang 选择对应书写体系的系统字体。
        expect(TRANSLATION_FONT_FAMILY_OPTIONS.slice(1).every((option) => /(?:sans-serif|serif|monospace)$/u.test(option.cssValue))).toBe(true);
    });
});

describe('选择颜色预设时清理冲突外观', () => {
    it('清理纯色和旧text-fill覆盖，保留非冲突CSS原文、排版、背景与其他颜色微调', () => {
        const original = normalizeTranslationAppearance({
            textColor: '#ef4776', backgroundColor: '#fff8cc', lineColor: '#123456', fillColor: '#654321',
            fontScale: 117, fontFamily: 'serif', fontWeight: 'bold', opacity: 85,
            customCss: 'COLOR: pink; font-size: 123%; -webkit-text-fill-color: pink; text-fill-color: red; border-radius: 6px; position: fixed; color: url(secret)',
        });
        const selected = getTranslationPresetAppearance(49, original);
        expect(selected).toEqual({...original, textColor: '',
            customCss: ' font-size: 123%; border-radius: 6px; position: fixed; color: url(secret)'});
        expect(original.textColor).toBe('#ef4776');
        expect(original.customCss).toContain('COLOR: pink');
        expect(getTranslationAppearanceStyle(selected)).not.toHaveProperty('color');
        expect(getTranslationAppearanceStyle({...selected, textColor: '#1d4ed8'})).toMatchObject({
            color: '#1d4ed8', '-webkit-text-fill-color': 'currentColor',
        });
        expect(getTranslationAppearanceStyle({...selected, customCss: selected.customCss + '; color: navy'})).toMatchObject({
            color: 'navy', '-webkit-text-fill-color': 'currentColor',
        });
    });

    it('渐变仅额外清理背景填色，霓虹仅额外清理其阴影，其他类别和未知样式不改外观', () => {
        const original = normalizeTranslationAppearance({textColor: 'pink', backgroundColor: 'yellow',
            customCss: 'color: pink; background: red; background-color: blue; text-shadow: 1px 1px pink; font-family: Georgia'});
        expect(getTranslationPresetAppearance(40, original)).toMatchObject({textColor: '', backgroundColor: '',
            customCss: ' text-shadow: 1px 1px pink; font-family: Georgia'});
        expect(getTranslationPresetAppearance(41, original)).toMatchObject({textColor: '', backgroundColor: '#ffff00',
            customCss: ' background: red; background-color: blue; font-family: Georgia'});
        expect(getTranslationPresetAppearance(42, original)).toMatchObject({textColor: '', backgroundColor: '#ffff00'});
        expect(getTranslationPresetAppearance(6, original)).toEqual(original);
        expect(getTranslationPresetAppearance('unknown', original)).toEqual(original);
        expect(getTranslationPresetAppearance(49, undefined)).toEqual(DEFAULT_TRANSLATION_APPEARANCE);
        // 分类清理识别旧text-fill片段，但不使这些属性成为可执行的自定义CSS。
        expect(parseTranslationCustomCss('-webkit-text-fill-color: pink; text-fill-color: red').invalidCount).toBe(2);
    });
});

describe('用户保存的译文样式', () => {
    it('只保留有效且不重复的命名快照，并归一化各自的外观', () => {
        const profiles = normalizeTranslationStyleProfiles([
            null,
            42,
            {name: '缺少编号', style: 0},
            {id: 'night', name: '  夜读  ', style: 22, appearance: {textColor: '#ABC', backgroundColor: 'navy', fontScale: 111}},
            {id: 'night', name: '重复', style: 1},
            {id: 'bad id', name: '非法编号', style: 1},
            {id: 'unknown', name: '未知样式', style: 999},
            {id: 'empty', name: '  ', style: 0},
            {id: 'nonstring', name: 123, style: 0},
            {id: 'paper', name: '纸张\u0000样式', style: 9, appearance: {opacity: 73}},
        ]);
        expect(profiles).toEqual([
            {id: 'night', name: '夜读', style: 22, appearance: {...DEFAULT_TRANSLATION_APPEARANCE, textColor: '#aabbcc', backgroundColor: '#000080', fontScale: 111}},
            {id: 'paper', name: '纸张样式', style: 9, appearance: {...DEFAULT_TRANSLATION_APPEARANCE, opacity: 75}},
        ]);
    });

    it('新增文字预设沿用配置和命名快照的保存、导入与颜色覆盖', () => {
        const profiles = [49, 50, 51, 52, 53, 54].map(style => ({
            id: `color-${style}`, name: `Color ${style}`, style, appearance: {textColor: '#ef4776'},
        }));
        const config = normalizeConfig(JSON.parse(JSON.stringify({
            style: 49, translationAppearance: {textColor: '#ef4776'},
            translationStyleProfiles: profiles, activeTranslationStyleProfileId: 'color-54',
        })));
        expect(config.style).toBe(49);
        expect(config.translationAppearance.textColor).toBe('#ef4776');
        expect(config.translationStyleProfiles.map(({style}) => style)).toEqual([49, 50, 51, 52, 53, 54]);
        expect(config.translationStyleProfiles.every(({appearance}) => appearance.textColor === '#ef4776')).toBe(true);
        expect(config.activeTranslationStyleProfileId).toBe('color-54');
    });

    it('对导入的快照数量设限，并只保留指向现有快照的选择', () => {
        const source = Array.from({length: MAX_TRANSLATION_STYLE_PROFILES + 3}, (_, index) => ({
            id: `style-${index}`, name: `样式 ${index}`, style: index % 2 ? 9 : 22,
            appearance: {opacity: 80},
        }));
        const config = normalizeConfig({translationStyleProfiles: source, activeTranslationStyleProfileId: 'style-2'});
        expect(config.translationStyleProfiles).toHaveLength(MAX_TRANSLATION_STYLE_PROFILES);
        expect(config.activeTranslationStyleProfileId).toBe('style-2');
        expect(normalizeConfig({...config, activeTranslationStyleProfileId: 'style-14'}).activeTranslationStyleProfileId).toBe('');
        expect(normalizeConfig({translationStyleProfiles: 'broken'}).translationStyleProfiles).toEqual([]);
    });
});

describe('译文外观声明与页面样式表', () => {
    it('默认外观不生成声明或样式表，网页保持预设原样', () => {
        expect(getTranslationAppearanceDeclarations(DEFAULT_TRANSLATION_APPEARANCE)).toEqual([]);
        expect(getTranslationAppearanceStyle(undefined)).toEqual({});
        expect(buildTranslationAppearanceCss(undefined)).toBe('');
    });

    it('把线条、底色强弱、文字颜色和排版转换为网页与预览共用的声明', () => {
        expect(getTranslationAppearanceDeclarations({
            textColor: '#1d4ed8', backgroundColor: 'rgb(248, 250, 252)', lineColor: '#EF4776', fillColor: '#4ade80', fontScale: 115,
            fontWeight: 'bold', fontFamily: 'mono', opacity: 80,
        })).toEqual([
            {property: '--fluent-read-translation-line', value: '#ef4776'},
            {property: '--fluent-read-translation-fill-strong', value: 'rgba(74, 222, 128, 0.45)'},
            {property: '--fluent-read-translation-fill-soft', value: 'rgba(74, 222, 128, 0.22)'},
            {property: '--fluent-read-translation-fill-faint', value: 'rgba(74, 222, 128, 0.12)'},
            {property: '--fluent-read-translation-surface', value: '#edfcf2'},
            {property: '--fluent-read-translation-surface-deep', value: '#d4f7e1'},
            {property: 'background', value: '#f8fafc'},
            {property: 'color', value: '#1d4ed8'},
            {property: 'font-size', value: '115%'},
            {property: 'font-weight', value: '700'},
            {property: 'font-family', value: TRANSLATION_FONT_FAMILY_OPTIONS[3].cssValue},
            {property: 'opacity', value: '0.8'},
            {property: '--fluent-read-translation-surface-ink', value: '#000000'},
            {property: '-webkit-text-fill-color', value: 'currentColor'},
        ]);
        expect(getTranslationAppearanceStyle({fillColor: '#facc15', fontWeight: 'normal'})).toEqual({
            '--fluent-read-translation-fill-strong': 'rgba(250, 204, 21, 0.45)',
            '--fluent-read-translation-fill-soft': 'rgba(250, 204, 21, 0.22)',
            '--fluent-read-translation-fill-faint': 'rgba(250, 204, 21, 0.12)',
            '--fluent-read-translation-surface': '#fffae8',
            '--fluent-read-translation-surface-deep': '#fef3c7',
            'font-weight': '400',
            '--fluent-read-translation-surface-ink': '#000000',
        });
    });

    it('不透明背景选择黑白高对比正文，同时保留用户文字与实际背景声明', () => {
        const style = getTranslationAppearanceStyle({
            textColor: '#ef4776', backgroundColor: '#ffffff',
            customCss: 'background: navy; background-color: rgb(255, 248, 204); color: rebeccapurple',
        });
        expect(style).toMatchObject({
            background: 'navy', 'background-color': 'rgb(255, 248, 204)',
            color: 'rebeccapurple', '-webkit-text-fill-color': 'currentColor',
            '--fluent-read-translation-surface-ink': '#000000',
        });
        expect(getTranslationAppearanceStyle({customCss: 'background-color: #fff; background: navy'}))
            .toMatchObject({'--fluent-read-translation-surface-ink': '#ffffff'});
        expect(buildTranslationAppearanceCss({backgroundColor: '#123456'}))
            .toContain('--fluent-read-translation-surface-ink: #ffffff !important;');
    });

    it.each(['transparent', 'inherit', 'linear-gradient(red, blue)', 'rgba(255, 255, 255, 0.5)', 'rgba(0, 0, 0, 50%)',
        'rgba(0, 0, 0, -0.1)', 'hsla(0, 0%, 0%, -10%)', 'rgb(0, 0, 0, .5)', 'oklch(0.8 0.1 200)', 'none'])
    ('最终复杂或透明背景 %s 不借用先前纯色配正文', (background) => {
        const style = getTranslationAppearanceStyle({
            backgroundColor: '#ffffff', customCss: `background-color: navy; background: ${background}`,
        });
        expect(style.background).toBe(background);
        expect(style).not.toHaveProperty('--fluent-read-translation-surface-ink');
    });

    it('无背景微调保留原预设，底色微调使用浅纸面黑字', () => {
        expect(getTranslationAppearanceStyle({fillColor: '#4ade80'}))
            .toHaveProperty('--fluent-read-translation-surface-ink', '#000000');
        expect(getTranslationAppearanceStyle(undefined)).toEqual({});
    });

    it.each([
        {background: 'rgba(255, 255, 255, 1)', ink: '#000000'},
        {background: 'rgba(0, 0, 0, 100%)', ink: '#ffffff'},
        {background: 'rgba(0, 0, 0, 2)', ink: '#ffffff'},
        {background: 'hsl(240, 100%, 10%)', ink: '#ffffff'},
        {background: 'hsla(0, 0%, 100%, 1)', ink: '#000000'},
        {background: '#000f', ink: '#ffffff'},
        {background: '#ffffffff', ink: '#000000'},
    ])('不透明CSS背景 $background 使用 $ink 正文', ({background, ink}) => {
        expect(getTranslationAppearanceStyle({customCss: `background: ${background}`}))
            .toHaveProperty('--fluent-read-translation-surface-ink', ink);
    });

    it('无效背景不覆盖前面纯色，显式图层直到完整背景重置才恢复纯色配对', () => {
        for (const invalid of ['invalid-color', 'abc', '#abcde', 'rgb(1, 2, 3) nonsense']) {
            expect(getTranslationAppearanceStyle({backgroundColor: 'navy', customCss: `background: ${invalid}`}))
                .toHaveProperty('--fluent-read-translation-surface-ink', '#ffffff');
        }
        expect(getTranslationAppearanceStyle({customCss: 'background: linear-gradient(red, blue); background-color: white'}))
            .not.toHaveProperty('--fluent-read-translation-surface-ink');
        expect(getTranslationAppearanceStyle({customCss: 'background: linear-gradient(red, blue); background: white'}))
            .toHaveProperty('--fluent-read-translation-surface-ink', '#000000');
        expect(getTranslationAppearanceStyle({customCss: 'background: none; background-color: navy'}))
            .toHaveProperty('--fluent-read-translation-surface-ink', '#ffffff');
        expect(getTranslationAppearanceStyle({customCss: 'background-color: inherit'}))
            .not.toHaveProperty('--fluent-read-translation-surface-ink');
        expect(getTranslationAppearanceStyle({backgroundColor: 'navy', customCss: 'background-color: invalid-color'}))
            .toHaveProperty('--fluent-read-translation-surface-ink', '#ffffff');
    });

    it.each(['none', 'initial', 'unset', 'currentcolor'])('背景重置 %s 清空图层，后续纯色可以重新配对正文', (reset) => {
        expect(getTranslationAppearanceStyle({
            customCss: `background: linear-gradient(red, blue); background: ${reset}; background-color: white`,
        })).toHaveProperty('--fluent-read-translation-surface-ink', '#000000');
        expect(getTranslationAppearanceStyle({customCss: `background: ${reset}`}))
            .not.toHaveProperty('--fluent-read-translation-surface-ink');
    });

    it('预览对象保留重复背景的最终声明次序，与网页样式表配对一致', () => {
        const dark = getTranslationAppearanceStyle({
            backgroundColor: '#fff', customCss: 'background-color: #fff; background: #000',
        });
        expect(Object.keys(dark).filter(key => key === 'background' || key === 'background-color'))
            .toEqual(['background-color', 'background']);
        expect(dark).toHaveProperty('--fluent-read-translation-surface-ink', '#ffffff');
        const light = getTranslationAppearanceStyle({
            backgroundColor: '#fff', customCss: 'background-color: #000; background: #000; background-color: #fff',
        });
        expect(Object.keys(light).filter(key => key === 'background' || key === 'background-color'))
            .toEqual(['background', 'background-color']);
        expect(light).toHaveProperty('--fluent-read-translation-surface-ink', '#000000');
    });

    it('页面样式表只命中自有双语容器，并以 !important 胜过预设和宿主样式', () => {
        expect(buildTranslationAppearanceCss({lineColor: '#16a34a', fontWeight: 'semibold'})).toBe(
            `${TRANSLATION_APPEARANCE_SELECTOR} {\n`
            + '    --fluent-read-translation-line: #16a34a !important;\n'
            + '    font-weight: 600 !important;\n'
            + '}\n',
        );
        expect(TRANSLATION_APPEARANCE_SELECTOR).toBe('.fluent-read-bilingual-content[data-fr-translation-owned="true"]');
        expect(buildTranslationAppearanceCss({backgroundColor: 'red', fontScale: 117})).toContain('    background: #ff0000 !important;\n    font-size: 117% !important;');
        expect(getTranslationAppearanceStyle({textColor: '#ff0000', customCss: 'color: navy; border-radius: 6px;'})).toMatchObject({
            color: 'navy', 'border-radius': '6px',
        });
    });
});

// 直接校验内容脚本与设置预览共同读取的真实 CSS；以下颜色计算只属于回归夹具，不新增生产实现。
describe('共享颜色预设在代表网页配色中的正文对比度', () => {
    const lightScenarios = [
        {name: '纯白网页', background: '#ffffff', parent: '#1f2328', dark: false},
        {name: '截图灰白网页', background: '#f5f6f7', parent: '#111111', dark: false},
        {name: '暖纸网页', background: '#fff1d6', parent: '#593e27', dark: false},
    ] as const;
    const darkScenarios = [
        {name: '深黑网页', background: '#111318', parent: '#e8eaed', dark: true},
        {name: '深灰网页', background: '#1f242c', parent: '#e2e8f0', dark: true},
        {name: '深紫网页', background: '#27203f', parent: '#ece8fa', dark: true},
    ] as const;
    const scenarios = [...lightScenarios, ...darkScenarios];

    const expectedSolidPairs: Record<number, {light: string; dark: string; swatchId?: string}> = {
        49: {light: '#147853', dark: '#38d397', swatchId: 'forest'},
        50: {light: '#1c5cbd', dark: '#7ab8fc', swatchId: 'navy'},
        51: {light: '#6d2ed3', dark: '#c4a5ff', swatchId: 'violet'},
        52: {light: '#ac4a09', dark: '#fba355', swatchId: 'amber'},
        53: {light: '#037673', dark: '#2cd3cb', swatchId: 'teal'},
        54: {light: '#b72d6b', dark: '#f786af'},
        55: {light: '#b7162d', dark: '#f97f81', swatchId: 'rose'},
        56: {light: '#915e01', dark: '#f1c86a'},
        57: {light: '#4b5563', dark: '#a8b3c4', swatchId: 'slate'},
    };

    const DISCRETE_SWITCH = 'clamp(0, round(nearest, calc(l - 0.1), 1), 1)';

    async function sharedCss(): Promise<string> {
        const {readFileSync} = await import('node:fs');
        return readFileSync(new URL('../src/ui/styles/translation-display.css', import.meta.url), 'utf8');
    }

    function escapeRegExp(value: string): string {
        return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    }

    function topLevelRules(css: string): {base: string; supports: Array<{condition: string; body: string}>} {
        const supports: Array<{condition: string; body: string}> = [];
        let base = '';
        let cursor = 0;
        while (cursor < css.length) {
            const start = css.indexOf('@supports', cursor);
            if (start === -1) {
                base += css.slice(cursor);
                break;
            }
            base += css.slice(cursor, start);
            const open = css.indexOf('{', start);
            const condition = css.slice(start + '@supports'.length, open).trim();
            let depth = 1;
            let index = open + 1;
            while (index < css.length && depth > 0) {
                if (css[index] === '{') depth += 1;
                else if (css[index] === '}') depth -= 1;
                index += 1;
            }
            supports.push({condition, body: css.slice(open + 1, index - 1)});
            cursor = index;
        }
        return {base, supports};
    }

    function ruleBody(css: string, selector: string): string {
        const match = new RegExp(`(?:^|[}\\s])${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`, 'u').exec(css);
        expect(match, `缺少共享样式规则 ${selector}`).not.toBeNull();
        return match![1];
    }

    function srgbToLinear(channel: number): number {
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    }

    function linearToSrgb(channel: number): number {
        return channel <= 0.0031308 ? 12.92 * channel : 1.055 * (channel ** (1 / 2.4)) - 0.055;
    }

    function rgb(hex: string): number[] {
        return [1, 3, 5].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255);
    }

    function toHex(color: readonly number[]): string {
        return `#${color.map(channel => Math.round(Math.min(1, Math.max(0, channel)) * 255).toString(16).padStart(2, '0')).join('')}`;
    }

    function srgbToOklch(color: readonly number[]): [number, number, number] {
        const [r, g, b] = color.map(srgbToLinear);
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
        const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
        const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
        const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
        const C = Math.hypot(A, B);
        const H = (Math.atan2(B, A) * 180 / Math.PI + 360) % 360;
        return [L, C, H];
    }

    function oklchToLinearSrgb(L: number, C: number, H: number): number[] {
        const rad = H * Math.PI / 180;
        const a = C * Math.cos(rad);
        const b = C * Math.sin(rad);
        const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
        const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
        const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
        return [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
        ];
    }

    function oklchToSrgb(L: number, C: number, H: number, label: string): number[] {
        const linear = oklchToLinearSrgb(L, C, H);
        const srgb = linear.map(linearToSrgb);
        for (const channel of srgb) {
            expect(channel, `${label} 超出 sRGB 色域: ${srgb.join(', ')}`).toBeGreaterThanOrEqual(-1e-3);
            expect(channel, `${label} 超出 sRGB 色域: ${srgb.join(', ')}`).toBeLessThanOrEqual(1 + 1e-3);
        }
        return srgb.map(channel => Math.min(1, Math.max(0, channel)));
    }

    function discreteSwitch(lightness: number): number {
        return Math.min(1, Math.max(0, Math.round(lightness - 0.1)));
    }

    function evalOklchChannel(expression: string, d: number): number {
        const trimmed = expression.trim();
        if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
        const match = new RegExp(`^calc\\(\\s*(\\d+(?:\\.\\d+)?)\\s*([+-])\\s*(\\d+(?:\\.\\d+)?)\\s*\\*\\s*${escapeRegExp(DISCRETE_SWITCH)}\\s*\\)$`, 'u').exec(trimmed);
        expect(match, `无法解析离散 OKLCH 通道表达式: ${trimmed}`).not.toBeNull();
        const [, base, op, delta] = match!;
        return op === '+' ? Number(base) + Number(delta) * d : Number(base) - Number(delta) * d;
    }

    function splitTopLevelTokens(input: string): string[] {
        const tokens: string[] = [];
        let depth = 0;
        let current = '';
        for (const char of input.trim()) {
            if (char === '(') depth += 1;
            else if (char === ')') depth -= 1;
            if (depth === 0 && /\s/u.test(char)) {
                if (current) tokens.push(current);
                current = '';
            } else {
                current += char;
            }
        }
        if (current) tokens.push(current);
        return tokens;
    }

    function extractOklchCalls(source: string): string[] {
        const calls: string[] = [];
        const marker = 'oklch(from var(--fluent-read-translation-inherited-color)';
        let cursor = 0;
        while (cursor < source.length) {
            const start = source.indexOf(marker, cursor);
            if (start === -1) break;
            const open = source.indexOf('(', start);
            let depth = 1;
            let index = open + 1;
            while (index < source.length && depth > 0) {
                if (source[index] === '(') depth += 1;
                else if (source[index] === ')') depth -= 1;
                index += 1;
            }
            calls.push(source.slice(start, index));
            cursor = index;
        }
        return calls;
    }

    function evalOklchCall(call: string, parentLightness: number, label: string): {rgb: number[]; alpha: number} {
        const prefix = 'oklch(from var(--fluent-read-translation-inherited-color)';
        expect(call.startsWith(prefix) && call.endsWith(')'), `${label} 必须经自有变量读取父级颜色`).toBe(true);
        const inner = call.slice(prefix.length, -1).trim();
        const slashIndex = inner.lastIndexOf('/');
        expect(slashIndex, `${label} 必须显式指定 alpha`).toBeGreaterThan(0);
        const channels = splitTopLevelTokens(inner.slice(0, slashIndex));
        expect(channels, `${label} 应包含 L C H 三通道`).toHaveLength(3);
        const d = discreteSwitch(parentLightness);
        const L = evalOklchChannel(channels[0], d);
        const C = evalOklchChannel(channels[1], d);
        const H = evalOklchChannel(channels[2], d);
        const alpha = evalOklchChannel(inner.slice(slashIndex + 1), d);
        return {rgb: oklchToSrgb(L, C, H, label), alpha};
    }

    function mix(base: readonly number[], parent: readonly number[], weight: number): number[] {
        return base.map((channel, index) => channel * weight + parent[index] * (1 - weight));
    }

    function luminance(color: readonly number[]): number {
        const linear = color.map(srgbToLinear);
        return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
    }

    function contrast(foreground: readonly number[], background: readonly number[]): number {
        const [darker, lighter] = [luminance(foreground), luminance(background)].sort((left, right) => left - right);
        return (lighter + 0.05) / (darker + 0.05);
    }

    function colorMixStops(rule: string): Array<{base: number[]; weight: number}> {
        return [...rule.matchAll(/color-mix\(\s*in\s+srgb,\s*(#[\da-f]{6})\s+(\d+(?:\.\d+)?)%,\s*var\(--fluent-read-translation-inherited-color\)\s*\)/giu)]
            .map(match => ({base: rgb(match[1]), weight: Number(match[2]) / 100}));
    }

    function gradientSamples(stops: readonly number[][]): number[][] {
        return stops.slice(1).flatMap((stop, index) => Array.from({length: 257}, (_, sample) => mix(stop, stops[index], sample / 256)));
    }

    function hexDistance(a: string, b: string): number {
        const ra = rgb(a), rb = rgb(b);
        return Math.max(...ra.map((channel, index) => Math.abs(Math.round(channel * 255) - Math.round(rb[index] * 255))));
    }

    it('离散明暗开关在代表场景、边界与半透明前景色上严格切换且不依赖直接 currentColor', () => {
        for (const scenario of scenarios) {
            const [l] = srgbToOklch(rgb(scenario.parent));
            expect(discreteSwitch(l), scenario.name).toBe(scenario.dark ? 1 : 0);
        }
        expect(discreteSwitch(0.59)).toBe(0);
        expect(discreteSwitch(0.60)).toBe(1);
        expect(discreteSwitch(0.61)).toBe(1);
        expect(discreteSwitch(srgbToOklch([240 / 255, 240 / 255, 240 / 255])[0])).toBe(1);
    });

    it('色板与九种纯色浅色基色对齐，并保留品牌粉、深浅专用色', () => {
        expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === 'brand')?.value).toBe('#ef4776');
        expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === 'ink')?.value).toBe('#1f2937');
        expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === 'snow')?.value).toBe('#f1f5f9');
        expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === 'gold')?.value).toBe('#fde68a');
        for (const pair of Object.values(expectedSolidPairs)) {
            if (!pair.swatchId) continue;
            expect(TRANSLATION_TEXT_COLOR_SWATCHES.find(({id}) => id === pair.swatchId)?.value).toBe(pair.light);
        }
    });

    it('九种纯色使用离散 OKLCH 亮/暗配对与纯色回退，六种场景全部达标且浅色不混黑', async () => {
        const css = await sharedCss();
        const {base, supports} = topLevelRules(css);
        expect(ruleBody(base, '.fluent-read-bilingual-content')).toContain('--fluent-read-translation-inherited-color: currentColor;');
        const relativeBlock = supports.find(block => block.body.includes('.fluent-display-text-green'));
        expect(relativeBlock, '缺少九种纯色的相对色 @supports 块').toBeDefined();
        expect(relativeBlock!.condition).toContain('oklch(from currentColor');
        expect(relativeBlock!.condition).not.toContain('var(');

        const solids = TRANSLATION_STYLE_PRESETS.filter(({value}) => value >= 49 && value <= 57);
        expect(solids.map(({value}) => value)).toEqual([49, 50, 51, 52, 53, 54, 55, 56, 57]);
        const lightOutputs = new Set<string>();
        const darkOutputs = new Set<string>();

        for (const preset of solids) {
            const pair = expectedSolidPairs[preset.value];
            const selector = `.fluent-read-bilingual-content.${preset.className}`;
            const fallbackBody = ruleBody(base, selector);
            const fallbackMatch = /color:\s*(#[\da-f]{6})\s*;/iu.exec(fallbackBody);
            expect(fallbackMatch, `${preset.label} 应提供纯色回退`).not.toBeNull();
            expect(fallbackMatch![1].toLowerCase()).toBe(pair.light);
            expect(fallbackBody).not.toContain('color-mix(');
            for (const scenario of lightScenarios) {
                expect(contrast(rgb(pair.light), rgb(scenario.background)), `${preset.label} 回退 / ${scenario.name}`).toBeGreaterThanOrEqual(4.8);
            }

            const oklchBody = ruleBody(relativeBlock!.body, selector);
            const calls = extractOklchCalls(oklchBody);
            expect(calls, preset.label).toHaveLength(1);
            const lightColor = evalOklchCall(calls[0], srgbToOklch(rgb('#1f2328'))[0], `${preset.label} 亮`);
            const darkColor = evalOklchCall(calls[0], srgbToOklch(rgb('#e8eaed'))[0], `${preset.label} 暗`);
            expect(lightColor.alpha, `${preset.label} 亮色不透明`).toBe(1);
            expect(darkColor.alpha, `${preset.label} 暗色不透明`).toBe(1);
            expect(hexDistance(toHex(lightColor.rgb), pair.light), `${preset.label} 亮色对齐`).toBeLessThanOrEqual(1);
            expect(hexDistance(toHex(darkColor.rgb), pair.dark), `${preset.label} 暗色对齐`).toBeLessThanOrEqual(1);
            lightOutputs.add(toHex(lightColor.rgb));
            darkOutputs.add(toHex(darkColor.rgb));

            for (const scenario of scenarios) {
                const evaluated = evalOklchCall(calls[0], srgbToOklch(rgb(scenario.parent))[0], `${preset.label} / ${scenario.name}`);
                expect(evaluated.alpha).toBe(1);
                // 亮色不混入父级黑色、暗色不混入父级文字：同一极性下跨 3 种背景输出完全一致。
                expect(evaluated.rgb).toEqual(scenario.dark ? darkColor.rgb : lightColor.rgb);
                const cr = contrast(evaluated.rgb, rgb(scenario.background));
                expect(cr, `${preset.label} / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
                if (!scenario.dark) expect(cr, `${preset.label} / ${scenario.name}`).toBeGreaterThanOrEqual(4.8);
                else if (scenario.background === '#111318') expect(cr, `${preset.label} / ${scenario.name}`).toBeGreaterThanOrEqual(7.0);
                else expect(cr, `${preset.label} / ${scenario.name}`).toBeGreaterThanOrEqual(5.5);
            }
            // 半透明浅前景仍输出不透明暗底配对色。
            const translucent = evalOklchCall(calls[0], srgbToOklch([240 / 255, 240 / 255, 240 / 255])[0], `${preset.label} 半透明`);
            expect(translucent.alpha).toBe(1);
            expect(translucent.rgb).toEqual(darkColor.rgb);
        }
        expect(lightOutputs.size).toBe(9);
        expect(darkOutputs.size).toBe(9);
    });

    it('渐变文字的 color-mix 回退与离散 OKLCH 主规则在全停靠点与插值段均达到 4.5', async () => {
        const {supports} = topLevelRules(await sharedCss());
        const fallbackBlock = supports.find(block => block.condition.includes('color-mix(') && block.body.includes('.fluent-display-gradient-text'));
        const oklchBlock = supports.find(block => block.condition.includes('oklch(from currentColor') && block.body.includes('.fluent-display-gradient-text'));
        expect(fallbackBlock).toBeDefined();
        expect(oklchBlock).toBeDefined();

        const fallbackBody = ruleBody(fallbackBlock!.body, '.fluent-display-gradient-text');
        const mixStops = colorMixStops(fallbackBody);
        expect(mixStops).toHaveLength(3);
        expect(mixStops.map(({weight}) => weight)).toEqual([0.6, 0.6, 0.6]);
        expect(fallbackBody).toContain('-webkit-text-fill-color: transparent;');
        for (const scenario of scenarios) {
            const colors = mixStops.map(({base, weight}) => mix(base, rgb(scenario.parent), weight));
            const minimum = Math.min(...gradientSamples(colors).map(color => contrast(color, rgb(scenario.background))));
            expect(minimum, `渐变文字回退 / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
        }

        const oklchBody = ruleBody(oklchBlock!.body, '.fluent-display-gradient-text');
        const calls = extractOklchCalls(oklchBody);
        expect(calls).toHaveLength(3);
        expect(oklchBody).toMatch(/(?:-webkit-)?background-clip:\s*text/u);
        expect(oklchBody).toContain('-webkit-text-fill-color: transparent;');
        for (const scenario of scenarios) {
            const colors = calls.map(call => {
                const evaluated = evalOklchCall(call, srgbToOklch(rgb(scenario.parent))[0], `渐变文字 / ${scenario.name}`);
                expect(evaluated.alpha).toBe(1);
                return evaluated.rgb;
            });
            const minimum = Math.min(...gradientSamples(colors).map(color => contrast(color, rgb(scenario.background))));
            expect(minimum, `渐变文字 OKLCH / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('霓虹微光与彩虹荧光保留可读文字并在六种场景合成后均达到 4.5', async () => {
        const {base, supports} = topLevelRules(await sharedCss());
        expect(ruleBody(base, '.fluent-read-bilingual-content')).toMatch(/^\s*color:\s*inherit\s*;/mu);
        const foregroundOverride = /(?:^|;)\s*(?:color|-webkit-text-fill-color|opacity|filter)\s*:/u;

        const neonFallback = ruleBody(base, '.fluent-display-neon');
        expect(neonFallback).not.toMatch(foregroundOverride);
        const fallbackShadows = [...neonFallback.matchAll(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(0?\.\d+|1)\s*\)/gu)]
            .map(match => ({color: match.slice(1, 4).map(channel => Number(channel) / 255), alpha: Number(match[4])}));
        expect(fallbackShadows).toHaveLength(2);
        for (const scenario of lightScenarios) {
            for (const shadow of fallbackShadows) {
                const composited = mix(shadow.color, rgb(scenario.background), shadow.alpha);
                expect(contrast(rgb(scenario.parent), composited), `霓虹回退 / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
            }
        }

        const alphaBlock = supports.find(block => block.body.includes('.fluent-display-neon'));
        expect(alphaBlock).toBeDefined();
        const neonBody = ruleBody(alphaBlock!.body, '.fluent-display-neon');
        expect(neonBody).not.toMatch(foregroundOverride);
        const neonCalls = extractOklchCalls(neonBody);
        expect(neonCalls).toHaveLength(2);
        for (const scenario of scenarios) {
            for (const call of neonCalls) {
                const evaluated = evalOklchCall(call, srgbToOklch(rgb(scenario.parent))[0], `霓虹 OKLCH / ${scenario.name}`);
                const composited = mix(evaluated.rgb, rgb(scenario.background), evaluated.alpha);
                expect(contrast(rgb(scenario.parent), composited), `霓虹 OKLCH / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
            }
        }

        const marker = ruleBody(base, '.fluent-display-rainbow-marker');
        const inlineMarker = ruleBody(base, '.fluent-display-rainbow-marker > .fluent-read-translation-text');
        for (const body of [marker, inlineMarker]) expect(body).not.toMatch(foregroundOverride);
        expect(marker).toContain('background: transparent;');
        const stops = [...inlineMarker.matchAll(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(0?\.\d+|1)\s*\)/gu)]
            .map(match => ({color: match.slice(1, 4).map(channel => Number(channel) / 255), alpha: Number(match[4])}));
        expect(stops).toHaveLength(5);
        expect(stops.map(({alpha}) => alpha)).toEqual([0.22, 0.22, 0.22, 0.22, 0.22]);
        for (const scenario of scenarios) {
            const foreground = rgb(scenario.parent), background = rgb(scenario.background);
            const backgrounds = stops.map(({color, alpha}) => mix(color, background, alpha));
            const minimum = Math.min(...gradientSamples(backgrounds).map(color => contrast(foreground, color)));
            expect(minimum, `彩虹荧光 / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
        }
        // 非纸面预设链接色跟随当前正文并保留下划线，避免宿主亮暗切换或局部混排时保留失配骨架蓝。
        const linkInheritMatch = /([^{}]*\.fluent-display-text-green a[^{}]*)\{([^}]*)\}/u.exec(base);
        expect(linkInheritMatch, '缺少非纸面预设链接继承规则').not.toBeNull();
        const linkSelectors = linkInheritMatch![1];
        const linkBody = linkInheritMatch![2];
        expect(linkBody).toContain('color: inherit !important;');
        expect(linkBody).toContain('text-decoration: underline;');
        for (const cls of [
            'fluent-display-text-green', 'fluent-display-text-blue', 'fluent-display-text-purple',
            'fluent-display-text-orange', 'fluent-display-text-teal', 'fluent-display-text-brand',
            'fluent-display-text-berry', 'fluent-display-text-gold', 'fluent-display-text-graphite',
            'fluent-display-text-shadow', 'fluent-display-learning-mode', 'fluent-display-marker',
            'fluent-display-lightyellow', 'fluent-display-lightblue', 'fluent-display-lightgray',
            'fluent-display-border', 'fluent-display-clean', 'fluent-display-dashed-border',
            'fluent-display-thick-underline', 'fluent-display-neon', 'fluent-display-rainbow-marker',
        ]) {
            expect(linkSelectors, `${cls} 应声明链接继承`).toContain(`.${cls} a`);
        }
        const gradientLinkBody = ruleBody(base, '.fluent-display-gradient-text a');
        expect(gradientLinkBody).toContain('color: inherit !important;');
        expect(gradientLinkBody).toContain('-webkit-text-fill-color: var(--fluent-read-translation-inherited-color) !important;');
        expect(gradientLinkBody).toContain('text-decoration: underline;');
    });

    it('修复的 text/line/mark/card 规则在六种场景与变量覆盖下保持清晰且无直接 currentColor 混色', async () => {
        const {base, supports} = topLevelRules(await sharedCss());
        // 规则声明内禁止 color-mix(..., currentColor ...)（排除 @supports 条件字面量）。
        expect(base).not.toMatch(/color-mix\([^;]*\bcurrentColor\b/iu);
        for (const block of supports) expect(block.body).not.toMatch(/color-mix\([^;]*\bcurrentColor\b/iu);

        // 3 立体阴影
        expect(ruleBody(base, '.fluent-display-text-shadow')).toContain('rgba(0, 0, 0, 0.18)');
        const alphaBlock = supports.find(block => block.body.includes('.fluent-display-learning-mode > .fluent-read-translation-text'));
        expect(alphaBlock).toBeDefined();
        expect(extractOklchCalls(ruleBody(alphaBlock!.body, '.fluent-display-text-shadow'))).toHaveLength(1);

        // 19 简约底线 / 17 轻巧边框 / 27 虚线边框 / 33 粗底划线 / 34 / 35
        const clean = ruleBody(base, '.fluent-display-clean');
        expect(clean).toContain('#94a3b8');
        expect(clean).not.toContain('#e4e7ed');
        expect(clean).toContain('color-mix(in srgb, var(--fluent-read-translation-inherited-color) 35%, transparent)');
        expect(ruleBody(base, '.fluent-display-border')).toContain('padding: 4px 10px;');
        expect(ruleBody(base, '.fluent-display-dashed-border')).toContain('padding: 5px 10px;');

        const thick = ruleBody(base, '.fluent-display-thick-underline');
        expect(thick).toContain('text-decoration-thickness: 0.28em;');
        expect(thick).toContain('text-underline-offset: -0.12em;');
        expect(thick).toContain('rgba(64, 158, 255, 0.35)');
        const thickCalls = extractOklchCalls(ruleBody(alphaBlock!.body, '.fluent-display-thick-underline'));
        expect(thickCalls).toHaveLength(1);
        for (const scenario of scenarios) {
            const evaluated = evalOklchCall(thickCalls[0], srgbToOklch(rgb(scenario.parent))[0], `粗底划线 / ${scenario.name}`);
            const composited = mix(evaluated.rgb, rgb(scenario.background), evaluated.alpha);
            expect(contrast(rgb(scenario.parent), composited), `粗底划线 / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(ruleBody(base, '.fluent-display-top-divider')).toContain('var(--fluent-read-translation-inherited-color)');
        expect(ruleBody(base, '.fluent-display-arrow-guide::before')).toContain('var(--fluent-read-translation-inherited-color)');

        // 10 学习标记 / 11 荧光标记 / 13 温暖黄底 / 14 清新蓝底 / 15 素雅灰底 / 37 / 38
        for (const selector of ['.fluent-display-learning-mode > .fluent-read-translation-text', '.fluent-display-marker > .fluent-read-translation-text']) {
            expect(ruleBody(base, selector)).toContain('rgba(255, 214, 75, 0.38)');
            const calls = extractOklchCalls(ruleBody(alphaBlock!.body, selector));
            expect(calls).toHaveLength(1);
            for (const scenario of scenarios) {
                const evaluated = evalOklchCall(calls[0], srgbToOklch(rgb(scenario.parent))[0], `${selector} / ${scenario.name}`);
                const composited = mix(evaluated.rgb, rgb(scenario.background), evaluated.alpha);
                expect(contrast(rgb(scenario.parent), composited), `${selector} / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
            }
        }
        for (const selector of ['.fluent-display-lightyellow', '.fluent-display-lightblue', '.fluent-display-lightgray']) {
            const body = ruleBody(base, selector);
            expect(body, selector).toContain('padding: 4px 10px;');
            expect(body, selector).toContain('border-radius: 6px;');
        }
        expect(ruleBody(base, '.fluent-display-lightyellow')).toContain('rgba(255, 235, 59, 0.24)');
        const yellowCalls = extractOklchCalls(ruleBody(alphaBlock!.body, '.fluent-display-lightyellow'));
        expect(yellowCalls).toHaveLength(1);
        for (const scenario of scenarios) {
            const evaluated = evalOklchCall(yellowCalls[0], srgbToOklch(rgb(scenario.parent))[0], `温暖黄底 / ${scenario.name}`);
            const composited = mix(evaluated.rgb, rgb(scenario.background), evaluated.alpha);
            expect(contrast(rgb(scenario.parent), composited), `温暖黄底 / ${scenario.name}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(ruleBody(base, '.fluent-display-lightblue')).toContain('rgba(64, 158, 255, 0.12)');
        expect(ruleBody(base, '.fluent-display-lightgray')).toContain('color-mix(in srgb, var(--fluent-read-translation-inherited-color) 8%, transparent)');
        expect(ruleBody(base, '.fluent-display-adaptive-tint')).toContain('var(--fluent-read-translation-inherited-color)');
        expect(ruleBody(base, '.fluent-display-line-pill > .fluent-read-translation-text')).toContain('var(--fluent-read-translation-inherited-color)');

        // 61 折角卡片 / 63 叠层卡片
        expect(ruleBody(base, '.fluent-display-card-folded')).toContain('border: 1px solid var(--fluent-read-translation-line, var(--fluent-read-preset-edge, #efd692));');
        const stackedShadow = ruleBody(base, '.fluent-display-card-stacked');
        expect(stackedShadow).toContain('var(--fluent-read-translation-surface, var(--fluent-read-preset-paper, #fffaf2))');
        expect(stackedShadow).toContain('var(--fluent-read-translation-surface-deep, var(--fluent-read-preset-paper-deep, #fff3e3))');
        expect(stackedShadow).toContain('var(--fluent-read-translation-line, var(--fluent-read-preset-edge, #e8c5a0))');
        expect(stackedShadow).toContain('var(--fluent-read-translation-line, var(--fluent-read-preset-edge, #ecd3b7))');
    });
});
