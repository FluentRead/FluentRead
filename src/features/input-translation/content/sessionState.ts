/**
 * @file src/features/input-translation/content/sessionState.ts
 * 文件职责：集中管理输入框翻译内容会话的可变运行态、请求所有权、宿主编辑代次、双语去重缓存与按元素隔离的视觉动画计时器。
 * 主要内容：导出 BilingualOutputEntry 与 InputTranslationSessionState；封装 withOwnedWrite/writeOwnedText 内部写回标记、cancelActiveSession/invalidate 会话中止与清理、addInputBoxAnimation 动画状态控制以及 tooltip 控制器协同生命周期。
 * 模块边界：仅维护输入框翻译单实例会话状态与定时器清理，不解析键盘触发序列也不直接编排远端翻译重试流程；提示 UI 委托 ./tooltipUi，底层写回委托 ./configKey。
 */
import type {InputBoxTranslationOutputMode} from '@/src/core/config/inputTranslation';
import {
    isInputBoxTranslationEnabled,
    setInputBoxText,
    type InputTranslationContentDependencies,
} from './configKey';
import type {InputBoxSelection} from './inputBox';
import {
    createInputTranslationTooltipController,
    type InputTranslationTooltipController,
} from './tooltipUi';

export interface BilingualOutputEntry {
    text: string;
    targetLanguage: string;
    outputMode: InputBoxTranslationOutputMode;
}

let featureSequence = 0;

export class InputTranslationSessionState {
    readonly deps: InputTranslationContentDependencies;
    readonly requestPrefix: string;
    readonly tooltip: InputTranslationTooltipController;

    activeRequestId = 0;
    activeElement: HTMLElement | null = null;
    activeController: AbortController | null = null;
    activeSnapshot: string | null = null;
    sessionDirty = false;
    internalWriteElement: HTMLElement | null = null;
    internalWriteToken: symbol | null = null;

    readonly editGenerations = new WeakMap<HTMLElement, number>();
    readonly observedInputValues = new WeakMap<HTMLElement, string>();
    bilingualOutputs = new WeakMap<HTMLElement, BilingualOutputEntry>();
    private readonly visualTimers = new Set<ReturnType<typeof setTimeout>>();
    private readonly elementAnimationTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

    constructor(deps: InputTranslationContentDependencies) {
        this.deps = deps;
        // 取消 ID 由 sender scope 隔离；时间、实例序号与 nonce 保持唯一，普通 HTTP 页面也能创建 feature。
        this.requestPrefix = `input:${Date.now().toString(36)}:${++featureSequence}:${Math.random().toString(36).slice(2)}`;
        this.tooltip = createInputTranslationTooltipController({
            deps,
            later: (callback, delay) => this.later(callback, delay),
            isEnabled: () => this.isEnabled(),
            getActiveRequestId: () => this.activeRequestId,
            onTooltipDetached: () => {
                if (this.activeController === null) this.activeElement = null;
            },
        });
    }

    isEnabled(): boolean {
        return isInputBoxTranslationEnabled(this.deps.config, this.deps.isSiteDisabled());
    }

    later(callback: () => void, delay: number): void {
        const timer = setTimeout(() => {
            this.visualTimers.delete(timer);
            callback();
        }, delay);
        this.visualTimers.add(timer);
    }

    clearElementAnimation(element: HTMLElement): void {
        const timer = this.elementAnimationTimers.get(element);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.elementAnimationTimers.delete(element);
        }
        element.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
    }

    clearAllElementAnimations(): void {
        const elements = [...this.elementAnimationTimers.entries()];
        this.elementAnimationTimers.clear();
        for (const [element, timer] of elements) {
            clearTimeout(timer);
            element.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
        }
    }

    /** 仅终止当前请求、定时器和提示条，保留双语输出去重缓存供三连触发和后续重复触发复用。 */
    cancelActiveSession(): void {
        // abort 的同步监听会释放活动宿主，先冻结引用以完整移除成功/错误样式。
        const element = this.activeElement;
        this.sessionDirty = false;
        this.activeController?.abort();
        this.visualTimers.forEach(clearTimeout);
        this.visualTimers.clear();
        this.clearAllElementAnimations();
        this.tooltip.clearFading();
        this.activeController = null;
        this.activeSnapshot = null;
        this.activeRequestId += 1;
        element?.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
        this.activeElement = null;
        this.tooltip.remove(undefined, true);
    }

    invalidate(): void {
        this.bilingualOutputs = new WeakMap();
        if (!this.sessionDirty) return;
        this.cancelActiveSession();
    }

    readEditGeneration(element: HTMLElement): number {
        return this.editGenerations.get(element) || 0;
    }

    recordEdit(element: HTMLElement): void {
        this.editGenerations.set(element, this.readEditGeneration(element) + 1);
    }

    /** 写回期间把宿主事件标记为扩展自身编辑，避免把自己的 input 当作用户编辑而取消请求。 */
    async withOwnedWrite<T>(
        element: HTMLElement,
        operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
        const token = Symbol('input-write');
        this.internalWriteToken = token;
        this.internalWriteElement = element;
        const ownsController = this.activeController === null;
        const controller = this.activeController || new AbortController();
        if (ownsController) {
            this.sessionDirty = true;
            this.activeController = controller;
            this.activeElement = element;
        }
        try {
            return await operation(controller.signal);
        } finally {
            if (ownsController && this.activeController === controller) this.activeController = null;
            if (this.internalWriteToken === token) {
                this.internalWriteElement = null;
                this.internalWriteToken = null;
            }
        }
    }

    writeOwnedText(
        element: HTMLElement,
        text: string,
        isCurrent: () => boolean,
        outputMode: InputBoxTranslationOutputMode = 'replace',
        selectionRange?: InputBoxSelection,
    ): Promise<boolean> {
        return this.withOwnedWrite(
            element,
            (writeSignal) => setInputBoxText(element, text, isCurrent, outputMode, writeSignal, selectionRange),
        );
    }

    addInputBoxAnimation(
        element: HTMLElement,
        animationType: 'translating' | 'success' | 'error',
    ): void {
        if (!this.deps.config.animations) return;

        this.clearElementAnimation(element);
        element.classList.add(`fluent-input-${animationType}`);

        if (animationType !== 'translating') {
            const timer = setTimeout(() => {
                this.elementAnimationTimers.delete(element);
                element.classList.remove(`fluent-input-${animationType}`);
            }, animationType === 'success' ? 1000 : 600);
            this.elementAnimationTimers.set(element, timer);
        }
    }
}
