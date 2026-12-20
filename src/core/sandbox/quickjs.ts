/**
 * @file src/core/sandbox/quickjs.ts
 * 文件职责：提供基于随包 QuickJS WASM 虚拟机的通用安全脚本执行器，与浏览器运行时和宿主对象完全隔离。
 * 主要内容：实现参数名白名单校验、通过 VM 全局句柄注入 JSON 零源码插值、`undefined` 信封安全序列化、内存/栈/输入/输出/超时熔断及稳定错误码 `SandboxError`。
 * 模块边界：位于 src/core 纯沙箱执行层，仅依赖 quickjs-emscripten-core 与随包 WASM 变体，不访问浏览器 API、DOM、网络或配置存储。
 */

import {newQuickJSWASMModuleFromVariant} from 'quickjs-emscripten-core';
import release from '@jitl/quickjs-wasmfile-release-sync';

export type SandboxErrorCode =
    | 'INVALID_PARAM_NAME'
    | 'SCRIPT_TOO_LARGE'
    | 'INPUT_TOO_LARGE'
    | 'INVALID_INPUT'
    | 'TIMEOUT'
    | 'EXECUTION_FAILED'
    | 'OUTPUT_TOO_LARGE';

export class SandboxError extends Error {
    readonly code: SandboxErrorCode;

    constructor(code: SandboxErrorCode, message: string) {
        super(message);
        this.name = 'SandboxError';
        this.code = code;
    }
}

export interface QuickJsSandboxLimits {
    maxScriptLength: number;
    maxInputBytes: number;
    maxOutputLength: number;
    memoryLimitBytes: number;
    maxStackSizeBytes: number;
    timeoutMs: number;
}

export interface QuickJsExecutionRequest {
    script: string;
    params: readonly string[];
    args: readonly unknown[];
    filename?: string;
    limits?: Partial<QuickJsSandboxLimits>;
}

export const DEFAULT_SANDBOX_LIMITS: Readonly<QuickJsSandboxLimits> = Object.freeze({
    maxScriptLength: 16 * 1024,
    maxInputBytes: 256 * 1024,
    maxOutputLength: 64 * 1024,
    memoryLimitBytes: 16 * 1024 * 1024,
    maxStackSizeBytes: 256 * 1024,
    timeoutMs: 100,
});

const MAX_PARAM_COUNT = 8;
const PARAM_NAME_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,31}$/u;
const FORBIDDEN_PARAM_NAMES = new Set([
    '__proto__',
    'prototype',
    'constructor',
    'eval',
    'arguments',
    'globalThis',
    'this',
    'return',
    'function',
    'var',
    'let',
    'const',
    'class',
    'new',
    'delete',
    'void',
    'typeof',
    'in',
    'instanceof',
    'default',
    'import',
    'export',
    'await',
    'yield',
]);

const UNDEFINED_ENVELOPE = '{"defined":false}';
const DEFINED_ENVELOPE_PREFIX = '{"defined":true,"value":';
const SANDBOX_UTF8_ENCODER = new TextEncoder();

const SANDBOX_BOOTSTRAP_CODE = `(function(){
"use strict";
var names = JSON.parse(globalThis.__FR_SANDBOX_NAMES__);
var rawArgs = JSON.parse(globalThis.__FR_SANDBOX_ARGS__);
var code = globalThis.__FR_SANDBOX_CODE__;
delete globalThis.__FR_SANDBOX_NAMES__;
delete globalThis.__FR_SANDBOX_ARGS__;
delete globalThis.__FR_SANDBOX_CODE__;
var args = rawArgs.map(function(entry){ return entry.d ? entry.v : undefined; });
var fn = names.length ? new Function(names.join(","), '"use strict";\\n' + code + '\\n') : new Function('"use strict";\\n' + code + '\\n');
var out = fn.apply(undefined, args);
if (out === undefined) return '${UNDEFINED_ENVELOPE}';
var serialized = JSON.stringify(out);
if (serialized === undefined) throw new TypeError('Sandbox return value is not JSON-serializable');
return '${DEFINED_ENVELOPE_PREFIX}' + serialized + '}';
})()`;

let modulePromise: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;

