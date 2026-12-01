/**
 * @file src/core/i18n/messages/popupSponsor.ts
 * 文件职责：提供浏览器 Popup 顶部栏与设置预览中共用的赞助按钮短文案八语言静态目录。
 * 主要内容：聚合 popup-sponsor 目录下的简体中文、繁体中文与其余六语 JSON 文案资源，分别导出简体中文常量与按 UiLanguage 索引的只读映射对象。
 * 模块边界：仅封装静态界面文案常量，不包含弹窗状态、赞助二维码展示或浏览器 API 调用逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './popup-sponsor/zh-CN.json';
import traditionalChinese from './popup-sponsor/zh-TW.json';
import english from './popup-sponsor/en-US.json';
import japanese from './popup-sponsor/ja-JP.json';
import korean from './popup-sponsor/ko-KR.json';
import french from './popup-sponsor/fr-FR.json';
import russian from './popup-sponsor/ru-RU.json';
import spanish from './popup-sponsor/es-ES.json';

export const popupSponsorChineseMessages = chinese;
export const popupSponsorMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
