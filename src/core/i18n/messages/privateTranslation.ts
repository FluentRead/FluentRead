/**
 * @file src/core/i18n/messages/privateTranslation.ts
 * 文件职责：提供无痕专用翻译设置的八语文案，向用户说明连接选择、失败时不回退、缓存与适用范围。
 * 主要内容：从 private-translation 目录聚合八份 JSON，以简体中文键集逐语核对；设置视图仍通过共享的界面语言状态和资源加载边界取词。
 * 模块边界：本模块仅定义静态界面文案，不含服务、凭据或用户配置，不推断浏览器隐私身份，也不加载在线模型或发起网络请求。
 */
import type {UiLanguage} from '../types';
import chinese from './private-translation/zh-CN.json';
import traditionalChinese from './private-translation/zh-TW.json';
import english from './private-translation/en-US.json';
import japanese from './private-translation/ja-JP.json';
import korean from './private-translation/ko-KR.json';
import french from './private-translation/fr-FR.json';
import russian from './private-translation/ru-RU.json';
import spanish from './private-translation/es-ES.json';

export const privateTranslationChineseMessages = chinese;
export const privateTranslationMessages = {
    'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese,
    'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish,
} satisfies Record<UiLanguage, typeof chinese>;
