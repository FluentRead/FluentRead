/**
 * @file src/services/translation/modelThinking.ts
 *
 * 文件职责：集中描述各供应商与模型的 Thinking 能力边界，并将统一的模型级 Thinking 偏好转换为已确认支持的请求字段。
 * 主要内容：提供协议解析、带 512 条有界冻结缓存的模型能力查询（effort / toggle / generic / unsupported）、档位收敛与请求体改写，覆盖 DeepSeek Chat/Responses、通义混合思考模型、智谱 GLM 4.5–5.3、阶跃 Step 3.7 Flash、Gemini 各代、Claude 自适应与预算思考、豆包 2.1、Kimi K2.5/K2.6、OpenAI/Azure 推理模型、OpenRouter 统一 reasoning.effort 以及通用 OpenAI-compatible 网关的显式档位透传。
 * 模块边界：本文件只提供纯能力描述与公开请求 payload 变换，不读取全局配置、不发起网络请求；未知兼容模型在默认或历史布尔偏好下保持原样，自定义请求体仍由模板层最后合并并拥有覆盖权。
 */

import {services} from '@/src/core/config/catalog';
import {getCustomOpenAIProvider, isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import type {TranslationProviderConfigSnapshot} from './types';
import {
    MODEL_THINKING_EFFORTS,
    isModelThinkingEffort,
    isModelThinkingPreferenceEnabled,
    type ModelThinkingEffort,
    type ModelThinkingPreference,
} from '@/src/core/config/modelThinking';

export type ModelThinkingProtocol =
    | 'openai-chat'
    | 'deepseek-chat'
    | 'deepseek-responses'
    | 'tongyi-chat'
    | 'gemini-generate-content'
    | 'claude-messages';

export type ModelThinkingEffect = 'auto' | 'toggle' | 'effort' | 'minimum' | 'mandatory' | 'unsupported';

export type ModelThinkingControlKind = 'effort' | 'toggle' | 'generic' | 'unsupported';

export interface ModelThinkingCapability {
    kind: ModelThinkingControlKind;
    defaultMode: 'off' | 'auto';
    canDisable: boolean;
    efforts: readonly ModelThinkingEffort[];
    minimumEffort?: ModelThinkingEffort;
    defaultActiveEffort?: ModelThinkingEffort;
    parameterHint?: string;
}

export interface ModelThinkingApplication {
    effect: ModelThinkingEffect;
    payload: Record<string, unknown>;
}

export interface ApplyModelThinkingInput {
    protocol: ModelThinkingProtocol;
    service: string;
    model: string;
    preference?: ModelThinkingPreference;
    localEndpoint?: boolean;
}

type CustomConnection = Pick<TranslationProviderConfigSnapshot, 'proxy' | 'customOpenAIProviders' | 'custom' | 'customBody'>;

function isLoopbackOrLanIpv4(hostname: string): boolean {
    const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u);
    if (!match) return false;
    const a = Number(match[1]);
    const b = Number(match[2]);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 识别本机 loopback 或 RFC1918 局域网 HTTP(S) 推理端点，排除形如 localhost.example.org 的远端域名。 */
export function isLoopbackOrLanEndpoint(endpoint: string | undefined): boolean {
    const trimmed = endpoint?.trim();
    if (!trimmed) return false;
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const hostname = url.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || isLoopbackOrLanIpv4(hostname);
}

/** 识别支持思考开关的常见本地混合/推理模型家族。 */
export function isLocalHybridReasoningModel(model: string): boolean {
    const normalized = model.trim().toLowerCase();
    if (!normalized) return false;
    const bareName = normalized.slice(normalized.lastIndexOf('/') + 1);
    return /^(?:qwen[34](?!\d)|deepseek-r1|qwq|gpt-oss|glm-4\.5)(?:[-._:/]|$)/u.test(bareName)
        || /(?:thinking|reasoner)/u.test(bareName);
}

/** 判断服务是否为本地推理服务（Ollama、RapidMLX，或指向 loopback/RFC1918 的自定义 OpenAI 端点）。 */
export function isLocalOpenAIService(
    config: Pick<TranslationProviderConfigSnapshot, 'proxy' | 'customOpenAIProviders' | 'custom'>,
    service: string,
): boolean {
    if (service === services.ollama || service === services.rapidmlx) return true;
    if (!isCustomOpenAIProviderId(service)) return false;
    const endpoint = config.proxy[service]?.trim()
        || getCustomOpenAIProvider(config.customOpenAIProviders, service)?.endpoint
        || (service === services.custom ? config.custom : '');
    return isLoopbackOrLanEndpoint(endpoint);
}

/** 只对实测支持 reasoning_effort=none 的本机模型采用直译默认值；远端网关和高级请求体由用户决定。 */
export function isLocalQwenTranslation(config: CustomConnection, service: string, model: string): boolean {
    if (!isCustomOpenAIProviderId(service) || !/^(?:qwen\/)?qwen4-35b-a3b$/iu.test(model.trim())
        || config.customBody[service]?.trim()) return false;
    const endpoint = config.proxy[service]?.trim() || getCustomOpenAIProvider(config.customOpenAIProviders, service)?.endpoint
        || (service === services.custom ? config.custom : '');
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/iu.test(endpoint);
}

const EMPTY_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([]);
const HINT_THINKING_BUDGET = 'generationConfig.thinkingConfig.thinkingBudget';
const HINT_THINKING_LEVEL = 'generationConfig.thinkingConfig.thinkingLevel';
const HINT_OUTPUT_EFFORT = 'output_config.effort';
const HINT_REASONING_DOT_EFFORT = 'reasoning.effort';
const HINT_REASONING_EFFORT = 'reasoning_effort';
const HINT_THINKING_TYPE = 'thinking.type';

const UNSUPPORTED_CAPABILITY: Readonly<ModelThinkingCapability> = Object.freeze({
    kind: 'unsupported',
    defaultMode: 'auto',
    canDisable: false,
    efforts: EMPTY_EFFORTS,
});

const MAX_CAPABILITY_CACHE_SIZE = 512;
const capabilityCache = new Map<string, Readonly<ModelThinkingCapability>>();

const GENERIC_OPENAI_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'minimal', 'low', 'medium', 'high', 'xhigh',
]);

