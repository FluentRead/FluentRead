/**
 * @file src/core/i18n/messages/aiRequestTimeout.ts
 * 文件职责：维护 AI 翻译请求等待时间设置的七语言稳定文案。
 * 主要内容：说明默认 120 秒、10 至 600 秒范围与适合慢模型或长文本的调整方式；中文独立导出供运行时引用，七语聚合表继续供扩展资源包构建与 userscript 注册使用。
 * 模块边界：仅提供静态文本，不读取配置、不修改远端语言资源、不发起请求或控制计时器。
 */
import type {UiLanguage} from '../types';

export const aiRequestTimeoutChineseMessages = {
    "settings.requestLimits.aiTimeout": "AI 翻译请求超时",
    "settings.requestLimits.aiTimeoutHelp": "慢模型或长文本可适当调大（默认 120 秒，范围 10–600 秒）",
    "settings.requestLimits.seconds": "秒",
} as const;

export const aiRequestTimeoutMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    "zh-CN": aiRequestTimeoutChineseMessages,
    "zh-TW": {
        "settings.requestLimits.aiTimeout": "AI 翻譯要求逾時",
        "settings.requestLimits.aiTimeoutHelp": "慢模型或長文字可適當調大（預設 120 秒，範圍 10–600 秒）",
        "settings.requestLimits.seconds": "秒",
    },
    "en-US": {
        "settings.requestLimits.aiTimeout": "AI translation request timeout",
        "settings.requestLimits.aiTimeoutHelp": "Increase for slower models or long text (default 120 s, range 10–600 s)",
        "settings.requestLimits.seconds": "s",
    },
    "ja-JP": {
        "settings.requestLimits.aiTimeout": "AI 翻訳リクエストのタイムアウト",
        "settings.requestLimits.aiTimeoutHelp": "遅いモデルや長文では長めに設定できます（既定 120 秒・範囲 10〜600 秒）",
        "settings.requestLimits.seconds": "秒",
    },
    "ko-KR": {
        "settings.requestLimits.aiTimeout": "AI 번역 요청 제한 시간",
        "settings.requestLimits.aiTimeoutHelp": "느린 모델이나 긴 텍스트는 늘려 주세요(기본 120초, 범위 10–600초)",
        "settings.requestLimits.seconds": "초",
    },
    "fr-FR": {
        "settings.requestLimits.aiTimeout": "Délai des requêtes de traduction IA",
        "settings.requestLimits.aiTimeoutHelp": "Augmentez pour les modèles lents ou textes longs (120 s par défaut, 10–600 s)",
        "settings.requestLimits.seconds": "sec",
    },
    "ru-RU": {
        "settings.requestLimits.aiTimeout": "Тайм-аут запросов перевода ИИ",
        "settings.requestLimits.aiTimeoutHelp": "Увеличьте для медленных моделей и длинных текстов (по умолч. 120 с, 10–600 с)",
        "settings.requestLimits.seconds": "с",
    },
    "es-ES": {
        "settings.requestLimits.aiTimeout": "Tiempo de espera de traducción IA",
        "settings.requestLimits.aiTimeoutHelp": "Aumenta para modelos lentos o textos largos (120 s por defecto, 10–600 s)",
        "settings.requestLimits.seconds": "seg",
    },
};
