/**
 * @file src/app/background/readAlongPortRelay.ts
 * 文件职责：在扩展后台中继 `document.html` 与 Offscreen `ReadAlongStreamPlayer` 之间的轻量 `runtime.Port` 控制指令与 ~100 B JSON 进度事件。
 * 主要内容：监听 `fluentread-read-along` 端口连接，校验入站命令格式并按需拉起 Offscreen 文档，将 `READ_ALONG_ENQUEUE` / `READ_ALONG_CONTROL` 转发至 Offscreen 播放器，同时把 Offscreen 回传的 `READ_ALONG_PROGRESS` / `READ_ALONG_STATE` 按 sessionId 精准分发回对应前端端口；端口断开时自动发送停止清理指令，确保后台无僵尸会话与内存泄漏。
 * 模块边界：本文件属于 app/background 路由装配层，只传递轻量 JSON 指令与状态，绝不传输音频二进制数据，也不直接实例化 AudioContext 或模型 Worker。
 */

import {
    parseReadAlongPortCommand,
    parseReadAlongPortEvent,
    READ_ALONG_PORT_NAME,
    type ReadAlongPortCommand,
    type ReadAlongPortEvent,
} from '@/src/core/messaging/offscreen';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {sendOffscreenRequest} from '@/src/platform/offscreen/requests';

export interface RelayPortLike {
    readonly name: string;
    readonly sender?: {readonly url?: string};
    postMessage(message: ReadAlongPortEvent): void;
    onMessage: {
        addListener(listener: (message: unknown) => void): void;
        removeListener(listener: (message: unknown) => void): void;
    };
    onDisconnect: {
        addListener(listener: () => void): void;
        removeListener(listener: () => void): void;
    };
}

export interface ReadAlongPortRelayDependencies {
    readonly client: OffscreenClient;
    readonly allowedSenderOrigin?: string;
    readonly onConnect: {
        addListener(listener: (port: RelayPortLike) => void): void;
        removeListener(listener: (port: RelayPortLike) => void): void;
    };
    readonly onRuntimeMessage: {
        addListener(listener: (message: unknown, sender?: unknown) => void): void;
        removeListener(listener: (message: unknown, sender?: unknown) => void): void;
    };
}

/** 安装后台 Read-Along 轻量端口中继，返回幂等卸载函数。 */
export function createReadAlongPortRelay(dependencies: ReadAlongPortRelayDependencies): {dispose(): void} {
    const portsBySession = new Map<string, RelayPortLike>();
    const sessionByPort = new Map<RelayPortLike, string>();
    const detachByPort = new Map<RelayPortLike, (fallbackSessionId?: string) => void>();
    const portCleanups = new Set<() => void>();
    let disposed = false;

    const detachAndStopPort = (port: RelayPortLike, fallbackSessionId?: string) => {
        const sessionId = sessionByPort.get(port) ?? fallbackSessionId;
        sessionByPort.delete(port);
        if (sessionId && portsBySession.get(sessionId) === port) {
            portsBySession.delete(sessionId);
            void dependencies.client.sendIfPresent({
                type: 'READ_ALONG_CONTROL',
                sessionId,
                action: 'stop',
            }).catch(() => undefined);
        }
    };

    const forwardToOffscreen = async (command: ReadAlongPortCommand, port: RelayPortLike): Promise<void> => {
        try {
            if (command.type === 'READ_ALONG_ENQUEUE') {
                const {type: _type, ...payload} = command;
                const response = await sendOffscreenRequest(dependencies.client, {
                    type: 'READ_ALONG_ENQUEUE',
                    ...payload,
                }, {timeoutMs: 120_000});
                if (!response.success && !disposed) {
                    port.postMessage({
                        type: 'READ_ALONG_STATE',
                        sessionId: command.sessionId,
                        generation: command.generation,
                        phase: 'error',
                        activeUtteranceId: command.utteranceId,
                        ...(response.errorCode ? {errorCode: response.errorCode} : {}),
                        error: response.error || '流式听读启动失败',
                    });
                }
                return;
            }
            const {type: _type, ...payload} = command;
            await sendOffscreenRequest(dependencies.client, {
                type: 'READ_ALONG_CONTROL',
                ...payload,
            }, {timeoutMs: 15_000});
        } catch (error) {
            if (disposed || command.type !== 'READ_ALONG_ENQUEUE') return;
            try {
                port.postMessage({
                    type: 'READ_ALONG_STATE',
                    sessionId: command.sessionId,
                    generation: command.generation,
                    phase: 'error',
                    activeUtteranceId: command.utteranceId,
                    error: error instanceof Error ? error.message : String(error),
                });
            } catch {
                // 端口已断开时静默丢弃。
            }
        }
    };

    const handleRuntimeMessage = (raw: unknown) => {
        if (disposed) return;
        let event: ReadAlongPortEvent;
        try {
            event = parseReadAlongPortEvent(raw);
        } catch {
            return;
        }
        const target = portsBySession.get(event.sessionId);
        if (!target) return;
        try {
            target.postMessage(event);
        } catch {
            detachByPort.get(target)!(event.sessionId);
        }
    };

    const handleConnect = (port: RelayPortLike) => {
        if (disposed || port.name !== READ_ALONG_PORT_NAME) return;
        if (dependencies.allowedSenderOrigin && port.sender?.url
            && !port.sender.url.startsWith(dependencies.allowedSenderOrigin)) {
            return;
        }

        const onMessage = (raw: unknown) => {
            if (disposed) return;
            let command: ReadAlongPortCommand;
            try {
                command = parseReadAlongPortCommand(raw);
            } catch {
                return;
            }
            const previousSession = sessionByPort.get(port);
            if (previousSession && previousSession !== command.sessionId) {
                portsBySession.delete(previousSession);
            }
            sessionByPort.set(port, command.sessionId);
            portsBySession.set(command.sessionId, port);
            void forwardToOffscreen(command, port);
        };

        const cleanupPort = () => {
            port.onMessage.removeListener(onMessage);
            port.onDisconnect.removeListener(onDisconnect);
            portCleanups.delete(cleanupPort);
            detachByPort.delete(port);
        };

        const detachPort = (fallbackSessionId?: string) => {
            cleanupPort();
            detachAndStopPort(port, fallbackSessionId);
        };

        const onDisconnect = () => detachPort();

        port.onMessage.addListener(onMessage);
        port.onDisconnect.addListener(onDisconnect);
        portCleanups.add(cleanupPort);
        detachByPort.set(port, detachPort);
    };

    dependencies.onConnect.addListener(handleConnect);
    dependencies.onRuntimeMessage.addListener(handleRuntimeMessage);

    return {
        dispose() {
            if (disposed) return;
            disposed = true;
            dependencies.onConnect.removeListener(handleConnect);
            dependencies.onRuntimeMessage.removeListener(handleRuntimeMessage);
            for (const cleanup of Array.from(portCleanups)) cleanup();
            portsBySession.clear();
            sessionByPort.clear();
        },
    };
}
