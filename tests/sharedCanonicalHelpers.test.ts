/**
 * @file tests/sharedCanonicalHelpers.test.ts
 * 文件职责：验证 src/shared 公共类型守卫、取消/超时异常、Base64 编解码、HTML/XML 转义以及划词 TTS 响应校验等规范共享工具的全部边界分支。
 * 主要内容：覆盖普通与 null-prototype 对象判定、错误消息提取、Abort/Timeout 异常语义、跨 32KB 分片 Base64 往返、HTML/XML 实体转义与 TTS 音频响应识别。
 * 模块边界：纯单测，不访问浏览器扩展 API、网络或磁盘。
 */
import {describe, expect, it} from 'vitest';
import {getErrorMessage, isPlainRecord, isRecord} from '@/src/shared/function/guards';
import {createAbortError, createTimeoutError, isAbortError, throwIfAborted} from '@/src/shared/function/abort';
import {base64ToBytes, bytesToBase64} from '@/src/shared/function/base64';
import {escapeHtml, escapeXml} from '@/src/shared/text/htmlEscape';
import {deepActiveElement} from '@/src/shared/dom/editingTarget';
import {
    EMAIL_COMPOSE_BOUNDARY_SELECTOR,
    findEmailComposeBoundary,
} from '@/src/shared/dom/emailComposeBoundary';
import {
    isAcceptableAudioContentType,
    looksLikeHtmlOrJsonPayload,
} from '@/src/features/selection-translation/services/ttsResponseValidation';