const OPENAI_FULL_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'low', 'medium', 'high', 'xhigh',
]);

const STANDARD_THREE_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'low', 'medium', 'high',
]);

const MINIMAL_TO_HIGH_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'minimal', 'low', 'medium', 'high',
]);

const LOW_HIGH_MAX_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'low', 'high', 'max',
]);

const CLAUDE_ADAPTIVE_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'low', 'medium', 'high', 'max',
]);

const GEMINI_PRO_EFFORTS: readonly ModelThinkingEffort[] = Object.freeze([
    'low', 'high',
]);

const GENERIC_OPENAI_EFFORT_SERVICES = new Set<string>([
    services.openai,
    services.azureOpenai,
    services.newapi,
    services.grok,
    services.groq,
    services.siliconCloud,
    services.api88,
    services.togetherai,
    services.fireworks,
    services.deepinfra,
    services.cerebras,
    services.runcrate,
    services.cloudgpu,
    services.cheaperinference,
    services.cheapaimodel,
    services.opencodeZen,
    services.opencodeGo,
    services.commandcode,
    services.opendesign,
    services.mistral,
    services.infini,
    services.ollama,
    services.rapidmlx,
]);

export function resolveModelThinkingProtocol(
    service: string,
    deepseekApiType?: string,
): ModelThinkingProtocol {
    if (service === services.deepseek) {
        return deepseekApiType === 'responses' ? 'deepseek-responses' : 'deepseek-chat';
    }
    if (service === services.tongyi) return 'tongyi-chat';
    if (service === services.gemini) return 'gemini-generate-content';
    if (service === services.claude) return 'claude-messages';
    return 'openai-chat';
}

