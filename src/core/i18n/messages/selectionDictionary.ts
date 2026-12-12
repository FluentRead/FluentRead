/**
 * @file src/core/i18n/messages/selectionDictionary.ts
 * 文件职责：维护划词词典来源设置的七语言文案。
 * 主要内容：为来源选择、默认自动策略、本地词库和单一来源查询说明提供稳定键，在线服务保留自身名称。
 * 模块边界：仅导出静态界面文本，不选择词典、不读写配置、不请求服务；扩展与 userscript 继续由既有语言资源机制消费。
 */
import type {UiLanguage} from '../types';

export const selectionDictionaryChineseMessages = {
    'selection.dictionary.source': '词典来源',
    'selection.dictionary.auto': '默认（自动选择）',
    'selection.dictionary.local': 'ECDICT 本地词库',
    'selection.dictionary.help': '默认优先查本地词库，未命中再查在线词典',
} as const;

export const selectionDictionaryMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': selectionDictionaryChineseMessages,
    'zh-TW': {
        'selection.dictionary.source': '詞典來源',
        'selection.dictionary.auto': '預設（自動選擇）',
        'selection.dictionary.local': 'ECDICT 本機詞庫',
        'selection.dictionary.help': '預設優先查本機詞庫，未命中再查線上詞典',
    },
    'en-US': {
        'selection.dictionary.source': 'Dictionary source',
        'selection.dictionary.auto': 'Default (automatic)',
        'selection.dictionary.local': 'ECDICT local dictionary',
        'selection.dictionary.help': 'Checks local dictionaries first, then falls back to online lookup',
    },
    'ja-JP': {
        'selection.dictionary.source': '辞書の参照先',
        'selection.dictionary.auto': '既定（自動選択）',
        'selection.dictionary.local': 'ECDICT ローカル辞書',
        'selection.dictionary.help': 'まずローカル辞書を引き、見つからない場合のみオンライン辞書を検索',
    },
    'ko-KR': {
        'selection.dictionary.source': '사전 출처',
        'selection.dictionary.auto': '기본값(자동 선택)',
        'selection.dictionary.local': 'ECDICT 로컬 사전',
        'selection.dictionary.help': '로컬 사전을 먼저 찾고 없을 때 온라인 사전을 조회합니다',
    },
    'fr-FR': {
        'selection.dictionary.source': 'Source du dictionnaire',
        'selection.dictionary.auto': 'Par défaut (automatique)',
        'selection.dictionary.local': 'Dictionnaire local ECDICT',
        'selection.dictionary.help': 'Interroge d’abord les dictionnaires locaux, puis en ligne si besoin',
    },
    'ru-RU': {
        'selection.dictionary.source': 'Источник словаря',
        'selection.dictionary.auto': 'По умолчанию (автоматически)',
        'selection.dictionary.local': 'Локальный словарь ECDICT',
        'selection.dictionary.help': 'Сначала ищет в локальных словарях, затем — в онлайн-словарях',
    },
    'es-ES': {
        'selection.dictionary.source': 'Fuente del diccionario',
        'selection.dictionary.auto': 'Predeterminado (automático)',
        'selection.dictionary.local': 'Diccionario local ECDICT',
        'selection.dictionary.help': 'Consulta primero diccionarios locales y luego en línea si no hay coincidencia',
    },
};
