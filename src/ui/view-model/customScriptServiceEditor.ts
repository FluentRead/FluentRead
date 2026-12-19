/**
 * @file src/ui/view-model/customScriptServiceEditor.ts
 * 文件职责：为脚本翻译服务的创建与编辑表单提供不含凭据的草稿初始化、模板套用、超时换算与补丁收敛纯函数。
 * 主要内容：基于 CustomScriptProvider 契约创建表单草稿，按模板 ID 提取端点与双脚本补丁，处理秒与毫秒之间的输入换算，并在提交编辑时剥离敏感 API Key 字段。
 * 模块边界：仅处理设置表单草稿的纯数据转换，不读写存储、不执行脚本、不修改 Config，也不发起网络请求。
 */
import {
    DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
    type CustomScriptProvider,
    type CustomScriptProviderDraft,
} from '@/src/core/config/customScriptProvider';
import {getCustomScriptTemplate} from '@/src/core/config/customScriptTemplates';

export function createCustomScriptProviderDraft(
    provider?: CustomScriptProvider,
    apiKey = '',
): CustomScriptProviderDraft {
    return {
        name: provider?.name || '',
        endpoint: provider?.endpoint || '',
        apiKey,
        buildRequestScript: provider?.buildRequestScript || '',
        parseResponseScript: provider?.parseResponseScript || '',
        timeoutMs: provider?.timeoutMs ?? DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS,
    };
}

export function applyCustomScriptTemplate(
    templateId: string,
): Partial<CustomScriptProviderDraft> | undefined {
    const template = getCustomScriptTemplate(templateId);
    if (!template) return undefined;
    return {
        endpoint: template.endpoint,
        buildRequestScript: template.buildRequestScript,
        parseResponseScript: template.parseResponseScript,
    };
}

export function formatCustomScriptTimeoutSeconds(timeoutMs: number | string): string {
    return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? String(timeoutMs / 1000) : '';
}

export function parseCustomScriptTimeoutSeconds(raw: string): number {
    const trimmed = raw.trim();
    return trimmed ? Number(trimmed) * 1000 : Number.NaN;
}

export function toCustomScriptProviderPatch(
    value: CustomScriptProviderDraft & {timeoutMs: number},
): Omit<CustomScriptProvider, 'id'> {
    return {
        name: value.name,
        endpoint: value.endpoint,
        buildRequestScript: value.buildRequestScript,
        parseResponseScript: value.parseResponseScript,
        timeoutMs: value.timeoutMs,
    };
}
