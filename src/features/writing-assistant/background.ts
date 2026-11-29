/**
 * @file src/features/writing-assistant/background.ts
 * 文件职责：为写作流建立来源校验、有界协议校验、按用途隔离的取消所有权与流式空闲超时控制。
 * 主要内容：每个端口只接收一个有界请求，按文档与用途（main/reference）独立隔离替换关系避免对照译文取消主草稿生成；向运行时传入流活跃回调以覆盖思考增量，空闲超时（35s）略高于底层运行时（30s）使真实停滞先记录 timeout 用量，并设总上限超时（120s）。
 * 模块边界：不读密钥或浏览器全局；由应用层注入配置就绪、资格和生成函数。
 */
import {z} from 'zod';
import {isProtocolInputObject} from '@/src/core/messaging/validation';
import {
    WRITING_ACTIONS,
    WRITING_CUSTOM_PROMPT_MAX_LENGTH,
    WRITING_LENGTHS,
    WRITING_SITES,
    WRITING_TONES,
    isWritingLanguage,
    normalizeWritingCustomPrompt,
    normalizeWritingLanguage,
    normalizeWritingLength,
    normalizeWritingTone,
} from '@/src/core/config/writing';
import type {WritingProgress, WritingRequest, WritingResponse, WritingStreamMessage} from './types';

export interface WritingSender {id?: string; url?: string; documentId?: string; tab?: {id?: number; url?: string; incognito?: boolean}; frameId?: number}
export interface WritingPort {
    name: string; sender?: WritingSender;
    onMessage: {addListener(fn: (message: unknown) => void): void; removeListener(fn: (message: unknown) => void): void};
    onDisconnect: {addListener(fn: () => void): void; removeListener(fn: () => void): void};
    postMessage(message: WritingStreamMessage): void;
}

const IDLE_TIMEOUT_MS = 35000;
const HARD_TIMEOUT_MS = 120000;

// Keep the transport's UTF-16 limits when Zod counts Unicode code points.
const boundedText = (limit: number) => z.string().refine(value => value.length <= limit);

const requestSchema = z.strictObject({
    type: z.literal('fluentReadWriting'),
    action: z.literal('run'),
    requestId: z.string().regex(/^[\w.:-]{1,128}$/u),
    purpose: z.enum(['main', 'reference']).optional(),
    intent: z.string().refine(value => WRITING_ACTIONS.some(item => item.id === value)),
    instruction: boundedText(2000),
    draft: boundedText(12000),
    context: boundedText(12000),
    language: boundedText(32).refine(isWritingLanguage).transform(normalizeWritingLanguage),
    tone: z.string().refine(value => WRITING_TONES.some(item => item.value === value)).transform(value => normalizeWritingTone(value)),
    length: z.string().refine(value => WRITING_LENGTHS.some(item => item.value === value)).prefault('auto').transform(normalizeWritingLength),
    customPrompt: boundedText(WRITING_CUSTOM_PROMPT_MAX_LENGTH).regex(/^[^\u0000-\u001f\u007f]*$/u).optional().transform(value => value ? normalizeWritingCustomPrompt(value) : undefined),
    site: z.enum(WRITING_SITES).optional(),
});

export const parseWritingRequest = (value: unknown): WritingRequest | null => {
    if (!isProtocolInputObject(value)) return null;
    const parsed = requestSchema.safeParse(value);
    return parsed.success ? parsed.data as WritingRequest : null;
};

