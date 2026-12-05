/**
 * @file src/core/i18n/messages/cloudSyncHub.ts
 * 文件职责：为多供应商云同步中心（Google Drive、OneDrive、Dropbox、GitHub Gist、浏览器原生同步与 WebDAV）提供强类型八语言静态文案目录。
 * 主要内容：聚合 cloud-sync-hub 目录下的简体中文、繁体中文与六语 JSON 资源，以 keyof typeof 锁定全部消息键集合，导出默认中文常量与按 UiLanguage 索引的只读映射。
 * 模块边界：仅封装纯静态多语言文案与键名类型，不访问浏览器 API、配置存储或网络，不向单体语言文件直接追加字面量键。
 */
import type {UiLanguage} from '../types';
import chinese from './cloud-sync-hub/zh-CN.json';
import traditionalChinese from './cloud-sync-hub/zh-TW.json';
import english from './cloud-sync-hub/en-US.json';
import japanese from './cloud-sync-hub/ja-JP.json';
import korean from './cloud-sync-hub/ko-KR.json';
import french from './cloud-sync-hub/fr-FR.json';
import russian from './cloud-sync-hub/ru-RU.json';
import spanish from './cloud-sync-hub/es-ES.json';

export type CloudSyncHubMessageKey = keyof typeof chinese;
export type CloudSyncHubLocaleCatalog = Readonly<Record<CloudSyncHubMessageKey, string>>;

export const cloudSyncHubChineseMessages: CloudSyncHubLocaleCatalog = chinese;
export const cloudSyncHubMessages: Readonly<Record<UiLanguage, CloudSyncHubLocaleCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
