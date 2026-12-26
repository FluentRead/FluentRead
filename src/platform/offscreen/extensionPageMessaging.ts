/**
 * @file src/platform/offscreen/extensionPageMessaging.ts
 * 文件职责：在 Safari 的同源后台页面与子 iframe 之间传递现有扩展消息。
 * 主要内容：注册文档私有接收端，将 callback 或 Promise 回复适配为共享 Offscreen client 使用的 callback/lastError 契约，缺失接收端交给原有握手重试和重建。
 * 模块边界：只通过浏览器同源 Window 属性访问传输消息，不使用网页 postMessage，不解释业务协议；真实扩展 ID 与发送页面 URL 由调用方的 runtime 和 location 提供。
 */
import type {OffscreenRuntimeApi} from './client';

type PageMessageListener = (message: unknown, sender: {id?: string; url: string}, reply: (response: unknown) => void) => boolean | void | Promise<unknown>;
export interface ExtensionPageMessageTarget {
    __fluentReadExtensionPageMessage?: PageMessageListener;
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
}

const PORT_CLOSED_ERROR_MESSAGE = 'The message port closed before a response was received.';

export function installExtensionPageMessageListener(target: ExtensionPageMessageTarget, listener: PageMessageListener): () => void {
    target.__fluentReadExtensionPageMessage = listener;
    return () => {
        if (target.__fluentReadExtensionPageMessage === listener) delete target.__fluentReadExtensionPageMessage;
    };
}

export function createExtensionPageRuntime(
    getRuntime: () => {readonly id?: string},
    getTarget: () => ExtensionPageMessageTarget | undefined,
    getSenderUrl: () => string,
): OffscreenRuntimeApi & {dispose(): void} {
    type PendingReject = (error: Error) => void;
    interface TargetBucket {
        readonly entries: Set<PendingReject>;
        readonly onDestroy: () => void;
        readonly listening: boolean;
    }

    let lastError: {message: string} | undefined;
    const buckets = new Map<ExtensionPageMessageTarget, TargetBucket>();

    const detachListeners = (target: ExtensionPageMessageTarget, bucket: TargetBucket): void => {
        if (bucket.listening && typeof target.removeEventListener === 'function') {
            target.removeEventListener('pagehide', bucket.onDestroy);
            target.removeEventListener('unload', bucket.onDestroy);
        }
    };

    const rejectBucket = (target: ExtensionPageMessageTarget, bucket: TargetBucket): void => {
        buckets.delete(target);
        detachListeners(target, bucket);
        const callbacks = [...bucket.entries];
        bucket.entries.clear();
        const error = new Error(PORT_CLOSED_ERROR_MESSAGE);
        for (const reject of callbacks) reject(error);
    };

    const trackPending = (target: ExtensionPageMessageTarget, reject: PendingReject): () => void => {
        let bucket = buckets.get(target);
        if (!bucket) {
            const entries = new Set<PendingReject>();
            const listening = typeof target.addEventListener === 'function';
            const onDestroy = () => rejectBucket(target, bucket!);
            bucket = {entries, onDestroy, listening};
            buckets.set(target, bucket);
            if (listening) {
                target.addEventListener!('pagehide', onDestroy);
                target.addEventListener!('unload', onDestroy);
            }
        }
        bucket.entries.add(reject);
        return () => {
            const current = buckets.get(target);
            if (!current) return;
            current.entries.delete(reject);
            if (current.entries.size === 0) {
                buckets.delete(target);
                detachListeners(target, current);
            }
        };
    };

    const dispose = (): void => {
        for (const [target, bucket] of [...buckets.entries()]) {
            rejectBucket(target, bucket);
        }
    };

    return {
        get lastError() { return lastError; },
        dispose,
        sendMessage(message, callback) {
            let replied = false;
            let untrack: (() => void) | undefined;
            const reply = (response: unknown) => {
                if (replied) return;
                replied = true;
                untrack?.();
                callback(response);
            };
            const fail = (error: unknown) => {
                const previous = lastError;
                lastError = {message: error instanceof Error ? error.message : String(error)};
                try { reply(undefined); } finally { lastError = previous; }
            };
            try {
                // 跨源 Window 的属性读取由浏览器拒绝；只有同源扩展文档能够取得接收函数。
                const target = getTarget();
                const listener = target?.__fluentReadExtensionPageMessage;
                if (!target || !listener) {
                    fail(new Error('Could not establish connection. Receiving end does not exist.'));
                    return;
                }
                untrack = trackPending(target, fail);
                const result = listener(message, {id: getRuntime().id, url: getSenderUrl()}, reply);
                if (result && typeof result !== 'boolean') void result.then(reply, fail);
                else if (result !== true) reply(undefined);
            } catch (error) { fail(error); }
        },
    };
}
