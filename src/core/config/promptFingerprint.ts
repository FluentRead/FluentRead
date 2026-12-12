/**
 * @file src/core/config/promptFingerprint.ts
 * 文件职责：为非组合 AI 翻译服务计算提示词与自定义请求体的安全摘要，供前端会话与对比视图识别配置变更。
 * 主要内容：导出 getTranslationPromptConfigFingerprint，在 AI 服务偏离默认 system_role/user_role、开启自定义服务的 omitSystemRole 或配置了非空 customBody 时返回定长 SHA-256 指纹；默认状态与非 AI 服务返回 undefined，避免把私有提示词明文留在前端缓存键或 DOM 身份中。
 * 模块边界：纯配置读取函数，不修改配置、不读写存储，也不处理组合服务的成员连接摘要。
 */
import {defaultOption} from './catalog/prompts';
import {servicesType} from './catalog/serviceTypes';
import {shouldOmitCustomOpenAISystemRole, type CustomOpenAIProvider} from './customOpenAI';
import {sha256Hex} from '@/src/shared/function/sha256';

/** 仅在 AI 服务的提示词或自定义请求体偏离默认时生成安全摘要；字段读取同时建立 Vue 响应式依赖。 */
export function getTranslationPromptConfigFingerprint(config: object, serviceId: string): string | undefined {
    if (!servicesType.isAI(serviceId)) return undefined;
    const source = config as Record<string, unknown>;
    const systemRoleMap = source.system_role as Record<string, string | undefined> | undefined;
    const userRoleMap = source.user_role as Record<string, string | undefined> | undefined;
    const customBodyMap = source.customBody as Record<string, string | undefined> | undefined;
    const customProviders = Array.isArray(source.customOpenAIProviders)
        ? source.customOpenAIProviders as readonly CustomOpenAIProvider[]
        : undefined;
    const omitSystemRole = shouldOmitCustomOpenAISystemRole(customProviders, serviceId);
    const systemRole = omitSystemRole ? '' : (systemRoleMap?.[serviceId] || defaultOption.system_role);
    const userRole = userRoleMap?.[serviceId] || defaultOption.user_role;
    const customBody = servicesType.isUseCustomBody(serviceId) ? (customBodyMap?.[serviceId]?.trim() || '') : '';
    if (!omitSystemRole && systemRole === defaultOption.system_role && userRole === defaultOption.user_role && !customBody) {
        return undefined;
    }
    return `prompt-v1:${sha256Hex(JSON.stringify([omitSystemRole ? true : systemRole, userRole, customBody]))}`;
}
