/**
 * @file src/app/offscreen/chromeTranslationErrors.ts
 * 文件职责：定义浏览器内置翻译“需先准备语言包”结构化错误的构造与类型守卫。
 * 主要内容：导出 ChromePreparationRequiredError、createChromePreparationRequiredError 与 isChromePreparationRequiredError。
 * 模块边界：零副作用纯错误工具，供 offscreen 路由与内置翻译域共用，避免路由层静态引入完整翻译运行时。
 */

export interface ChromePreparationRequiredError extends Error {
    readonly code: 'preparation-required';
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
}

export function createChromePreparationRequiredError(
    sourceLanguage: string,
    targetLanguage: string,
): ChromePreparationRequiredError {
    const error = new Error(
        sourceLanguage === 'auto'
            ? '自动识别源语言需要先准备语言检测模型。请在「浏览器内置翻译」中点击「准备语言包」后重试。'
            : `浏览器内置翻译的 ${sourceLanguage} → ${targetLanguage} 语言包尚未准备。请在「浏览器内置翻译」中点击「准备语言包」后重试。`,
    ) as ChromePreparationRequiredError;
    error.name = 'ChromePreparationRequiredError';
    Object.assign(error, {code: 'preparation-required', sourceLanguage, targetLanguage});
    return error;
}

export function isChromePreparationRequiredError(error: unknown): error is ChromePreparationRequiredError {
    return error instanceof Error
        && error.name === 'ChromePreparationRequiredError'
        && (error as Partial<ChromePreparationRequiredError>).code === 'preparation-required'
        && typeof (error as Partial<ChromePreparationRequiredError>).sourceLanguage === 'string'
        && typeof (error as Partial<ChromePreparationRequiredError>).targetLanguage === 'string';
}
