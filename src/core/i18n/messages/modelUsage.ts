/**
 * @file src/core/i18n/messages/modelUsage.ts
 * 文件职责：封装模型用量面板的八语言模块化 JSON 界面文案，使模型用量界面彻底告别硬编码中文并按语言目录按需加载。
 * 主要内容：静态导入 model-usage 目录下的简体中文、繁体中文、英文、日文、韩文、法文、俄文与西班牙文八份 JSON 资源，导出中文默认目录与 UiLanguage 只读映射。
 * 模块边界：仅提供静态模型用量文案数据，不读取配置或浏览器存储，也不包含 Token 格式化与聚合计算逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './model-usage/zh-CN.json';
import traditionalChinese from './model-usage/zh-TW.json';
import english from './model-usage/en-US.json';
import japanese from './model-usage/ja-JP.json';
import korean from './model-usage/ko-KR.json';
import french from './model-usage/fr-FR.json';
import russian from './model-usage/ru-RU.json';
import spanish from './model-usage/es-ES.json';

export type ModelUsageMessageKey = keyof typeof chinese;
export const modelUsageChineseMessages: Readonly<Record<ModelUsageMessageKey, string>> = chinese;
export const modelUsageMessages: Readonly<Record<UiLanguage, Readonly<Record<ModelUsageMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