/** 将期望档位收敛到目标模型实际支持的最近档位；距离相等时偏向较高档位以保留推理语义。 */
export function clampModelThinkingEffort(
    effort: ModelThinkingEffort,
    supported: readonly ModelThinkingEffort[],
): ModelThinkingEffort {
    if (supported.includes(effort)) return effort;
    const targetRank = MODEL_THINKING_EFFORTS.indexOf(effort);
    let best = supported[0];
    let bestDistance = Math.abs(MODEL_THINKING_EFFORTS.indexOf(best) - targetRank);
    for (let index = 1; index < supported.length; index++) {
        const candidate = supported[index];
        const distance = Math.abs(MODEL_THINKING_EFFORTS.indexOf(candidate) - targetRank);
        if (distance <= bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }
    return best;
}

function withGenerationThinking(
    payload: Record<string, unknown>,
    thinkingConfig: Record<string, unknown>,
): Record<string, unknown> {
    const generationConfig = payload.generationConfig;
    return {
        ...payload,
        generationConfig: {
            ...(generationConfig && typeof generationConfig === 'object' && !Array.isArray(generationConfig)
                ? generationConfig as Record<string, unknown>
                : {}),
            thinkingConfig,
        },
    };
}

function withClaudeOutputEffort(
    payload: Record<string, unknown>,
    effort: ModelThinkingEffort,
): Record<string, unknown> {
    const outputConfig = payload.output_config;
    return {
        ...payload,
        output_config: {
            ...(outputConfig && typeof outputConfig === 'object' && !Array.isArray(outputConfig)
                ? outputConfig as Record<string, unknown>
                : {}),
            effort,
        },
    };
}

function resolveGeminiRule(model: string): {
    capability: ModelThinkingCapability;
    mode: 'budget' | 'level';
    offBudget?: number;
} | undefined {
    const normalized = model.toLowerCase();
    // Image、TTS、Live 等专用模型拥有不同的 Thinking 档位或根本不接受
    // 文本生成字段，不能仅凭主模型前缀套用通用文本模型规则。
    if (/(?:^|-)(?:image|tts|live|audio|native|computer-use)(?:-|$)/u.test(normalized)) {
        return undefined;
    }
    if (/^gemini-2\.5-flash(?:-lite)?(?:-|$)/u.test(normalized)) {
        return {
            mode: 'budget',
            offBudget: 0,
            capability: {
                kind: 'toggle',
                defaultMode: 'off',
                canDisable: true,
                efforts: EMPTY_EFFORTS,
                parameterHint: HINT_THINKING_BUDGET,
            },
        };
    }
    if (/^gemini-2\.5-pro(?:-|$)/u.test(normalized)) {
        return {
            mode: 'budget',
            offBudget: 128,
            capability: {
                kind: 'toggle',
                defaultMode: 'off',
                canDisable: false,
                efforts: EMPTY_EFFORTS,
                parameterHint: HINT_THINKING_BUDGET,
            },
        };
    }
    if (/^gemini-4-argon(?:-|$)/u.test(normalized)
        || /^gemini-3\.(?:7|8)[^/]*flash(?:-lite)?(?:-|$)/u.test(normalized)) {
        return {
            mode: 'level',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: STANDARD_THREE_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_THINKING_LEVEL,
            },
        };
    }
    if (/^gemini-3(?:\.(?:1|5|6))?-flash(?:-lite)?(?:-|$)/u.test(normalized)) {
        return {
            mode: 'level',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: MINIMAL_TO_HIGH_EFFORTS,
                minimumEffort: 'minimal',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_THINKING_LEVEL,
            },
        };
    }
    if (/^gemini-3(?:\.\d+)?[^/]*pro(?:-|$)/u.test(normalized)) {
        return {
            mode: 'level',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: GEMINI_PRO_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'high',
                parameterHint: HINT_THINKING_LEVEL,
            },
        };
    }
    return undefined;
}

