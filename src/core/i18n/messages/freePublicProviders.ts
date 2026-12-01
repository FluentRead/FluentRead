/**
 * @file src/core/i18n/messages/freePublicProviders.ts
 * 文件职责：提供新增官方免密钥翻译节点（360 翻译、Wikimedia MinT 等）名称与端点说明的八语言静态目录。
 * 主要内容：聚合 free-public-providers 目录下的简体中文、繁体中文与其余六语 JSON 文案资源，分别导出简体中文常量与按 UiLanguage 索引的只读映射对象。
 * 模块边界：仅封装静态界面文案常量，不包含翻译网络请求、端点权限配置或调度权重逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './free-public-providers/zh-CN.json';
import traditionalChinese from './free-public-providers/zh-TW.json';
import english from './free-public-providers/en-US.json';
import japanese from './free-public-providers/ja-JP.json';
import korean from './free-public-providers/ko-KR.json';
import french from './free-public-providers/fr-FR.json';
import russian from './free-public-providers/ru-RU.json';
import spanish from './free-public-providers/es-ES.json';

export const freePublicProvidersChineseMessages = chinese;
export const freePublicProvidersMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
