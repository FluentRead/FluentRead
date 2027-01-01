/**
 * @file src/features/image-translation/content/errorPresentation.ts
 * 文件职责：将图片翻译的各类运行期错误归类为精炼的一行用户提示、主操作层级、设置入口可见性与去重后的技术详情，并拦截无文字错误转为静默保留原图。
 * 主要内容：导出 ImageErrorPrimaryAction、ImageErrorPresentation 与 resolveImageErrorPresentation；区分本地模型错误（主操作调整模型）、无文字防御性回退（不弹错误卡）、本地图片/运行时阶段错误（仅重试，不引导切换服务）以及翻译服务诊断错误（按凭据/配置/限流/网络/超时合理排序主操作）。
 * 模块边界：纯数据分类模块，不操作 DOM、不读取全局配置、不发起请求或导航；文案本地化与控件渲染由 controlsDom 及运行时负责。
 */
import {imageLocalFailureMessage, imageTranslationFailureCode, type ImageLocalFailure} from '../failure';
import {diagnoseFailure, getDiagnosticText, type DiagnosticCode} from '@/src/services/diagnostics';

export type ImageErrorPrimaryAction = 'retry' | 'service' | 'model';

export type ImageErrorPresentation =
    | {readonly kind: 'no-text'}
    | {
        readonly kind: 'error';
        readonly message: string;
        readonly localFailure?: ImageLocalFailure;
        readonly primaryAction: ImageErrorPrimaryAction;
        readonly showServiceSettings: boolean;
        readonly errorDetails?: string;
    };

const WRAPPER_PREFIX = /^(?:图片翻译失败：|图片文字批量翻译失败：|图片第\s*\d+\s*段文字翻译失败：)+/u;
const NO_TEXT_ERROR = /^(?:没有识别到图片文字|图片中没有可翻译文字)$/u;
const LOCAL_STAGE_ERROR = /^(?:图片(?:加载|读取|数据|尺寸|文件|过大|尚未|地址|解码|来源|分割|数字保护|翻译连接中断)|译图|远程图片|跨域图片|不支持本地或内网图片|翻译设置已更改|扩展上下文已失效|无法打开设置|浏览器不支持|画布内容已变化|漫画(?:译图|图片|背景)|背景(?:译图|图片))/u;
const SERVICE_FIRST_CODES: ReadonlySet<DiagnosticCode> = new Set([
    'authentication',
    'model-configuration',
    'configuration',
    'rate-limit',
    'browser-translation-preparation-required',
    'browser-translation-unavailable',
]);
const SERVICE_CONFIG_HINT = /不支持\s*AI\s*视觉识图|独立翻译服务不可用|视觉模型|未配置/u;
const HAS_HAN = /[\u4e00-\u9fff]/u;

function buildDiagnosticInput(error: unknown, rawMessage: string, stripped: string): unknown {
    if (rawMessage === stripped || !error || typeof error !== 'object') return error;
    const record = error as Record<string, unknown>;
    return {
        message: stripped,
        ...(record.code !== undefined ? {code: record.code} : {}),
        ...(record.kind !== undefined ? {kind: record.kind} : {}),
        ...(record.statusCode !== undefined ? {statusCode: record.statusCode} : {}),
        ...(record.status !== undefined ? {status: record.status} : {}),
        ...(record.retryAfterMs !== undefined ? {retryAfterMs: record.retryAfterMs} : {}),
        ...(record.name !== undefined ? {name: record.name} : {}),
    };
}

function readErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message.trim();
    if (error && typeof error === 'object' && typeof (error as {message?: unknown}).message === 'string') {
        return (error as {message: string}).message.trim();
    }
    return String(error).trim();
}

/** 将图片翻译错误映射为克制的展示模型；无文字图片返回 `no-text` 以静默保留原图。 */
export function resolveImageErrorPresentation(
    error: unknown,
    options: {readonly online?: boolean; readonly locale?: string} = {},
): ImageErrorPresentation {
    const rawMessage = readErrorMessage(error);
    const stripped = rawMessage.replace(WRAPPER_PREFIX, '').trim() || rawMessage;

    const localFailure = imageTranslationFailureCode(error);
    if (localFailure) {
        const message = imageLocalFailureMessage(localFailure);
        const errorDetails = rawMessage && rawMessage !== message ? rawMessage : undefined;
        return {
            kind: 'error',
            message,
            localFailure,
            primaryAction: 'model',
            showServiceSettings: true,
            ...(errorDetails ? {errorDetails} : {}),
        };
    }

    if (NO_TEXT_ERROR.test(stripped)) {
        return {kind: 'no-text'};
    }

    if (LOCAL_STAGE_ERROR.test(stripped)) {
        const errorDetails = rawMessage !== stripped ? rawMessage : undefined;
        return {
            kind: 'error',
            message: stripped,
            primaryAction: 'retry',
            showServiceSettings: false,
            ...(errorDetails ? {errorDetails} : {}),
        };
    }

    const diagnostic = diagnoseFailure(buildDiagnosticInput(error, rawMessage, stripped), {online: options.online});
    const copy = getDiagnosticText(diagnostic, options.locale);
    const primaryAction: ImageErrorPrimaryAction =
        SERVICE_FIRST_CODES.has(diagnostic.code) || SERVICE_CONFIG_HINT.test(stripped) ? 'service' : 'retry';
    const message = diagnostic.code !== 'unknown'
        ? copy.title
        : HAS_HAN.test(stripped) ? stripped : copy.title;

    const detailParts: string[] = [];
    if (diagnostic.code !== 'unknown' && copy.detail && copy.detail !== message) {
        detailParts.push(copy.detail);
    }
    if (rawMessage && rawMessage !== message && !detailParts.includes(rawMessage)) {
        detailParts.push(rawMessage);
    }
    const errorDetails = detailParts.length ? detailParts.join('\n') : undefined;

    return {
        kind: 'error',
        message,
        primaryAction,
        showServiceSettings: true,
        ...(errorDetails ? {errorDetails} : {}),
    };
}
