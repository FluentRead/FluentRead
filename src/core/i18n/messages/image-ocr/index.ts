/**
 * @file src/core/i18n/messages/image-ocr/index.ts
 * 文件职责：聚合图片 OCR 设置页的新增模块化多语言文案（8 种官方界面语言），避免改动遗留单体语言表并消除并行分支冲突。
 * 主要内容：导出 IMAGE_OCR_I18N_MESSAGES 字典与 translateImageOcrMessage(language, key) 查询函数，自动归一化界面语言并回退到简体中文。
 * 模块边界：纯静态 JSON 导入与查表函数，无副作用、不依赖 Vue 或浏览器扩展运行时。
 */
import {normalizeUiLanguage} from '../../language';
import type {UiLanguage} from '../../types';
import zhCN from './zh-CN.json';
import zhTW from './zh-TW.json';
import enUS from './en-US.json';
import esES from './es-ES.json';
import frFR from './fr-FR.json';
import jaJP from './ja-JP.json';
import koKR from './ko-KR.json';
import ruRU from './ru-RU.json';

export type ImageOcrMessageKey = keyof typeof zhCN;

export const IMAGE_OCR_I18N_MESSAGES: Readonly<Record<UiLanguage, Readonly<Record<ImageOcrMessageKey, string>>>> = {
    'zh-CN': zhCN,
    'zh-TW': zhTW,
    'en-US': enUS,
    'es-ES': esES,
    'fr-FR': frFR,
    'ja-JP': jaJP,
    'ko-KR': koKR,
    'ru-RU': ruRU,
};

/** 按当前界面语言返回图片 OCR 设置文案，未知语言代码自动归一化并回退简体中文。 */
export function translateImageOcrMessage(language: string | undefined, key: ImageOcrMessageKey): string {
    const normalized = normalizeUiLanguage(language);
    return IMAGE_OCR_I18N_MESSAGES[normalized][key];
}