describe('shared canonical helpers', () => {
    it('distinguishes records, plain records, and non-record values', () => {
        const nullProto = Object.create(null) as Record<string, unknown>;
        nullProto.ok = true;
        class Box {
            value = 1;
        }
        const instance = new Box();

        expect(isRecord({a: 1})).toBe(true);
        expect(isRecord(nullProto)).toBe(true);
        expect(isRecord(instance)).toBe(true);
        expect(isRecord(null)).toBe(false);
        expect(isRecord(undefined)).toBe(false);
        expect(isRecord([])).toBe(false);
        expect(isRecord('text')).toBe(false);

        expect(isPlainRecord({a: 1})).toBe(true);
        expect(isPlainRecord(nullProto)).toBe(true);
        expect(isPlainRecord(instance)).toBe(false);
        expect(isPlainRecord(new Date())).toBe(false);
        expect(isPlainRecord(null)).toBe(false);
        expect(isPlainRecord([])).toBe(false);
        expect(isPlainRecord(42)).toBe(false);

        expect(getErrorMessage(new Error('boom'))).toBe('boom');
        expect(getErrorMessage('plain')).toBe('plain');
        expect(getErrorMessage(404)).toBe('404');
    });

    it('creates, detects, and throws AbortError and TimeoutError consistently', () => {
        const defaultAbort = createAbortError();
        expect(defaultAbort).toBeInstanceOf(Error);
        expect(defaultAbort.name).toBe('AbortError');
        expect(defaultAbort.message).toBe('Operation aborted');
        expect(isAbortError(defaultAbort)).toBe(true);

        const customAbort = createAbortError('请求已取消');
        expect(customAbort.message).toBe('请求已取消');
        expect(isAbortError(customAbort)).toBe(true);
        expect(isAbortError(new Error('other'))).toBe(false);
        expect(isAbortError('AbortError')).toBe(false);

        const timeout = createTimeoutError('请求超时');
        expect(timeout).toBeInstanceOf(Error);
        expect(timeout.name).toBe('TimeoutError');
        expect(timeout.message).toBe('请求超时');

        const controller = new AbortController();
        expect(() => throwIfAborted(undefined)).not.toThrow();
        expect(() => throwIfAborted(controller.signal, '已中止')).not.toThrow();
        controller.abort();
        expect(() => throwIfAborted(controller.signal, '已中止')).toThrowError('已中止');
    });

    it('roundtrips empty, small, and multi-chunk binary buffers through Base64', () => {
        expect(bytesToBase64(new Uint8Array(0))).toBe('');
        expect([...base64ToBytes('')]).toEqual([]);

        const small = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
        expect([...base64ToBytes(bytesToBase64(small))]).toEqual([...small]);

        const multiChunk = new Uint8Array(40_000);
        for (let i = 0; i < multiChunk.length; i += 1) multiChunk[i] = i & 0xff;
        const decoded = base64ToBytes(bytesToBase64(multiChunk));
        expect(decoded.length).toBe(multiChunk.length);
        expect(decoded[0]).toBe(0);
        expect(decoded[32_768]).toBe(0);
        expect(decoded[39_999]).toBe(39_999 & 0xff);
    });

    it('escapes HTML and XML entities without mutating safe text', () => {
        expect(escapeHtml(`<a href="x" data-x='y'>a & b</a>`)).toBe('&lt;a href=&quot;x&quot; data-x=&#39;y&#39;&gt;a &amp; b&lt;/a&gt;');
        expect(escapeXml(`<tag attr="1" alt='2'>a & b</tag>`)).toBe('&lt;tag attr=&quot;1&quot; alt=&apos;2&apos;&gt;a &amp; b&lt;/tag&gt;');
        expect(escapeHtml('plain text')).toBe('plain text');
        expect(escapeXml('plain text')).toBe('plain text');
    });

    it('validates online TTS audio content-types and rejects HTML/XML/JSON payloads', () => {
        expect(isAcceptableAudioContentType('')).toBe(true);
        expect(isAcceptableAudioContentType('audio/mpeg; charset=utf-8')).toBe(true);
        expect(isAcceptableAudioContentType('APPLICATION/OCTET-STREAM')).toBe(true);
        expect(isAcceptableAudioContentType('text/html; charset=utf-8')).toBe(false);
        expect(isAcceptableAudioContentType('application/json')).toBe(false);

        const toBuffer = (text: string) => new TextEncoder().encode(text).buffer;
        expect(looksLikeHtmlOrJsonPayload(toBuffer('  <!DOCTYPE html><html>'))).toBe(true);
        expect(looksLikeHtmlOrJsonPayload(toBuffer('<html>error</html>'))).toBe(true);
        expect(looksLikeHtmlOrJsonPayload(toBuffer('<?xml version="1.0"?>'))).toBe(true);
        expect(looksLikeHtmlOrJsonPayload(toBuffer(' {"error":"bad"}'))).toBe(true);
        expect(looksLikeHtmlOrJsonPayload(toBuffer('["err"]'))).toBe(true);
        expect(looksLikeHtmlOrJsonPayload(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]).buffer)).toBe(false);
    });

    it('finds email compose boundaries safely and guards missing querySelector', () => {
        expect(EMAIL_COMPOSE_BOUNDARY_SELECTOR).toContain('.gmail_signature');
        expect(EMAIL_COMPOSE_BOUNDARY_SELECTOR).toContain('#divRplyFwdMsg');
        const marker = {id: 'Signature'} as unknown as Element;
        const host = {
            querySelector: (selector: string) => (selector === EMAIL_COMPOSE_BOUNDARY_SELECTOR ? marker : null),
        } as unknown as HTMLElement;
        expect(findEmailComposeBoundary(host)).toBe(marker);
        expect(findEmailComposeBoundary({} as HTMLElement)).toBeNull();
        expect(findEmailComposeBoundary({querySelector: () => null} as unknown as HTMLElement)).toBeNull();
    });

    it('pierces Shadow DOM in deepActiveElement with cycle, maxDepth, and stopWhen guards', () => {
        const inner = {} as Element;
        const host = {shadowRoot: {activeElement: inner}} as unknown as Element;
        expect(deepActiveElement({activeElement: host} as unknown as Document)).toBe(inner);
        expect(deepActiveElement({activeElement: null} as unknown as Document)).toBeNull();

        const cycleA: Record<string, unknown> = {};
        const cycleB: Record<string, unknown> = {shadowRoot: {activeElement: cycleA}};
        cycleA.shadowRoot = {activeElement: cycleB};
        expect(deepActiveElement({activeElement: cycleA} as unknown as Document)).toBe(cycleB);

        const blocked = {blocked: true} as unknown as Element;
        expect(deepActiveElement({activeElement: blocked} as unknown as Document, {
            stopWhen: el => el === blocked,
        })).toBeNull();
        expect(deepActiveElement({activeElement: host} as unknown as Document, {
            maxDepth: 1,
        })).toBeNull();
    });
});
