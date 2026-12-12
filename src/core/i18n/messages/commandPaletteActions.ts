/**
 * @file src/core/i18n/messages/commandPaletteActions.ts
 * 文件职责：提供全局命令面板新增高频动作（服务切换、目标语言切换、站点规则、清缓存、翻译中心与术语库直达及子选择模式）的八语言静态目录。
 * 主要内容：统一维护 command-palette-actions 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './command-palette-actions/zh-CN.json';
import traditionalChinese from './command-palette-actions/zh-TW.json';
import english from './command-palette-actions/en-US.json';
import japanese from './command-palette-actions/ja-JP.json';
import korean from './command-palette-actions/ko-KR.json';
import french from './command-palette-actions/fr-FR.json';
import russian from './command-palette-actions/ru-RU.json';
import spanish from './command-palette-actions/es-ES.json';

export type CommandPaletteActionsMessageKey = keyof typeof chinese;
export const commandPaletteActionsChineseMessages = chinese;
export const commandPaletteActionsMessages: Readonly<Record<UiLanguage, Readonly<Record<CommandPaletteActionsMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
