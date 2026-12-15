/**
 * @file src/app/offscreen/messageRouter.ts
 * 文件职责：组合并分派发送到扩展自有 Offscreen DOM 页面的可信运行时消息，为翻译、TTS、图片 OCR、视频转写、读音标注与端侧 AI 资源中心提供统一消息入口与卸载清理。
 * 主要内容：导出 OffscreenSendResponse、OffscreenMessageDependencies、OffscreenMessageListener 与 createOffscreenMessageListener，全局强制校验同扩展且无 tab 的发送方身份，通过类型路由表聚合各子路由并在 dispose() 时统一释放所有路由在途 AbortController、音频句柄与计时器。
 * 模块边界：路由器不创建 Audio/Worker、不调用 browser.offscreen，也不实现具体翻译或推理算法；各域参数校验与取消纪律由同级 routes/* 模块承接。
 */

import {OFFSCREEN_READY_MESSAGE_TYPE} from '@/src/platform/offscreen/client';
import {createEdgeAiRoutes} from './routes/edgeAiRoutes';
import {createImageRoutes} from './routes/imageRoutes';
import {createMediaAndHighlightRoutes} from './routes/mediaAndHighlightRoutes';
import {
    disposeOffscreenRoutes,
    isRecord,
    isTrustedOffscreenSender,
    type OffscreenMessageDependencies,
    type OffscreenRouteMap,
    type OffscreenSendResponse,
} from './routes/shared';
import {createTranslationRoutes} from './routes/translationRoutes';
import {createTtsRoutes} from './routes/ttsRoutes';

export type {OffscreenMessageDependencies, OffscreenSendResponse};

export type OffscreenMessageListener = ((
    message: unknown,
    sender: unknown,
    sendResponse: OffscreenSendResponse,
) => boolean) & {
    dispose(): void;
};

/** 静态路由 Offscreen 消息；全局校验可信扩展发送方，未知或非对象消息不会占用其他 runtime listener。 */
export function createOffscreenMessageListener(dependencies: OffscreenMessageDependencies): OffscreenMessageListener {
    const routeGroups: OffscreenRouteMap[] = [
        createTtsRoutes(dependencies),
        createTranslationRoutes(dependencies),
        createImageRoutes(dependencies),
        createMediaAndHighlightRoutes(dependencies),
        createEdgeAiRoutes(dependencies),
    ];
    const routes: OffscreenRouteMap = Object.assign({
        [OFFSCREEN_READY_MESSAGE_TYPE]: (_message, _sender, sendResponse) => {
            sendResponse({success: true, ready: true});
            return true;
        },
    } as OffscreenRouteMap, ...routeGroups);

    const listener = (message: unknown, sender: unknown, sendResponse: OffscreenSendResponse): boolean => {
        if (!isRecord(message) || typeof message.type !== 'string') return false;
        if (message.target !== 'offscreen') return false;
        const handler = Object.hasOwn(routes, message.type) ? routes[message.type] : undefined;
        if (!handler) return false;
        if (!isTrustedOffscreenSender(sender, dependencies.runtimeId)) {
            sendResponse({success: false, error: 'Offscreen 消息发送方无效'});
            return true;
        }
        return handler(message, sender, sendResponse);
    };

    return Object.assign(listener, {
        dispose: () => {
            for (const group of routeGroups) disposeOffscreenRoutes(group);
        },
    });
}
