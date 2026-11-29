/**
 * @file src/core/i18n/messages/modelThinking.ts
 * 文件职责：提供模型深度思考档位与能力提示的八语言静态文案目录。
 * 主要内容：聚合 model-thinking 目录下的简体中文、繁体中文与六语 JSON 资源，导出简体中文常量与按界面语言索引的只读映射。
 * 模块边界：纯静态界面文案资源封装，不判断模型能力、不读取配置也不执行网络请求。
 */
import type {UiLanguage} from '../types';
import chinese from './model-thinking/zh-CN.json';
import traditionalChinese from './model-thinking/zh-TW.json';
import english from './model-thinking/en-US.json';
import japanese from './model-thinking/ja-JP.json';
import korean from './model-thinking/ko-KR.json';
import french from './model-thinking/fr-FR.json';
import russian from './model-thinking/ru-RU.json';
import spanish from './model-thinking/es-ES.json';

export const modelThinkingChineseMessages = chinese;
export const modelThinkingMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
