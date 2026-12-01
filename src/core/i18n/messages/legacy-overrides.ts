/**
 * @file src/core/i18n/messages/legacy-overrides.ts
 * 文件职责：以轻量类型门面聚合各界面语言的静态旧文案覆盖 JSON 资源，统一保护翻译服务品牌名与产品语境短标签，避免逐词翻译造成语义偏移。
 * 主要内容：按语言导入 `./legacy-overrides/*.json` 静态词典，并与漫画翻译及学习材料模块的旧文案覆盖按原顺序合并后导出 `legacyTextOverrides`。
 * 模块边界：纯静态界面文案数据聚合层，不执行配置读写、浏览器 API 调用或网络请求，也不承担稳定 message key 的主目录定义职责。
 */
import type {UiLanguage} from '../types';
import {mangaLegacyMessages} from './manga';
import {learningMaterialLegacyText} from './learningMaterials';
import zhTW from './legacy-overrides/zh-TW.json';
import enUS from './legacy-overrides/en-US.json';
import jaJP from './legacy-overrides/ja-JP.json';
import koKR from './legacy-overrides/ko-KR.json';
import frFR from './legacy-overrides/fr-FR.json';
import ruRU from './legacy-overrides/ru-RU.json';
import esES from './legacy-overrides/es-ES.json';

export const legacyTextOverrides: Partial<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-TW': zhTW,
    'en-US': {
        ...enUS,
        ...mangaLegacyMessages['en-US'],
        ...learningMaterialLegacyText['en-US'],
    },
    'ja-JP': {
        ...jaJP,
        ...mangaLegacyMessages['ja-JP'],
        ...learningMaterialLegacyText['ja-JP'],
    },
    'ko-KR': {
        ...koKR,
        ...mangaLegacyMessages['ko-KR'],
        ...learningMaterialLegacyText['ko-KR'],
    },
    'fr-FR': {
        ...frFR,
        ...mangaLegacyMessages['fr-FR'],
        ...learningMaterialLegacyText['fr-FR'],
    },
    'ru-RU': {
        ...ruRU,
        ...mangaLegacyMessages['ru-RU'],
        ...learningMaterialLegacyText['ru-RU'],
    },
    'es-ES': {
        ...esES,
        ...mangaLegacyMessages['es-ES'],
        ...learningMaterialLegacyText['es-ES'],
    },
};
