/**
 * @file src/features/page-notice/content/sameLanguageNotice.ts
 * 文件职责：为全文翻译、鼠标悬停翻译和图片翻译提供统一的同语种/排除语言跳过页面提示与防刷屏冷却控制，避免用户因静默跳过误判扩展失效。
 * 主要内容：导出 SameLanguageNoticeScene、SameLanguageNoticeReason、SameLanguageNoticeOptions 以及 notifySameLanguageSkipped、dismissSameLanguageNotice、resetSameLanguageNoticeCooldowns；按场景固定通知 key 原地更新并内置冷却时间，使用静态字面量 i18n 键组装本地化文案，并通过 core/language 的第二目标语言解析器（配置的第二目标语言→界面推荐目标语言→智能默认，绝不回到当前语言）提供一键切换操作，未注入切换回调时按需回退到切换目标语言设置入口。
 * 模块边界：仅负责通知文案组装、冷却防抖与委托到 page-notice 渲染，不直接修改配置存储、不调用翻译引擎或操作宿主页面译文 DOM；具体切换配置与重译行为由调用方回调注入。
 */
import {getReadableTargetLanguageLabel, getTargetLanguageForUiLanguage} from '@/src/core/config/catalog/targetLanguageLabels';
import {normalizeUiLanguage, translate, type UiLanguage} from '@/src/core/i18n';
import {readConfiguredSecondTargetLanguage, resolveEffectiveTargetLanguage} from '@/src/core/language/secondTargetLanguage';
import {config} from '@/src/services/config/store';
import {dismissPageNotice, showPageNotice, type PageNoticeAction} from './notice';

export type SameLanguageNoticeScene = 'full-page' | 'hover' | 'image';
export type SameLanguageNoticeReason = 'same-target' | 'excluded-language';

export interface SameLanguageNoticeOptions {
    scene: SameLanguageNoticeScene;
    reason: SameLanguageNoticeReason;
    targetLanguage: string;
    /** 覆盖配置中的第二目标语言；缺省读取 config.secondTargetLanguage。 */
    secondTargetLanguage?: string;
    uiLanguage?: string;
    signal?: AbortSignal;
    durationMs?: number;
    cooldownMs?: number;
    bypassCooldown?: boolean;
    onSwitchTargetLanguage?: (nextTargetLanguage: string) => void | Promise<void>;
    onOpenSettings?: () => void | Promise<void>;
}

const SAME_LANGUAGE_NOTICE_KEYS: Readonly<Record<SameLanguageNoticeScene, string>> = {
    'full-page': 'full-page-same-language',
    hover: 'hover-same-language',
    image: 'image-same-language',
};

const DEFAULT_COOLDOWN_MS: Readonly<Record<SameLanguageNoticeScene, number>> = {
    'full-page': 12_000,
    hover: 15_000,
    image: 12_000,
};

const DEFAULT_DURATION_MS: Readonly<Record<SameLanguageNoticeScene, number>> = {
    'full-page': 4000,
    hover: 3200,
    image: 3500,
};

const lastNotifiedAt = new Map<SameLanguageNoticeScene, number>();

function resolveSameLanguageMessage(
    scene: SameLanguageNoticeScene,
    reason: SameLanguageNoticeReason,
    languageLabel: string,
    uiLanguage: UiLanguage,
): string {
    if (reason === 'excluded-language') {
        if (scene === 'hover') return translate('notice.sameTargetLanguage.excludedHover', uiLanguage);
        return translate('notice.sameTargetLanguage.excludedFullPage', uiLanguage);
    }
    if (scene === 'hover') return translate('notice.sameTargetLanguage.hover', uiLanguage, {language: languageLabel});
    if (scene === 'image') return translate('notice.sameTargetLanguage.image', uiLanguage, {language: languageLabel});
    return translate('notice.sameTargetLanguage.fullPage', uiLanguage, {language: languageLabel});
}

function resolveSameLanguageAction(
    options: SameLanguageNoticeOptions,
    uiLanguage: UiLanguage,
): PageNoticeAction | undefined {
    if (options.reason === 'same-target' && options.onSwitchTargetLanguage) {
        // same-target 即页面语言等于当前目标语言；备选目标由统一解析器确定，保证不会切回同一种语言。
        const nextTarget = resolveEffectiveTargetLanguage({
            detectedLanguage: options.targetLanguage,
            targetLanguage: options.targetLanguage,
            primaryTargetLanguage: getTargetLanguageForUiLanguage(uiLanguage),
            secondTargetLanguage: options.secondTargetLanguage ?? readConfiguredSecondTargetLanguage(config),
        });
        return {
            label: translate('notice.sameTargetLanguage.switchAction', uiLanguage, {
                language: getReadableTargetLanguageLabel(nextTarget, uiLanguage),
            }),
            onClick: () => options.onSwitchTargetLanguage!(nextTarget),
        };
    }
    if (options.onOpenSettings) {
        return {
            label: translate('notice.sameTargetLanguage.openSettingsAction', uiLanguage),
            onClick: () => options.onOpenSettings!(),
        };
    }
    return undefined;
}

/** 展示同语种或排除语言跳过提示；冷却命中或 signal 已中止时返回 false 不弹通知。 */
export function notifySameLanguageSkipped(options: SameLanguageNoticeOptions): boolean {
    if (options.signal?.aborted) return false;
    const now = Date.now();
    const cooldownMs = typeof options.cooldownMs === 'number' && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
        ? options.cooldownMs
        : DEFAULT_COOLDOWN_MS[options.scene];
    const last = lastNotifiedAt.get(options.scene);
    if (!options.bypassCooldown && cooldownMs > 0 && last !== undefined && now - last < cooldownMs) {
        return false;
    }
    lastNotifiedAt.set(options.scene, now);

    const uiLanguage = normalizeUiLanguage(options.uiLanguage ?? config.uiLanguage);
    const currentLabel = getReadableTargetLanguageLabel(options.targetLanguage, uiLanguage);
    const message = resolveSameLanguageMessage(options.scene, options.reason, currentLabel, uiLanguage);
    const action = resolveSameLanguageAction(options, uiLanguage);

    showPageNotice(message, 'warning', {
        key: SAME_LANGUAGE_NOTICE_KEYS[options.scene],
        signal: options.signal,
        durationMs: options.durationMs ?? DEFAULT_DURATION_MS[options.scene],
        action,
        compact: true,
    });
    return true;
}

/** 按场景撤销已显示的同语种跳过提示。 */
export function dismissSameLanguageNotice(scene: SameLanguageNoticeScene): void {
    dismissPageNotice(SAME_LANGUAGE_NOTICE_KEYS[scene]);
}

/** 清空所有场景的防刷屏冷却状态，供路由切换或测试重置使用。 */
export function resetSameLanguageNoticeCooldowns(): void {
    lastNotifiedAt.clear();
}
