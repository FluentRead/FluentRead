/**
 * @file src/core/i18n/messages/siteDiagnostic.ts
 * 文件职责：提供「站点适配脱敏诊断快照」（site-diagnostic）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 site-diagnostic 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './site-diagnostic/zh-CN.json';
import traditionalChinese from './site-diagnostic/zh-TW.json';
import english from './site-diagnostic/en-US.json';
import japanese from './site-diagnostic/ja-JP.json';
import korean from './site-diagnostic/ko-KR.json';
import french from './site-diagnostic/fr-FR.json';
import russian from './site-diagnostic/ru-RU.json';
import spanish from './site-diagnostic/es-ES.json';
export type SiteDiagnosticMessageKey = keyof typeof chinese;
export const siteDiagnosticChineseMessages = chinese;
export const siteDiagnosticMessages: Readonly<Record<UiLanguage, Readonly<Record<SiteDiagnosticMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
