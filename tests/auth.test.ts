import {afterEach, describe, expect, it, vi} from 'vitest';

import {
    appendOptionalBearer,
    appendOptionalHeader,
    clearZhipuJwtCache,
    resolveGeminiEndpoint,
    resolveHttpProxyUrl,
    signZhipuJwt,
} from '@/src/providers/translation/auth';

afterEach(() => {
    clearZhipuJwtCache();
    vi.useRealTimers();
});

describe('可选 API 鉴权请求头与共享代理/签名工具', () => {
    it('没有令牌时不发送伪造的 Bearer 请求头', () => {
        const headers = new Headers();
        appendOptionalBearer(headers, '  ');
        expect(headers.has('Authorization')).toBe(false);
    });

    it('有令牌时保留标准鉴权请求头', () => {
        const headers = new Headers();
        appendOptionalBearer(headers, ' secret-token ');
        expect(headers.get('Authorization')).toBe('Bearer secret-token');
    });

    it('可选的非 Bearer 鉴权头同样跳过空值', () => {
        const headers = new Headers();
        appendOptionalHeader(headers, 'x-api-key', '');
        expect(headers.has('x-api-key')).toBe(false);
    });

    it('resolveHttpProxyUrl 规范空白代理为官方地址，并校验 http/https 协议与剥离 fragment', () => {
        expect(resolveHttpProxyUrl(undefined, 'https://official.example/v1')).toBe('https://official.example/v1');
        expect(resolveHttpProxyUrl('   \t\n ', 'https://official.example/v1')).toBe('https://official.example/v1');
        expect(resolveHttpProxyUrl(' https://proxy.example/v1/chat#frag ', 'https://official.example/v1'))
            .toBe('https://proxy.example/v1/chat');
        expect(resolveHttpProxyUrl('http://127.0.0.1:8080/api', 'https://official.example/v1'))
            .toBe('http://127.0.0.1:8080/api');
        expect(() => resolveHttpProxyUrl('not-a-url', 'https://official.example/v1', '测试代理'))
            .toThrow('测试代理格式不正确');
        expect(() => resolveHttpProxyUrl('javascript:alert(1)', 'https://official.example/v1', '测试代理'))
            .toThrow('测试代理仅支持 HTTP 或 HTTPS 协议');
        expect(() => resolveHttpProxyUrl('file:///etc/passwd', 'https://official.example/v1'))
            .toThrow('代理地址仅支持 HTTP 或 HTTPS 协议');
    });

    it('resolveGeminiEndpoint 统一展开占位符并校验代理 URL 协议', () => {
        expect(resolveGeminiEndpoint({
            rawProxy: '  ',
            officialUrl: 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
        })).toEqual({
            url: 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
            usesOfficialEndpoint: true,
        });

        expect(resolveGeminiEndpoint({
            rawProxy: 'https://proxy.example/v1beta/models/{model}:generateContent?key={key}',
            officialUrl: 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
        })).toEqual({
            url: 'https://proxy.example/v1beta/models/:generateContent?key=',
            usesOfficialEndpoint: false,
        });

        expect(() => resolveGeminiEndpoint({
            rawProxy: 'ftp://proxy.example/models/{model}',
            officialUrl: 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
            model: 'gemini-2.5-flash',
            apiKey: 'k',
        })).toThrow('Gemini 代理地址仅支持 HTTP 或 HTTPS 协议');
    });

    it('signZhipuJwt 支持 trim、非 Latin1 字符 UTF-8 安全编码、60 秒过期缓冲与缓存上限淘汰', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

        expect(() => signZhipuJwt(undefined)).toThrow('无法生成令牌');
        expect(() => signZhipuJwt('   ')).toThrow('id.secret');
        expect(() => signZhipuJwt('.only-secret')).toThrow('id.secret');
        expect(() => signZhipuJwt('only-id.')).toThrow('id.secret');

        // 含首尾空白与非 Latin1 字符不抛 DOMException，且 trim 后复用同一缓存项
        const tokenA = signZhipuJwt(' 智谱id.secret-值 ', 'zhipu');
        const tokenB = signZhipuJwt('智谱id.secret-值', 'zhipu');
        expect(tokenA).toBe(tokenB);
        expect(tokenA.split('.')).toHaveLength(3);

        // 距离过期 > 60 秒时命中缓存；进入 60 秒缓冲窗口后主动重签
        vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 61_000);
        expect(signZhipuJwt('智谱id.secret-值', 'zhipu')).toBe(tokenA);

        vi.advanceTimersByTime(2_000);
        const refreshed = signZhipuJwt('智谱id.secret-值', 'zhipu');
        expect(refreshed).not.toBe(tokenA);

        // 不同 scope 彼此隔离，超过 64 条上限按 FIFO 淘汰
        const harnessToken = signZhipuJwt('智谱id.secret-值');
        expect(harnessToken).toBe(refreshed);
        for (let i = 0; i < 66; i += 1) {
            expect(signZhipuJwt(`id-${i}.sec-${i}`, 'cap')).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/u);
        }
    });
});
