/**
 * @file src/shared/function/bytes.ts
 * 文件职责：提供跨层复用的 ArrayBuffer 视图归一化与基于 Web Crypto 的异步 SHA-256 十六进制摘要工具。
 * 主要内容：导出将任意 Uint8Array 子视图或共享缓冲区转为独立 ArrayBuffer 视图的 `toOwnedBufferView`，以及供浏览器同步与零知识云同步复用的异步摘要函数 `sha256HexAsync`。
 * 模块边界：位于 src/shared 零业务依赖基础层，不引入节点加密库或业务配置；需要同步摘要的内容脚本路径请继续使用 src/shared/function/sha256.ts。
 */

const utf8Encoder = new TextEncoder();

/** 确保字节视图独占且完整覆盖一个标准 ArrayBuffer，满足 Web Crypto 与流式压缩接口的类型约束。 */
export function toOwnedBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    if (
        bytes.buffer instanceof ArrayBuffer
        && bytes.byteOffset === 0
        && bytes.byteLength === bytes.buffer.byteLength
    ) {
        return bytes as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    return copy;
}

/** 使用 Web Crypto SubtleCrypto 异步计算文本或字节数组的 lowercase 十六进制 SHA-256 摘要。 */
export async function sha256HexAsync(
    input: string | Uint8Array,
    subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<string> {
    const data = typeof input === 'string' ? utf8Encoder.encode(input) : toOwnedBufferView(input);
    const digest = await subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
