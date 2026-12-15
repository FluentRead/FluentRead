/**
 * @file src/app/background/localModelMessageRuntime.ts
 * 文件职责：为后台消息组合根集中装配浏览器本地模型能力与统一端侧 AI 资源中心的公开处理器。
 * 主要内容：保持本地翻译、朗读、端侧 AI 资源中心与本地伴侣网关的注册顺序与各自独立运行时，降低主消息文件的装配体积。
 * 模块边界：仅调用 feature 与同层 handler 的后台组合出口，不共享模型、缓存、协议或算法，不额外注册 runtime listener。
 */
import {createLocalTranslationBackgroundRuntime} from '@/src/features/local-translation/background/runtime';
import {createLocalTtsBackgroundRuntime} from '@/src/features/local-tts/background/runtime';
import {EDGE_AI_CLEAR_ALL_MESSAGE, EDGE_AI_DOWNLOAD_ACTION_MESSAGE, EDGE_AI_HUB_SNAPSHOT_MESSAGE, EDGE_AI_PROBE_MIRRORS_MESSAGE} from '@/src/core/edge-ai/types';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createBrowserEdgeAiHubHandlers, type EdgeAiHubMessageContext} from './handlers/edgeAiHub';
import {createLazyBackgroundHandlers} from './lazyMessageHandlers';
import {createLocalCompanionHandler} from './localCompanionRuntime';

export function createLocalModelMessageHandlers<TContext extends EdgeAiHubMessageContext>(): Array<BackgroundMessageHandler<TContext>> {
    return [
        ...createLocalTranslationBackgroundRuntime(),
        ...createLocalTtsBackgroundRuntime(),
        ...createLazyBackgroundHandlers<TContext>(
            [EDGE_AI_HUB_SNAPSHOT_MESSAGE, EDGE_AI_PROBE_MIRRORS_MESSAGE, EDGE_AI_DOWNLOAD_ACTION_MESSAGE, EDGE_AI_CLEAR_ALL_MESSAGE],
            () => createBrowserEdgeAiHubHandlers<TContext>(),
        ),
        createLocalCompanionHandler<TContext>(),
    ];
}
