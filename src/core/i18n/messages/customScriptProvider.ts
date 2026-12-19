/**
 * @file src/core/i18n/messages/customScriptProvider.ts
 * 文件职责：为自定义脚本翻译服务的创建、编辑、校验与删除确认提供强类型八语言静态文案目录。
 * 主要内容：聚合 custom-script 目录下的简体中文、繁体中文与六语 JSON 资源，以 keyof typeof 锁定全部消息键集合，导出默认中文常量与按 UiLanguage 索引的只读映射。
 * 模块边界：仅封装纯静态多语言文案与键名类型，不读写配置、不执行脚本也不访问网络，不向单体语言文件直接追加字面量键。
 */
import type {UiLanguage} from '../types';
import chinese from './custom-script/zh-CN.json';
import traditionalChinese from './custom-script/zh-TW.json';
import english from './custom-script/en-US.json';
import japanese from './custom-script/ja-JP.json';
import korean from './custom-script/ko-KR.json';
import french from './custom-script/fr-FR.json';
import russian from './custom-script/ru-RU.json';
import spanish from './custom-script/es-ES.json';

export type CustomScriptProviderMessageKey = keyof typeof chinese;
export type CustomScriptProviderLocaleCatalog = Readonly<Record<CustomScriptProviderMessageKey, string>>;

export const customScriptProviderChineseMessages: CustomScriptProviderLocaleCatalog = chinese;
export const customScriptProviderMessages: Readonly<Record<UiLanguage, CustomScriptProviderLocaleCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

export type CustomScriptProviderLegacyKey =
    | '脚本翻译服务'
    | '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。';

export const customScriptProviderLegacyText: Readonly<Record<Exclude<UiLanguage, 'zh-CN'>, Readonly<Record<CustomScriptProviderLegacyKey, string>>>> = {
    'zh-TW': {
        '脚本翻译服务': '指令碼翻譯服務',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': '同步設定引用了不存在的指令碼翻譯服務，請重新預覽並選擇完整連線設定。',
    },
    'en-US': {
        '脚本翻译服务': 'Custom Script Services',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': 'Synced configuration references a missing custom script service. Generate a new preview and select a complete connection group.',
    },
    'ja-JP': {
        '脚本翻译服务': 'スクリプト翻訳サービス',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': '同期設定に存在しないスクリプト翻訳サービスが含まれています。プレビューを作り直し、接続全体を選んでください。',
    },
    'ko-KR': {
        '脚本翻译服务': '스크립트 번역 서비스',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': '동기화 설정이 없는 스크립트 번역 서비스를 참조합니다. 새 미리 보기에서 전체 연결 그룹을 선택하세요.',
    },
    'fr-FR': {
        '脚本翻译服务': 'Services de script personnalisé',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': 'La configuration synchronisée fait référence à un service de script personnalisé absent. Créez un nouvel aperçu et sélectionnez un groupe de connexion complet.',
    },
    'ru-RU': {
        '脚本翻译服务': 'Скриптовые сервисы перевода',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': 'Синхронизированная конфигурация ссылается на отсутствующий скриптовый сервис. Создайте новый предпросмотр и выберите полную группу подключений.',
    },
    'es-ES': {
        '脚本翻译服务': 'Servicios de script personalizado',
        '同步配置引用了不存在的脚本翻译服务，请重新预览并选择完整连接配置。': 'La configuración sincronizada hace referencia a un servicio de script personalizado inexistente. Genera otra vista previa y elige un grupo de conexión completo.',
    },
};
