/**
 * @file src/core/sandbox/transforms.ts
 * 文件职责：封装面向自定义翻译 Provider 转换与导出模板渲染的受限 QuickJS 沙箱高层调用入口。
 * 主要内容：提供固定参数白名单的 `runProviderTransformScript` 与强制字符串输出的 `runExportTemplateScript`，复用底层 QuickJS 熔断与错误码体系。
 * 模块边界：位于 src/core/sandbox 层，仅编排输入参数绑定与输出形态校验，不发起网络请求或读写扩展存储。
 */

import {
    runQuickJsSandbox,
    SandboxError,
    type QuickJsSandboxLimits,
} from './quickjs';

/** 在 QuickJS 沙箱中执行自定义 Provider 数据转换脚本，仅暴露白名单参数 `input`。 */
export function runProviderTransformScript<TInput = unknown>(
    script: string,
    input: TInput,
    limits?: Partial<QuickJsSandboxLimits>,
): Promise<unknown> {
    return runQuickJsSandbox({
        script,
        params: ['input'],
        args: [input],
        filename: 'provider-transform.js',
        limits,
    });
}

/** 在 QuickJS 沙箱中执行导出模板脚本，仅暴露白名单参数 `context` 并强制校验返回值为字符串。 */
export async function runExportTemplateScript(
    script: string,
    context: Record<string, unknown>,
    limits?: Partial<QuickJsSandboxLimits>,
): Promise<string> {
    const result = await runQuickJsSandbox({
        script,
        params: ['context'],
        args: [context],
        filename: 'export-template.js',
        limits,
    });
    if (typeof result !== 'string') {
        throw new SandboxError('EXECUTION_FAILED', 'Export template script must return a string');
    }
    return result;
}
