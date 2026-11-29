/**
 * @file src/features/writing-assistant/reference.ts
 * 文件职责：管理写作正文的按需阅读对照译文，使对照始终对应当前正文、语言与会话并独立于主草稿通道。
 * 主要内容：提供 reference 专用请求构造器，默认停用时不自动触发，支持页内按需开关；以轻量字段比较和轻量缓存键替代 12k 字符串 JSON.stringify，取消过期流、缓存最近五份完整译文并在关闭、编辑或重新起草时隐藏过期对照。
 * 模块边界：不读取 Vue、浏览器或配置，不修改回复正文，也不复制或插入译文；流式通信由调用方注入。
 */
import type {WritingProgress, WritingRequest, WritingResponse} from './types';

export interface WritingReferenceSnapshot {
    session: number; source: string; sourceLanguage: string; language: string; owner: number; active: boolean;
}
export interface WritingReferenceState {
    status: 'idle' | 'loading' | 'success' | 'error' | 'same-language' | 'too-long'; text: string;
}

/** 构造带 purpose: 'reference' 的对照译文请求，确保后台不与主草稿通道相互取消。 */
export function buildWritingReferenceRequest(requestId: string, source: string, language: string): WritingRequest {
    return {
        type: 'fluentReadWriting',
        action: 'run',
        requestId,
        purpose: 'reference',
        intent: 'translate',
        instruction: '',
        draft: source,
        context: '',
        language,
        tone: 'auto',
        length: 'auto',
    };
}

function sameSnapshot(left: WritingReferenceSnapshot | undefined, right: WritingReferenceSnapshot): boolean {
    return Boolean(left)
        && left!.session === right.session
        && left!.owner === right.owner
        && left!.active === right.active
        && left!.sourceLanguage === right.sourceLanguage
        && left!.language === right.language
        && left!.source === right.source;
}

export function createWritingReference(deps: {
    stream(
        source: string,
        language: string,
        handlers: {progress(value: WritingProgress): void; result(value: WritingResponse): void},
        options?: {purpose: 'reference'},
    ): () => void;
    changed(state: WritingReferenceState): void;
    canRecover?(snapshot: WritingReferenceSnapshot): boolean;
}) {
    let current: WritingReferenceSnapshot | undefined;
    let generation = 0;
    let cancel: (() => void) | undefined;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const cache = new Map<string, string>();
    const publish = (status: WritingReferenceState['status'], text = '') => deps.changed({status, text});
    function stop() { generation++; clearTimeout(recoveryTimer); recoveryTimer = undefined; cancel?.(); cancel = undefined; }
    function update(snapshot: WritingReferenceSnapshot, retry = false, automaticRetries = 0) {
        if (disposed) return;
        if (!retry && sameSnapshot(current, snapshot)) return;
        stop();
        if (current?.session !== snapshot.session || current.owner !== snapshot.owner) cache.clear();
        current = {...snapshot};
        if (!snapshot.active || !snapshot.source.trim() || !snapshot.language) { publish('idle'); return; }
        if (snapshot.sourceLanguage === snapshot.language) { publish('same-language'); return; }
        if (snapshot.source.length > 12000) { publish('too-long'); return; }
        const cacheKey = `${snapshot.language}\0${snapshot.source.length}\0${snapshot.source}`;
        const cached = cache.get(cacheKey);
        if (cached !== undefined) { publish('success', cached); return; }
        const owner = generation;
        publish('loading');
        let settled = false;
        try {
            const release = deps.stream(snapshot.source, snapshot.language, {
                progress(value) { if (owner === generation && !settled && value.kind === 'text') publish('loading', value.text); },
                result(value) {
                    if (owner !== generation || settled) return;
                    settled = true; cancel = undefined;
                    if (!value.success && value.cancelled && value.reason === 'configuration-changed' && automaticRetries === 0) {
                        // 等待当前用户动作及 Vue 父子状态交接，再核验原快照是否仍可见。
                        recoveryTimer = setTimeout(() => {
                            recoveryTimer = undefined;
                            if (disposed || owner !== generation || !current || deps.canRecover?.(current) === false) return;
                            update(current, true, 1);
                        }, 0);
                        return;
                    }
                    if (!value.success || !value.text.trim()) { publish('error'); return; }
                    cache.set(cacheKey, value.text);
                    if (cache.size > 5) cache.delete(cache.keys().next().value!);
                    publish('success', value.text);
                },
            }, {purpose: 'reference'});
            if (settled || owner !== generation) release(); else cancel = release;
        } catch { if (owner === generation) { settled = true; publish('error'); } }
    }
    return {
        update,
        retry() { if (current) update(current, true); },
        dispose() { disposed = true; stop(); cache.clear(); },
    };
}
