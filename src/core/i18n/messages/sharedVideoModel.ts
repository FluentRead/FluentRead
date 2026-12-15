/**
 * @file src/core/i18n/messages/sharedVideoModel.ts
 * 文件职责：提供扩展设置中本地视频 Whisper 模型跨浏览器共享目录在八种界面语言下的权威静态文案与运行期错误旧文案映射。
 * 主要内容：聚合 shared-video-model 目录下的八语 JSON 资源，导出简体中文常量、按 UiLanguage 索引的语义键映射与非简体中文的 legacy 运行期错误文案映射。
 * 模块边界：仅封装静态界面与运行期错误文案常量，不读取用户配置、不访问目录句柄或模型缓存，并在构建油猴词典时按能力裁剪排除。
 */

import type {UiLanguage} from '../types';
import chinese from './shared-video-model/zh-CN.json';
import traditionalChinese from './shared-video-model/zh-TW.json';
import english from './shared-video-model/en-US.json';
import japanese from './shared-video-model/ja-JP.json';
import korean from './shared-video-model/ko-KR.json';
import french from './shared-video-model/fr-FR.json';
import russian from './shared-video-model/ru-RU.json';
import spanish from './shared-video-model/es-ES.json';

export type SharedVideoModelMessageKey = keyof typeof chinese.messages;
export type SharedVideoModelLegacyKey = keyof typeof english.legacy;

export const sharedVideoModelChineseMessages = chinese.messages;

export const sharedVideoModelMessages: Readonly<Record<UiLanguage, Readonly<Record<SharedVideoModelMessageKey, string>>>> = {
    'zh-CN': chinese.messages,
    'zh-TW': traditionalChinese.messages,
    'en-US': english.messages,
    'ja-JP': japanese.messages,
    'ko-KR': korean.messages,
    'fr-FR': french.messages,
    'ru-RU': russian.messages,
    'es-ES': spanish.messages,
};

export const sharedVideoModelLegacyText: Readonly<Record<Exclude<UiLanguage, 'zh-CN'>, Readonly<Record<SharedVideoModelLegacyKey, string>>>> = {
    'zh-TW': traditionalChinese.legacy,
    'en-US': english.legacy,
    'ja-JP': japanese.legacy,
    'ko-KR': korean.legacy,
    'fr-FR': french.legacy,
    'ru-RU': russian.legacy,
    'es-ES': spanish.legacy,
};
