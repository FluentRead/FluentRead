/**
 * @file src/app/document-translation/model/documentAppearance.ts
 * 文件职责：负责文档阅读器双语版式、阅读主题与字体偏好的本地存储读写与安全回退校验。
 * 主要内容：导出 APPEARANCE_STORAGE_KEY、DocumentAppearance 接口、readSavedAppearance 与 writeSavedAppearance，在存储不可用或数据损坏时自动回退至默认值。
 * 模块边界：仅封装 localStorage 外观偏好序列化，不修改 DOM class 或订阅系统主题媒体查询。
 */
import type {
  DocumentBilingualLayout,
  DocumentReadingFontFamily,
  DocumentReadingTheme,
} from '@/src/app/document-translation';

export const APPEARANCE_STORAGE_KEY = 'fluentread.documentReader.appearance';

export interface DocumentAppearance {
  bilingualLayout: DocumentBilingualLayout;
  readingTheme: DocumentReadingTheme;
  fontFamily: DocumentReadingFontFamily;
}

export function readSavedAppearance(): DocumentAppearance {
  try {
    const raw = globalThis.localStorage?.getItem(APPEARANCE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const bilingualLayout: DocumentBilingualLayout = parsed.bilingualLayout === 'stacked' ? 'stacked' : 'split';
      const readingTheme: DocumentReadingTheme =
        parsed.readingTheme === 'light'
        || parsed.readingTheme === 'sepia'
        || parsed.readingTheme === 'green'
        || parsed.readingTheme === 'dark'
          ? parsed.readingTheme
          : 'auto';
      const fontFamily: DocumentReadingFontFamily = parsed.fontFamily === 'serif' ? 'serif' : 'sans';
      return {bilingualLayout, readingTheme, fontFamily};
    }
  } catch { /* 无法读取本地外观偏好时沿用默认值。 */ }
  return {bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'};
}

export function writeSavedAppearance(appearance: DocumentAppearance): void {
  try {
    globalThis.localStorage?.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(appearance));
  } catch { /* 存储不可用时仅保留当前会话外观。 */ }
}