export function createWritingHandler(deps: {
    extensionId: string; optionsUrl: string; ready: Promise<unknown>;
    eligibility(sender: WritingSender): string | undefined;
    run(request: WritingRequest, signal: AbortSignal, progress: (value: WritingProgress) => void, sender: WritingSender, onActivity?: () => void): Promise<WritingResponse>;
}) {
    const active = new Set<{sender: WritingSender; owner: string; request: WritingRequest | undefined; cancel(mayRecover?: () => boolean): void}>();
    return {
        cancelAll(predicate?: (request: WritingRequest) => boolean, mayRecover?: () => boolean) {
            for (const entry of [...active]) if (!predicate || predicate(entry.request!)) entry.cancel(mayRecover);
        },
        cancelTab(tabId: number) { for (const entry of [...active]) if (entry.sender.tab?.id === tabId) entry.cancel(); },
        connect(port: WritingPort) {
            if (port.name !== 'fluentReadWritingStream') return;
            const sender = port.sender ?? {};
            const baseOwner = [sender.tab?.id ?? null, sender.frameId ?? 0, sender.documentId ?? sender.url ?? ''];
            const trusted = sender.id === deps.extensionId && (
                sender.url?.split(/[?#]/u)[0] === deps.optionsUrl
                || (Number.isSafeInteger(sender.tab?.id) && sender.tab!.id! >= 0 && /^https?:\/\//u.test(sender.url ?? '')));
            let finished = false;
            let cancelling = false;
            let started = false;
            let requestId = '';
            const controller = new AbortController();
            let idleTimer: ReturnType<typeof setTimeout> | undefined;
            let hardTimer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = () => {
                finished = true;
                clearTimeout(idleTimer); idleTimer = undefined;
                clearTimeout(hardTimer); hardTimer = undefined;
                active.delete(entry);
                port.onMessage.removeListener(onMessage);
                port.onDisconnect.removeListener(disconnect);
            };
            const post = (value: WritingStreamMessage) => { try { port.postMessage(value); } catch { disconnect(); } };
            const finish = (response: WritingResponse) => {
                if (finished) return;
                post({type: 'result', requestId, response}); cleanup();
            };
            const disconnect = () => { cancelling = true; controller.abort(); cleanup(); };
            const triggerTimeout = () => {
                cancelling = true;
                controller.abort();
                finish({success: false, error: '生成超时，请重试', errorCode: 'timeout'});
            };
            const resetIdleTimer = () => {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(triggerTimeout, IDLE_TIMEOUT_MS);
            };
            const entry = {sender, owner: '', request: undefined as WritingRequest | undefined, cancel(mayRecover?: () => boolean) {
                if (finished || cancelling) return;
                cancelling = true;
                controller.abort();
                let recover = false;
                try {recover = Boolean(mayRecover && entry.request?.intent === 'translate' && !deps.eligibility(sender) && mayRecover());} catch { /* 无法确认所有权时不重试。 */ }
                finish({
                    success: false,
                    error: '已停止生成',
                    errorCode: recover ? 'configuration-changed' : 'aborted',
                    cancelled: true,
                    ...(recover ? {reason: 'configuration-changed' as const} : {}),
                });
            }};
            const onMessage = (raw: unknown) => {
                if (started || finished) return;
                started = true;
                if (raw && typeof raw === 'object' && 'requestId' in raw && typeof raw.requestId === 'string') requestId = raw.requestId.slice(0, 128);
                const request = parseWritingRequest(raw);
                if (!trusted || !request) { finish({success: false, error: '无效的写作请求', errorCode: 'invalid-request'}); return; }
                const purpose = request.purpose ?? 'main';
                const owner = JSON.stringify([...baseOwner, purpose]);
                entry.owner = owner;
                entry.request = request;
                // 同一 document 的同用途通道（主草稿或对照译文）替换旧请求，互不取消对方。
                for (const other of [...active]) if (other.owner === owner) other.cancel();
                if (active.size >= 4) { finish({success: false, error: '正在处理其他写作请求，请稍后重试', errorCode: 'unavailable'}); return; }
                active.add(entry);
                hardTimer = setTimeout(triggerTimeout, HARD_TIMEOUT_MS);
                resetIdleTimer();
                void (async () => {
                    try {
                        await deps.ready;
                        if (finished) return;
                        const blocked = deps.eligibility(sender);
                        if (blocked) { finish({success: false, error: blocked, errorCode: 'unavailable'}); return; }
                        const response = await deps.run(request, controller.signal, progress => {
                            if (finished) return;
                            if (deps.eligibility(sender)) { entry.cancel(); return; }
                            resetIdleTimer();
                            post({type: 'progress', requestId, progress});
                        }, sender, () => { if (!finished) resetIdleTimer(); });
                        if (deps.eligibility(sender)) entry.cancel(); else finish(response);
                    } catch { finish({success: false, error: '生成未完成，请重试', errorCode: 'unknown'}); }
                })();
            };
            port.onMessage.addListener(onMessage); port.onDisconnect.addListener(disconnect);
        },
    };
}