function validateParamNames(params: readonly string[], argsLength: number): void {
    if (params.length > MAX_PARAM_COUNT || params.length !== argsLength) {
        throw new SandboxError('INVALID_PARAM_NAME', 'Sandbox parameter list length mismatch or exceeds limit');
    }
    const seen = new Set<string>();
    for (const name of params) {
        if (!PARAM_NAME_RE.test(name) || FORBIDDEN_PARAM_NAMES.has(name) || seen.has(name)) {
            throw new SandboxError('INVALID_PARAM_NAME', `Disallowed or duplicate sandbox parameter: ${name}`);
        }
        seen.add(name);
    }
}

function serializeSandboxArgs(args: readonly unknown[], maxInputBytes: number): string {
    const envelopes = args.map((arg) => {
        if (arg === undefined) return {d: 0};
        if (typeof arg === 'function' || typeof arg === 'symbol') {
            throw new SandboxError('INVALID_INPUT', 'Sandbox arguments must be JSON-serializable');
        }
        return {d: 1, v: arg};
    });
    let serialized: string;
    try {
        serialized = JSON.stringify(envelopes);
    } catch {
        throw new SandboxError('INVALID_INPUT', 'Sandbox arguments must be JSON-serializable');
    }
    if (serialized.length > maxInputBytes
        || (serialized.length * 3 > maxInputBytes && SANDBOX_UTF8_ENCODER.encode(serialized).byteLength > maxInputBytes)) {
        throw new SandboxError('INPUT_TOO_LARGE', 'Sandbox input exceeds byte limit');
    }
    return serialized;
}

/** 在受限 QuickJS WASM 实例中执行纯脚本，通过全局句柄注入参数并返回 JSON 解码结果或 undefined。 */
export async function runQuickJsSandbox(request: QuickJsExecutionRequest): Promise<unknown> {
    const limits: QuickJsSandboxLimits = {...DEFAULT_SANDBOX_LIMITS, ...request.limits};
    if (request.script.length > limits.maxScriptLength) {
        throw new SandboxError('SCRIPT_TOO_LARGE', 'Sandbox script exceeds maximum length');
    }
    validateParamNames(request.params, request.args.length);
    const serializedArgs = serializeSandboxArgs(request.args, limits.maxInputBytes);
    const serializedNames = JSON.stringify(request.params);

    modulePromise ??= newQuickJSWASMModuleFromVariant(release).catch((error) => {
        modulePromise = undefined;
        throw error;
    });
    const engine = await modulePromise;
    const runtime = engine.newRuntime();
    runtime.setMemoryLimit(limits.memoryLimitBytes);
    runtime.setMaxStackSize(limits.maxStackSizeBytes);
    const deadline = Date.now() + limits.timeoutMs;
    let timedOut = false;
    runtime.setInterruptHandler(() => {
        if (Date.now() > deadline) {
            timedOut = true;
            return true;
        }
        return false;
    });

    const context = runtime.newContext();
    try {
        const injectString = (key: string, value: string): void => {
            const handle = context.newString(value);
            try {
                context.setProp(context.global, key, handle);
            } finally {
                handle.dispose();
            }
        };
        injectString('__FR_SANDBOX_NAMES__', serializedNames);
        injectString('__FR_SANDBOX_ARGS__', serializedArgs);
        injectString('__FR_SANDBOX_CODE__', request.script);

        const result = context.evalCode(SANDBOX_BOOTSTRAP_CODE, request.filename ?? 'sandbox-script.js');
        if (result.error) {
            result.error.dispose();
            if (timedOut) {
                throw new SandboxError('TIMEOUT', 'Sandbox script execution timed out');
            }
            throw new SandboxError('EXECUTION_FAILED', 'Sandbox script failed or exceeded its limits');
        }

        try {
            const rawEnvelope = context.getString(result.value);
            if (rawEnvelope === UNDEFINED_ENVELOPE) return undefined;
            const payload = rawEnvelope.slice(DEFINED_ENVELOPE_PREFIX.length, -1);
            if (payload.length > limits.maxOutputLength) {
                throw new SandboxError('OUTPUT_TOO_LARGE', 'Sandbox script output exceeds maximum length');
            }
            return JSON.parse(payload);
        } finally {
            result.value.dispose();
        }
    } finally {
        context.dispose();
        runtime.dispose();
    }
}
