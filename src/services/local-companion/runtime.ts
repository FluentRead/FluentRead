/**
 * @file src/services/local-companion/runtime.ts
 * 文件职责：为扩展后台的设置和推理共用同一个伴侣连接、能力缓存和故障冷却窗口。
 * 主要内容：首次使用时装配回环客户端与设备本地配对、偏好存储。
 * 模块边界：不注册消息、不访问网页，不把令牌写入通用配置。
 */
import {
    LOCAL_COMPANION_PAIRING_STORAGE_KEY as pairingKey,
    LOCAL_COMPANION_PREFS_STORAGE_KEY as prefsKey,
    normalizeLocalCompanionPreferences,
} from '@/src/core/config/localCompanion';
import {createLocalCompanionClient} from '@/src/platform/local-companion/client';
import {createLocalCompanionRouter} from './router';

function createRuntime() {
    const storage = browser.storage.local;
    const client = createLocalCompanionClient({
        browserTarget: import.meta.env.BROWSER,
        tokenStore: {
            async read() {
                const token = (await storage.get(pairingKey))[pairingKey];
                return typeof token === 'string' && token.length <= 256 ? token : undefined;
            },
            write: token => storage.set({[pairingKey]: token}),
            clear: () => storage.remove(pairingKey),
        },
    });
    const router = createLocalCompanionRouter({
        client,
        prefsStore: {
            async read() {
                return normalizeLocalCompanionPreferences((await storage.get(prefsKey))[prefsKey]);
            },
            write: next => storage.set({[prefsKey]: next}),
        },
    });
    return {client, router};
}

let runtime: ReturnType<typeof createRuntime> | undefined;

export function getLocalCompanion() {
    return runtime ??= createRuntime();
}
