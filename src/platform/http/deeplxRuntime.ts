/**
 * @file src/platform/http/deeplxRuntime.ts
 *
 * 文件职责：把 DeepLX core 的 x-fetch 依赖接入统一运行时 HTTP 端口。
 * 主要内容：使用 createXFetch 构造独立 transport，排除浏览器账户凭据后经 runtimeFetch 请求，保留上游 JSON 编码、响应解析和 isXFetchError 语义。
 * 模块边界：仅由构建插件替换 DeepLX core 的依赖入口；不修改全局 fetch、不配置其他 x-fetch 实例，也不决定翻译候选或重试。
 */

/*! @license
MIT License

@deeplx/core 0.3.1 — https://github.com/un-ts/deeplx
Copyright (c) 2020 Peter Stein 2022-present JounQin
x-fetch 0.3.0 — https://github.com/un-ts/x-fetch
Copyright (c) 2021-present UnTS

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

import {runtimeFetch} from './runtime';

export interface XFetchRequestContext {
    url: string;
    method?: string;
    body?: unknown;
    headers: Headers;
    type?: 'json' | 'text' | null;
    query?: Record<string, unknown>;
    [key: string]: unknown;
}

const X_FETCH_ERROR_BRAND = Symbol.for('x-fetch');

export class XFetchError extends Error {
    readonly context: XFetchRequestContext;
    readonly response?: Response;
    readonly data?: unknown;

    constructor(context: XFetchRequestContext, options: {response?: Response; data?: unknown; cause?: unknown}) {
        const causeMessage = options.cause instanceof Error ? options.cause.message : undefined;
        super(causeMessage || (options.response ? options.response.statusText || String(options.response.status) : ''), {
            cause: options.cause,
        });
        this.context = context;
        this.response = options.response;
        this.data = options.data;
    }
}

Object.defineProperty(XFetchError.prototype, X_FETCH_ERROR_BRAND, {value: true});

export function isXFetchError(error: unknown): error is XFetchError {
    return error != null && typeof error === 'object' && X_FETCH_ERROR_BRAND in error;
}

function isPlainBody(value: unknown): value is Record<string, unknown> | unknown[] {
    return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]';
}

function appendQuery(url: string, query: Record<string, unknown> | undefined): string {
    if (!query) return url;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value != null) params.set(key, String(value));
    }
    const search = params.toString();
    return search ? `${url}${url.includes('?') ? '&' : '?'}${search}` : url;
}

async function readResponseData(response: Response, type: 'json' | 'text' | null | undefined, fallback: boolean): Promise<unknown> {
    if (type == null) return undefined;
    let text: string;
    try {
        text = await response.clone().text();
    } catch (error) {
        if (!fallback) throw error;
        return undefined;
    }
    if (type !== 'json') return text;
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    try {
        return JSON.parse(trimmed);
    } catch (error) {
        if (!fallback) throw error;
        return trimmed;
    }
}

export async function xfetch(
    url: string,
    init: {method?: string; body?: unknown; headers?: HeadersInit; type?: 'json' | 'text' | null; query?: Record<string, unknown>; [key: string]: unknown} = {},
): Promise<unknown> {
    const {method = 'GET', body, headers, type = 'json', query, ...rest} = init;
    const headerObj = new Headers(headers);
    const context: XFetchRequestContext = {url, method, body, headers: headerObj, type, query, ...rest};
    const jsonBody = isPlainBody(body);
    if (jsonBody && !headerObj.has('Content-Type')) {
        headerObj.append('Content-Type', 'application/json');
    }
    let response: Response;
    try {
        response = await runtimeFetch(appendQuery(url, query), {
            ...(rest as RequestInit),
            method,
            headers: headerObj,
            body: jsonBody ? JSON.stringify(body) : (body as BodyInit | null | undefined),
            credentials: 'omit',
        });
        if (!response.ok) {
            throw new XFetchError(context, {
                response,
                data: await readResponseData(response, type, true),
            });
        }
    } catch (error) {
        if (isXFetchError(error)) throw error;
        throw new XFetchError(context, {cause: error});
    }
    if (type == null) return response;
    try {
        return await readResponseData(response, type, false);
    } catch (error) {
        throw new XFetchError(context, {
            cause: error,
            response,
            data: await readResponseData(response, type, true),
        });
    }
}
