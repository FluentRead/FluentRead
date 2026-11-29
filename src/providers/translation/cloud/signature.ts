/**
 * @file src/providers/translation/cloud/signature.ts
 *
 * 文件职责：为云服务厂商机器翻译适配器提供共用的签名原语，避免每家厂商各写一份 HMAC、摘要与百分号编码实现。
 * 主要内容：基于 WebCrypto 实现 HMAC-SHA1/HMAC-SHA256、SHA-256 摘要、十六进制与 Base64 编码，以及 RFC 3986 百分号编码和查询串规范化；复导出 shared/crypto/lightCrypto 的同步 RFC 1321 MD5（用于百度翻译开放平台签名）。可核对的公开符号包括 hmacSha256、hmacSha1、sha256Hex、toHex、toBase64、percentEncode、canonicalQueryString、md5Hex。
 * 模块边界：本文件位于 provider 适配层，只做纯计算，不读取配置、不发起网络请求，也不认识任何一家厂商的业务参数；密钥由调用方传入且不做任何记录。
 */

export {md5Hex} from '@/src/shared/crypto/lightCrypto';

const textEncoder = new TextEncoder();

function toBytes(value: string | ArrayBuffer): Uint8Array {
    return typeof value === 'string' ? textEncoder.encode(value) : new Uint8Array(value);
}

async function hmac(algorithm: 'SHA-1' | 'SHA-256', key: string | ArrayBuffer, message: string): Promise<ArrayBuffer> {
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        toBytes(key) as unknown as BufferSource,
        {name: 'HMAC', hash: algorithm},
        false,
        ['sign'],
    );
    return crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(message) as unknown as BufferSource);
}

/** 火山引擎与腾讯云的派生签名密钥基于 HMAC-SHA256；阿里云 RPC 使用下方 SHA1 原语。 */
export function hmacSha256(key: string | ArrayBuffer, message: string): Promise<ArrayBuffer> {
    return hmac('SHA-256', key, message);
}

/** 阿里云 RPC 1.0 签名仍使用 HMAC-SHA1。 */
export function hmacSha1(key: string | ArrayBuffer, message: string): Promise<ArrayBuffer> {
    return hmac('SHA-1', key, message);
}

export function toHex(buffer: ArrayBuffer): string {
    return Array.from(new Uint8Array(buffer))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

export function toBase64(buffer: ArrayBuffer): string {
    let binary = '';
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary);
}

export async function sha256Hex(message: string): Promise<string> {
    return toHex(await crypto.subtle.digest('SHA-256', textEncoder.encode(message) as unknown as BufferSource));
}

/**
 * 云厂商签名要求 RFC 3986 编码：encodeURIComponent 保留的 ! ' ( ) * 必须继续转义，
 * 而 ~ 必须保持原样，否则规范请求串与服务端计算结果不一致。
 */
export function percentEncode(value: string): string {
    return encodeURIComponent(value)
        .replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 按参数名字典序拼接规范查询串，空值参数保留等号，与各家签名文档一致。 */
export function canonicalQueryString(parameters: Record<string, string>): string {
    return Object.keys(parameters)
        .sort()
        .map((key) => `${percentEncode(key)}=${percentEncode(parameters[key])}`)
        .join('&');
}