type ClaudeThinkingVariant = 'mandatory-adaptive' | 'between-tools' | 'adaptive' | 'budget';

function resolveClaudeRule(model: string): {
    variant: ClaudeThinkingVariant;
    capability: ModelThinkingCapability;
} | undefined {
    const normalized = model.toLowerCase();
    if (/^claude-(?:fable|mythos)-5(?:-|$)/u.test(normalized)
        || /^claude-opus-5-5(?:-|$)/u.test(normalized)) {
        return {
            variant: 'mandatory-adaptive',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: CLAUDE_ADAPTIVE_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'high',
                parameterHint: HINT_OUTPUT_EFFORT,
            },
        };
    }
    if (/^claude-sonnet-5-5(?:-|$)/u.test(normalized)) {
        return {
            variant: 'between-tools',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: CLAUDE_ADAPTIVE_EFFORTS,
                defaultActiveEffort: 'high',
                parameterHint: HINT_OUTPUT_EFFORT,
            },
        };
    }
    if (/^claude-haiku-5-5(?:-|$)/u.test(normalized)
        || /^claude-(?:opus|sonnet)-5(?:-|$)/u.test(normalized)
        || /^claude-(?:opus|sonnet)-4-(?:6|7|8)(?:-|$)/u.test(normalized)) {
        return {
            variant: 'adaptive',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: CLAUDE_ADAPTIVE_EFFORTS,
                defaultActiveEffort: 'high',
                parameterHint: HINT_OUTPUT_EFFORT,
            },
        };
    }
    if (/^claude-(?:haiku|opus|sonnet)-4-5(?:-|$)/u.test(normalized)
        || /^claude-(?:3-7-sonnet|(?:opus|sonnet)-4(?:-(?:0|1|20\d{6}))?)(?:-|$)/u.test(normalized)) {
        return {
            variant: 'budget',
            capability: {
                kind: 'toggle',
                defaultMode: 'off',
                canDisable: true,
                efforts: EMPTY_EFFORTS,
                parameterHint: 'thinking.budget_tokens',
            },
        };
    }
    return undefined;
}

type OpenAIStyleRule =
    | {transport: 'reasoning_effort' | 'openrouter_reasoning'; capability: ModelThinkingCapability}
    | {transport: 'thinking_type'; capability: ModelThinkingCapability};

