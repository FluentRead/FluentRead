/**
 * @file tests/selectDropdownLayout.test.ts
 * 文件职责：守护全仓库下拉选择器的宽度收缩塌陷、弹出层最小宽度、换行策略与陈旧选择器清理契约。
 * 主要内容：静态验证 MangaSettings、SmartRoutingSettings、SettingsItem、UiSelect、UiSelectLite、stats-primitives、image-ocr-settings、VideoSubtitleAppearanceSettings、document-page 与 popup.css 的关键布局规则。
 * 模块边界：仅读取源码做结构性回归断言，不挂载浏览器或调用运行时配置。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('select dropdown layout and collapse guards', () => {
  it('stretches MangaSettings and SmartRoutingSettings select wrappers to fill control column', () => {
    const manga = read('src/features/image-translation/ui/MangaSettings.vue');
    expect(manga).toMatch(/\.manga-engine-control\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);[^}]*justify-items:\s*stretch;[^}]*width:\s*100%;/s);

    const smartRouting = read('src/features/settings/ui/services/SmartRoutingSettings.vue');
    expect(smartRouting).toMatch(/\.smart-routing-service-field\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
  });

  it('guards single-select wrappers inside SettingsItem without matching multi-control rows', () => {
    const settingsItem = read('src/features/settings/ui/components/SettingsItem.vue');
    expect(settingsItem).toContain('div:has(> .el-select:only-child)');
    expect(settingsItem).toContain('div:has(> .el-select + :is(p, small, [role="alert"], [role="status"]):last-child)');
    expect(settingsItem).not.toContain('div:has(> .el-select + button)');
  });

  it('enforces safe popper min-widths and break-word wrapping in UiSelect and UiSelectLite', () => {
    const uiSelect = read('src/ui/components/UiSelect.vue');
    expect(uiSelect).toContain("(!menuOpen || !filterable)");
    expect(uiSelect).toContain('.fluentread-select-popper .el-select-dropdown { min-width: min(160px, calc(100vw - 26px)); max-width: calc(100vw - 26px); border-radius: inherit; }');
    expect(uiSelect).toContain('.fluentread-select-popper--compact .el-select-dropdown { min-width: 0; }');
    expect(uiSelect).toContain('.fluentread-select-popper--searchable .el-select-dropdown { min-width: min(220px, calc(100vw - 26px)); }');
    expect(uiSelect).toContain('.fluentread-select-popper--language .el-select-dropdown { min-width: min(360px, calc(100vw - 26px)); }');
    expect(uiSelect).not.toContain('overflow-wrap: anywhere;');
    expect(uiSelect).toContain('overflow-wrap: break-word;');

    const uiSelectLite = read('src/ui/components/UiSelectLite.vue');
    expect(uiSelectLite).not.toContain('overflow-wrap: anywhere;');
    expect(uiSelectLite).toContain('overflow-wrap: break-word;');
  });

  it('fixes narrow select layout rules across stats, OCR, subtitle appearance, document workspace, and popup', () => {
    const statsCss = read('src/ui/components/stats/stats-primitives.css');
    expect(statsCss).toMatch(/\.fr-stats-select-shell\s*\{[^}]*width:\s*clamp\(188px,\s*19vw,\s*232px\);/s);
    expect(statsCss).toMatch(/\.fr-stats-log-filter\s*\{[^}]*min-width:\s*148px;[^}]*width:\s*auto;/s);

    const modelLog = read('src/features/model-usage/ui/ModelRequestLog.vue');
    expect(modelLog).toContain('popper-class="fluentread-select-popper--compact"');
    const translationLog = read('src/features/translation-stats/ui/TranslationRequestLog.vue');
    expect(translationLog).toContain('popper-class="fluentread-select-popper--compact"');

    const ocrCss = read('src/features/image-translation/ui/image-ocr-settings.css');
    expect(ocrCss).toMatch(/\.image-ocr-source\s*\{[^}]*flex-wrap:\s*wrap;[^}]*min-width:\s*0;/s);
    expect(ocrCss).not.toMatch(/\.image-ocr-source\s*\{[^}]*flex-shrink:\s*0;/s);

    const subtitle = read('src/features/settings/ui/VideoSubtitleAppearanceSettings.vue');
    expect(subtitle).toContain('.subtitle-inline-field > span { flex: none; white-space: nowrap; }');
    expect(subtitle).toMatch(/\.subtitle-outline-style\s*\{[^}]*min-width:\s*0;/s);

    const docCss = read('src/app/document-translation/document-page.css');
    expect(docCss).toMatch(/\.batch-output\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*108px;/s);
    expect(docCss).toMatch(/\.delimited-column-picker\s*\{[^}]*width:\s*min\(160px,\s*100%\);/s);

    const popupCss = read('src/app/popup/popup.css');
    expect(popupCss).not.toContain('.popup-language-select .el-select__wrapper');
    expect(popupCss).not.toContain('.popup-language-select :is(.el-select__input');
    expect(popupCss).toContain('.popup-language-select.fr-select-lite__trigger');
    expect(popupCss).toContain('.fluentread-popup-language-popper .fr-select-lite__option');
  });
});
