/**
 * @file src/features/selection-translation/services/ttsResponseValidation.ts
 * 文件职责：为 Google、OpenAI 与有道在线语音合成服务提供共用的 HTTP 音频响应头与错误负载识别工具。
 * 主要内容：提供校验响应 Content-Type 是否为可接受音频类型的 `isAcceptableAudioContentType`，以及探测 HTML/XML/JSON 错误页载荷的 `looksLikeHtmlOrJsonPayload`。
 * 模块边界：仅服务于划词在线 TTS 响应校验，不发起网络请求、不缓存音频，也不包含具体供应商的端点或错误文案。
 */

/** 判断响应头 Content-Type 是否为空、audio/* 或通用二进制流。 */
export function isAcceptableAudioContentType(contentType: string): boolean {
    const normalized = contentType.split(';')[0]!.trim().toLowerCase();
    return !normalized
        || normalized.startsWith('audio/')
        || normalized === 'application/octet-stream';
}

/** 检查二进制负载前 32 字节是否呈现 HTML、XML 或 JSON 文本错误响应特征。 */
export function looksLikeHtmlOrJsonPayload(buffer: ArrayBuffer): boolean {
    const head = new TextDecoder().decode(new Uint8Array(buffer.slice(0, 32))).trimStart().toLowerCase();
    return head.startsWith('<!doctype')
        || head.startsWith('<html')
        || head.startsWith('<?xml')
        || head.startsWith('{')
        || head.startsWith('[');
}
