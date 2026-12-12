/**
 * @file src/app/background/lazyMessageHandlers.ts
 * 文件职责：为后台低频消息处理器提供同步类型占位与首次触发按需实例化的延迟构造封装，并协调冷启动云自动同步闹钟续派。
 * 主要内容：遵循 Chromium MV3 ServiceWorkerGlobalScope 禁止运行时动态 import() 的规范，提供零外部依赖的延迟实例化工厂，在第一轮事件循环同步注册全部消息类型表、首次收到命中消息时才实例化并缓存对应处理器（构造失败自动重试）；同时为冷启动由定时闹钟唤醒的云自动同步记录一次性待执行标记，确保不丢单次调度且热态不重复执行。
 * 模块边界：纯组合辅助模块，不引入浏览器扩展 polyfill 或具体 feature 运行时，也不实现业务逻辑或权限校验。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

const pendingCloudAutoSyncAlarms = new Set<string>();

/** 记录冷启动阶段命中但对应云同步运行时尚未实例化的自动同步闹钟。 */
export function markPendingCloudAutoSyncAlarm(alarmName: string): void {
    pendingCloudAutoSyncAlarms.add(alarmName);
}

/** 在云同步运行时完成闹钟安装后消费一次性待执行标记，补跑唤醒它的本次自动同步。 */
export function consumePendingCloudAutoSyncAlarm(alarmName: string): boolean {
    return pendingCloudAutoSyncAlarms.delete(alarmName);
}

export interface LazySingleBackgroundHandlerHandle<TContext> {
    readonly handler: BackgroundMessageHandler<TContext>;
    isLoaded(): boolean;
    preload(): BackgroundMessageHandler<TContext>;
}

/** 为单一消息类型创建同步占位、按需实例化并缓存结果的后台消息处理器句柄（零动态 import）。 */
export function createLazySingleBackgroundHandlerHandle<TContext>(
    type: string,
    createHandler: () => BackgroundMessageHandler<TContext>,
): LazySingleBackgroundHandlerHandle<TContext> {
    let instance: BackgroundMessageHandler<TContext> | undefined;
    const ensure = (): BackgroundMessageHandler<TContext> => {
        if (!instance) {
            instance = createHandler();
        }
        return instance;
    };
    return {
        isLoaded: () => instance !== undefined,
        preload: ensure,
        handler: {
            type,
            handle(message, context) {
                return ensure().handle(message, context);
            },
        },
    };
}

/** 为单一消息类型创建同步占位、首次命中按需实例化的后台消息处理器。 */
export function createLazySingleBackgroundHandler<TContext>(
    type: string,
    createHandler: () => BackgroundMessageHandler<TContext>,
): BackgroundMessageHandler<TContext> {
    return createLazySingleBackgroundHandlerHandle(type, createHandler).handler;
}

/** 为同一子运行时下的多个消息类型创建共享缓存的按需实例化消息处理器组（零动态 import）。 */
export function createLazyBackgroundHandlers<TContext>(
    types: readonly string[],
    createHandlers: () => readonly BackgroundMessageHandler<TContext>[],
): Array<BackgroundMessageHandler<TContext>> {
    let handlersByType: ReadonlyMap<string, BackgroundMessageHandler<TContext>> | undefined;
    const ensure = (): ReadonlyMap<string, BackgroundMessageHandler<TContext>> => {
        if (!handlersByType) {
            handlersByType = new Map(createHandlers().map((handler) => [handler.type, handler]));
        }
        return handlersByType;
    };
    return types.map((type) => ({
        type,
        handle(message, context) {
            const target = ensure().get(type);
            if (!target) {
                throw new Error(`Lazy background handler not found for message type: ${type}`);
            }
            return target.handle(message, context);
        },
    }));
}
