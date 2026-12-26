/**
 * @file src/core/i18n/messages/videoAsrTurbo.ts
 * 文件职责：提供本地视频极速语音识别模型（SenseVoice Small）在八种界面语言下的模块化静态文案与展示注册表旧文案映射。
 * 主要内容：聚合 video-asr-turbo 目录下八套语言 JSON（{messages, legacy}），导出 VideoAsrTurboMessageKey、VideoAsrTurboLegacyKey、videoAsrTurboChineseMessages、强类型 videoAsrTurboMessages 与非简中 videoAsrTurboLegacyText 映射表，供各语言主目录统一展开，覆盖模型名称、语言支持与回退说明、许可证署名及配置差异/模型目录中文展示名映射。
 * 模块边界：仅封装静态国际化文本与类型约束，不读取用户配置、不下载模型、不执行语音识别或操作 DOM。
 */
import type {UiLanguage} from '../types';
import chinese from './video-asr-turbo/zh-CN.json';
import traditionalChinese from './video-asr-turbo/zh-TW.json';
import english from './video-asr-turbo/en-US.json';
import japanese from './video-asr-turbo/ja-JP.json';
import korean from './video-asr-turbo/ko-KR.json';
import french from './video-asr-turbo/fr-FR.json';
import russian from './video-asr-turbo/ru-RU.json';
import spanish from './video-asr-turbo/es-ES.json';

export type VideoAsrTurboMessageKey = keyof typeof chinese.messages;
export type VideoAsrTurboLegacyKey = keyof typeof english.legacy;

export const videoAsrTurboChineseMessages = chinese.messages;

export const videoAsrTurboMessages: Readonly<Record<UiLanguage, Readonly<Record<VideoAsrTurboMessageKey, string>>>> = {
    'zh-CN': chinese.messages,
    'zh-TW': traditionalChinese.messages,
    'en-US': english.messages,
    'ja-JP': japanese.messages,
    'ko-KR': korean.messages,
    'fr-FR': french.messages,
    'ru-RU': russian.messages,
    'es-ES': spanish.messages,
};

export const videoAsrTurboLegacyText: Readonly<Record<Exclude<UiLanguage, 'zh-CN'>, Readonly<Record<VideoAsrTurboLegacyKey, string>>>> = {
    'zh-TW': traditionalChinese.legacy,
    'en-US': english.legacy,
    'ja-JP': japanese.legacy,
    'ko-KR': korean.legacy,
    'fr-FR': french.legacy,
    'ru-RU': russian.legacy,
    'es-ES': spanish.legacy,
};
