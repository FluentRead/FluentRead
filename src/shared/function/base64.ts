/**
 * @file src/shared/function/base64.ts
 * 文件职责：提供分块安全的二进制字节数组与 Base64 字符串互转工具，避免大负载展开触发调用栈溢出并在加密与媒体层复用。
 * 主要内容：提供按 32KB 分片编码的 `bytesToBase64` 与逐字节还原为确定 ArrayBuffer 视图的 `base64ToBytes`。
 * 模块边界：位于 src/shared 零业务依赖层，只做纯内存 Base64 编解码，不处理 URL 安全变体、压缩、加密或文件 IO。
 */

const BASE64_CHUNK_SIZE = 0x8000;

/** 将字节数组分块编码为标准 Base64 字符串，避免大缓冲区触发参数展开栈溢出。 */
export function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE));
    }
    return btoa(binary);
}

/** 将标准 Base64 字符串解码为独立 ArrayBuffer 支撑的 Uint8Array。 */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}
