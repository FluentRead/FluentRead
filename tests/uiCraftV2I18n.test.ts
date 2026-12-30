import { describe, expect, it } from 'vitest';
import { evolutionFeaturesMessages } from '@/src/core/i18n/messages/evolutionFeatures';
import { uiCraftV2ChineseMessages, uiCraftV2Messages } from '@/src/core/i18n/messages/uiCraftV2';
import type { UiLanguage } from '@/src/core/i18n/types';

const LOCALES: UiLanguage[] = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'];

const REQUIRED_KEYS = [
  'uiCraft.theme.switchToDark',
  'uiCraft.theme.switchToLight',
  'uiCraft.theme.autoBadge',
  'uiCraft.theme.resetAutoHint',
  'uiCraft.optionsPalette.triggerHint',
  'uiCraft.optionsPalette.title',
  'uiCraft.optionsPalette.placeholder',
  'uiCraft.optionsPalette.empty',
  'uiCraft.optionsPalette.groupQuickActions',
  'uiCraft.optionsPalette.groupSettings',
  'uiCraft.optionsPalette.groupRecent',
  'uiCraft.optionsPalette.actionToggleTheme',
  'uiCraft.optionsPalette.actionModifiedSettings',
  'uiCraft.optionsPalette.actionOpenDocument',
  'uiCraft.optionsPalette.footerNavigate',
  'uiCraft.optionsPalette.footerSelect',
  'uiCraft.optionsPalette.footerClose',
  'uiCraft.optionsPalette.footerBack',
  'uiCraft.dropzone.dragAccept',
  'uiCraft.dropzone.dragReject',
  'uiCraft.dropzone.browseButton',
  'uiCraft.dropzone.backupHint',
  'uiCraft.dropzone.unsupportedType',
  'uiCraft.stats.chartModeBar',
  'uiCraft.stats.chartModeArea',
  'uiCraft.stats.chartModeToggleAria',
  'uiCraft.stats.donutTotal',
  'uiCraft.stats.serviceShareTitle',
  'uiCraft.stats.serviceShareAria',
  'uiCraft.shareCard.themeFlexoki',
] as const;

describe('src/core/i18n/messages/uiCraftV2', () => {
  it('provides exact key parity and non-empty localized copy across all 8 locales', () => {
    const baseKeys = Object.keys(uiCraftV2ChineseMessages).sort();
    expect(baseKeys).toEqual([...REQUIRED_KEYS].sort());

    for (const locale of LOCALES) {
      const bundle = uiCraftV2Messages[locale];
      expect(Object.keys(bundle).sort(), `key mismatch in ${locale}`).toEqual(baseKeys);
      for (const key of REQUIRED_KEYS) {
        expect(bundle[key].trim().length, `empty value for ${locale}:${key}`).toBeGreaterThan(0);
        expect(evolutionFeaturesMessages[locale][key]).toBe(bundle[key]);
      }
      if (locale !== 'en-US') {
        expect(bundle['uiCraft.dropzone.browseButton'], `untranslated browseButton in ${locale}`).not.toBe(
          uiCraftV2Messages['en-US']['uiCraft.dropzone.browseButton'],
        );
        expect(bundle['uiCraft.optionsPalette.title'], `untranslated title in ${locale}`).not.toBe(
          uiCraftV2Messages['en-US']['uiCraft.optionsPalette.title'],
        );
      }
    }
  });
});