function resolveOpenRouterRule(model: string): OpenAIStyleRule | undefined {
    if (/^openrouter\/auto$/iu.test(model)) return undefined;
    if (/^google\/gemini-2\.5-flash(?:-lite)?(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: STANDARD_THREE_EFFORTS,
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^google\/gemini-2\.5-pro(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: STANDARD_THREE_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^google\/gemini-3\.(?:5|6)-flash(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: MINIMAL_TO_HIGH_EFFORTS,
                minimumEffort: 'minimal',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^google\/gemini-4-argon(?:-|$)/iu.test(model)
        || /^google\/gemini-3\.(?:7|8)[^/]*flash(?:-lite)?(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: STANDARD_THREE_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^openai\/(?:gpt-6(?:\.2)?-astra|gpt-6\.1-sol)(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: OPENAI_FULL_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'low',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^openai\/(?:gpt-6-sol|gpt-6-luna|gpt-6\.1-terra|gpt-5\.(?:[2-9]|[1-9]\d+))(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: OPENAI_FULL_EFFORTS,
                defaultActiveEffort: 'low',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^openai\/gpt-5\.1(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: STANDARD_THREE_EFFORTS,
                defaultActiveEffort: 'low',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^anthropic\/claude-(?:opus-5\.5|fable-5)(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: OPENAI_FULL_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^anthropic\/claude-(?:(?:haiku|sonnet)-5\.5|(?:opus|sonnet)-(?:5|4\.[678]))(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: true,
                efforts: OPENAI_FULL_EFFORTS,
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    if (/^stepfun\/step-3\.7-flash(?:-|$)/iu.test(model)) {
        return {
            transport: 'openrouter_reasoning',
            capability: {
                kind: 'effort',
                defaultMode: 'off',
                canDisable: false,
                efforts: STANDARD_THREE_EFFORTS,
                minimumEffort: 'low',
                defaultActiveEffort: 'medium',
                parameterHint: HINT_REASONING_DOT_EFFORT,
            },
        };
    }
    return {
        transport: 'openrouter_reasoning',
        capability: {
            kind: 'generic',
            defaultMode: 'auto',
            canDisable: true,
            efforts: GENERIC_OPENAI_EFFORTS,
            parameterHint: HINT_REASONING_DOT_EFFORT,
        },
    };
}

function resolveOpenAICompatibleRule(service: string, model: string): OpenAIStyleRule | undefined {
    if (service === services.openrouter) return resolveOpenRouterRule(model);

    if (service === services.openai || service === services.azureOpenai) {
        if (/^(?:gpt-4|gpt-3\.5|chatgpt-4o|o1-(?:mini|preview))(?:-|\.|$)/iu.test(model)) {
            return undefined;
        }
        if (/^(?:gpt-6(?:\.2)?-astra|gpt-6\.1-sol)(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: false,
                    efforts: OPENAI_FULL_EFFORTS,
                    minimumEffort: 'low',
                    defaultActiveEffort: 'low',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        if (/^(?:gpt-6-sol|gpt-6-luna|gpt-6\.1-terra|gpt-5\.(?:[2-9]|[1-9]\d+))(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: true,
                    efforts: OPENAI_FULL_EFFORTS,
                    defaultActiveEffort: 'low',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        if (/^gpt-5\.1(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: true,
                    efforts: STANDARD_THREE_EFFORTS,
                    defaultActiveEffort: 'low',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        if (/^gpt-5(?:-(?:mini|nano|20\d\d))?(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: false,
                    efforts: MINIMAL_TO_HIGH_EFFORTS,
                    minimumEffort: 'minimal',
                    defaultActiveEffort: 'low',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        if (/^(?:o1|o3(?:-mini)?|o4-mini)(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: false,
                    efforts: STANDARD_THREE_EFFORTS,
                    minimumEffort: 'low',
                    defaultActiveEffort: 'low',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
    }

    if (service === services.zhipu) {
        if (/^glm-5\.3(?:-flash)?(?:-|$)/iu.test(model)) {
            // GLM-5.3 系列强制开启思考，禁用会报错；关闭偏好时改用最低推理档降低翻译延迟。
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: false,
                    efforts: LOW_HIGH_MAX_EFFORTS,
                    minimumEffort: 'low',
                    defaultActiveEffort: 'high',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        if (/^glm-(?:5(?:\.[12]|-turbo)?|4\.[567])(?:-|$)/iu.test(model)) {
            return {
                transport: 'thinking_type',
                capability: {
                    kind: 'toggle',
                    defaultMode: 'off',
                    canDisable: true,
                    efforts: EMPTY_EFFORTS,
                    parameterHint: HINT_THINKING_TYPE,
                },
            };
        }
        return undefined;
    }

    if (service === services.jieyue) {
        if (/^step-3\.7-flash(?:-|$)/iu.test(model)) {
            return {
                transport: 'reasoning_effort',
                capability: {
                    kind: 'effort',
                    defaultMode: 'off',
                    canDisable: false,
                    efforts: STANDARD_THREE_EFFORTS,
                    minimumEffort: 'low',
                    defaultActiveEffort: 'medium',
                    parameterHint: HINT_REASONING_EFFORT,
                },
            };
        }
        return undefined;
    }

    if (service === services.moonshot) {
        if (/^kimi-k2\.(?:5|6)(?:-|$)/iu.test(model)) {
            return {
                transport: 'thinking_type',
                capability: {
                    kind: 'toggle',
                    defaultMode: 'off',
                    canDisable: true,
                    efforts: EMPTY_EFFORTS,
                    parameterHint: HINT_THINKING_TYPE,
                },
            };
        }
        return undefined;
    }

    if (service === services.doubao) {
        if (/^(?:doubao-seed-2-1-(?:lite-260915|pro-260915|turbo-260628)|doubao-seed-(?:1-6|1-8|2-0)(?:-(?:flash|lite|pro|25\d{4}|26\d{4}))*|doubao-seed-evolving)$/iu.test(model)) {
            return {
                transport: 'thinking_type',
                capability: {
                    kind: 'toggle',
                    defaultMode: 'off',
                    canDisable: true,
                    efforts: EMPTY_EFFORTS,
                    parameterHint: HINT_THINKING_TYPE,
                },
            };
        }
        return undefined;
    }

    if (isCustomOpenAIProviderId(service) || GENERIC_OPENAI_EFFORT_SERVICES.has(service)) {
        return {
            transport: 'reasoning_effort',
            capability: {
                kind: 'generic',
                defaultMode: 'auto',
                canDisable: true,
                efforts: GENERIC_OPENAI_EFFORTS,
                parameterHint: HINT_REASONING_EFFORT,
            },
        };
    }

    return undefined;
}

function isConfirmedTongyiHybridModel(model: string): boolean {
    const normalized = model.toLowerCase();
    const isThinkingOnly = /(?:^|-)thinking(?:-|$)/u.test(normalized);
    const isInstructOnly = /(?:^|-)instruct(?:-|$)/u.test(normalized);
    const isConfirmedHybrid = /^qwen3(?:\.\d+)?-(?:flash|plus|max|\d+(?:\.\d+)?b)(?:-|$)/u.test(normalized);
    return !isThinkingOnly && !isInstructOnly && isConfirmedHybrid;
}

function computeModelThinkingCapability(
    protocol: ModelThinkingProtocol,
    service: string,
    model: string,
): ModelThinkingCapability {
    if (protocol === 'deepseek-chat') {
        return {
            kind: 'toggle',
            defaultMode: 'off',
            canDisable: true,
            efforts: EMPTY_EFFORTS,
            parameterHint: HINT_THINKING_TYPE,
        };
    }
    if (protocol === 'deepseek-responses') {
        return {
            kind: 'effort',
            defaultMode: 'off',
            canDisable: true,
            efforts: LOW_HIGH_MAX_EFFORTS,
            defaultActiveEffort: 'high',
            parameterHint: HINT_REASONING_DOT_EFFORT,
        };
    }
    if (protocol === 'tongyi-chat') {
        if (!isConfirmedTongyiHybridModel(model)) return UNSUPPORTED_CAPABILITY;
        return {
            kind: 'toggle',
            defaultMode: 'off',
            canDisable: true,
            efforts: EMPTY_EFFORTS,
            parameterHint: 'enable_thinking',
        };
    }
    if (protocol === 'gemini-generate-content') {
        return resolveGeminiRule(model)?.capability ?? UNSUPPORTED_CAPABILITY;
    }
    if (protocol === 'claude-messages') {
        return resolveClaudeRule(model)?.capability ?? UNSUPPORTED_CAPABILITY;
    }
    return resolveOpenAICompatibleRule(service, model)?.capability ?? UNSUPPORTED_CAPABILITY;
}

export function describeModelThinkingCapability(input: {
    protocol: ModelThinkingProtocol;
    service: string;
    model: string;
}): Readonly<ModelThinkingCapability> {
    const model = input.model.trim();
    if (!model) return UNSUPPORTED_CAPABILITY;
    const cacheKey = `${input.protocol}\u0000${input.service}\u0000${model}`;
    const cached = capabilityCache.get(cacheKey);
    if (cached) return cached;
    const capability = Object.freeze(computeModelThinkingCapability(input.protocol, input.service, model));
    if (capabilityCache.size >= MAX_CAPABILITY_CACHE_SIZE) {
        capabilityCache.clear();
    }
    capabilityCache.set(cacheKey, capability);
    return capability;
}

function applyGeminiThinking(
    payload: Record<string, unknown>,
    model: string,
    preference: ModelThinkingPreference,
): ModelThinkingApplication {
    const rule = resolveGeminiRule(model);
    if (!rule) return {effect: 'unsupported', payload};
    if (preference === 'auto') return {effect: 'auto', payload};

    if (rule.mode === 'budget') {
        const enabled = isModelThinkingPreferenceEnabled(preference);
        const budget = enabled ? -1 : rule.offBudget!;
        return {
            effect: enabled || rule.capability.canDisable ? 'toggle' : 'minimum',
            payload: withGenerationThinking(payload, {thinkingBudget: budget}),
        };
    }

    if (isModelThinkingEffort(preference)) {
        const level = clampModelThinkingEffort(preference, rule.capability.efforts);
        return {effect: 'effort', payload: withGenerationThinking(payload, {thinkingLevel: level})};
    }
    const enabled = isModelThinkingPreferenceEnabled(preference);
    const level = enabled ? rule.capability.defaultActiveEffort! : rule.capability.minimumEffort!;
    return {
        effect: enabled ? 'toggle' : 'minimum',
        payload: withGenerationThinking(payload, {thinkingLevel: level}),
    };
}

function applyClaudeThinking(
    payload: Record<string, unknown>,
    model: string,
    preference: ModelThinkingPreference,
): ModelThinkingApplication {
    const rule = resolveClaudeRule(model);
    if (!rule) return {effect: 'unsupported', payload};
    if (preference === 'auto') return {effect: 'auto', payload};

    if (rule.variant === 'budget') {
        const enabled = isModelThinkingPreferenceEnabled(preference);
        const maximumOutputTokens = typeof payload.max_tokens === 'number'
            ? payload.max_tokens
            : 4096;
        if (enabled && maximumOutputTokens <= 1024) {
            return {effect: 'unsupported', payload};
        }
        return {
            effect: 'toggle',
            payload: {
                ...payload,
                thinking: enabled
                    ? {type: 'enabled', budget_tokens: 1024}
                    : {type: 'disabled'},
            },
        };
    }

    if (rule.variant === 'mandatory-adaptive') {
        const base = {...payload, thinking: {type: 'adaptive'}};
        if (isModelThinkingEffort(preference)) {
            const effort = clampModelThinkingEffort(preference, rule.capability.efforts);
            return {effect: 'mandatory', payload: withClaudeOutputEffort(base, effort)};
        }
        const enabled = isModelThinkingPreferenceEnabled(preference);
        return {
            effect: 'mandatory',
            payload: enabled ? base : withClaudeOutputEffort(base, rule.capability.minimumEffort!),
        };
    }

    if (isModelThinkingEffort(preference)) {
        const effort = clampModelThinkingEffort(preference, rule.capability.efforts);
        return {
            effect: 'effort',
            payload: withClaudeOutputEffort({...payload, thinking: {type: 'adaptive'}}, effort),
        };
    }
    const enabled = isModelThinkingPreferenceEnabled(preference);
    const offType = rule.variant === 'between-tools' ? 'between_tools' : 'disabled';
    return {
        effect: 'toggle',
        payload: {...payload, thinking: {type: enabled ? 'adaptive' : offType}},
    };
}

function applyEffortTransport(
    payload: Record<string, unknown>,
    transport: 'reasoning_effort' | 'openrouter_reasoning',
    value: string,
): Record<string, unknown> {
    return transport === 'openrouter_reasoning'
        ? {...payload, reasoning: {effort: value}}
        : {...payload, reasoning_effort: value};
}

function applyOpenAICompatibleThinking(
    payload: Record<string, unknown>,
    service: string,
    model: string,
    preference: ModelThinkingPreference,
    localEndpoint = false,
): ModelThinkingApplication {
    const rule = resolveOpenAICompatibleRule(service, model);
    if (!rule) return {effect: 'unsupported', payload};
    if (preference === 'auto') return {effect: 'auto', payload};

    if (rule.transport === 'thinking_type') {
        const enabled = isModelThinkingPreferenceEnabled(preference);
        return {effect: 'toggle', payload: {...payload, thinking: {type: enabled ? 'enabled' : 'disabled'}}};
    }

    if (rule.capability.kind === 'generic') {
        const isLocalOff = (preference === false || preference === 'off') && isLocalHybridReasoningModel(model);
        if (isLocalOff && service === services.ollama) {
            return {effect: 'toggle', payload: {...payload, think: false}};
        }
        if (isLocalOff && (service === services.rapidmlx || (localEndpoint && isCustomOpenAIProviderId(service)))) {
            return {
                effect: 'toggle',
                payload: {
                    ...payload,
                    reasoning_effort: 'none',
                    chat_template_kwargs: {enable_thinking: false},
                },
            };
        }
        // 未知通用兼容服务在历史布尔值或未指定具体档位时不猜字段，避免破坏不支持 reasoning_effort 的网关。
        if (typeof preference === 'boolean' || preference === 'on') {
            return {effect: 'unsupported', payload};
        }
        if (preference === 'off') {
            return {effect: 'toggle', payload: applyEffortTransport(payload, rule.transport, 'none')};
        }
        const level = clampModelThinkingEffort(preference, rule.capability.efforts);
        return {effect: 'effort', payload: applyEffortTransport(payload, rule.transport, level)};
    }

    if (isModelThinkingEffort(preference)) {
        const level = clampModelThinkingEffort(preference, rule.capability.efforts);
        return {effect: 'effort', payload: applyEffortTransport(payload, rule.transport, level)};
    }
    const enabled = isModelThinkingPreferenceEnabled(preference);
    if (!enabled) {
        const value = rule.capability.canDisable ? 'none' : rule.capability.minimumEffort!;
        return {
            effect: rule.capability.canDisable ? 'toggle' : 'minimum',
            payload: applyEffortTransport(payload, rule.transport, value),
        };
    }
    return {
        effect: 'toggle',
        payload: applyEffortTransport(payload, rule.transport, rule.capability.defaultActiveEffort!),
    };
}

export function applyModelThinkingPreference(
    payload: Record<string, unknown>,
    input: ApplyModelThinkingInput,
): ModelThinkingApplication {
    const preference: ModelThinkingPreference = input.preference ?? false;
    if (input.protocol === 'deepseek-chat') {
        if (preference === 'auto') return {effect: 'auto', payload};
        const enabled = isModelThinkingPreferenceEnabled(preference);
        return {
            effect: 'toggle',
            payload: {...payload, thinking: {type: enabled ? 'enabled' : 'disabled'}},
        };
    }
    if (input.protocol === 'deepseek-responses') {
        if (preference === 'auto') return {effect: 'auto', payload};
        if (isModelThinkingEffort(preference)) {
            const effort = clampModelThinkingEffort(preference, LOW_HIGH_MAX_EFFORTS);
            return {effect: 'effort', payload: {...payload, reasoning: {effort}}};
        }
        const enabled = isModelThinkingPreferenceEnabled(preference);
        return {
            effect: 'toggle',
            payload: {...payload, reasoning: {effort: enabled ? 'high' : 'none'}},
        };
    }
    if (input.protocol === 'tongyi-chat') {
        if (!isConfirmedTongyiHybridModel(input.model)) return {effect: 'unsupported', payload};
        if (preference === 'auto') return {effect: 'auto', payload};
        return {effect: 'toggle', payload: {...payload, enable_thinking: isModelThinkingPreferenceEnabled(preference)}};
    }
    if (input.protocol === 'gemini-generate-content') {
        return applyGeminiThinking(payload, input.model, preference);
    }
    if (input.protocol === 'claude-messages') {
        return applyClaudeThinking(payload, input.model, preference);
    }
    return applyOpenAICompatibleThinking(payload, input.service, input.model, preference, input.localEndpoint);
}

export {describeModelThinkingCapability as getModelThinkingCapability};
