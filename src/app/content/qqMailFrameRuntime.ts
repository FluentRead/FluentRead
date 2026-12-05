/**
 * @file src/app/content/qqMailFrameRuntime.ts
 * 文件职责：为受支持邮箱的正文 frame 组装翻译，并把全文手势交给顶层会话。
 * 主要内容：将 QQ 旧版与网易免费邮箱的顶层桥接与子文档同步委托给共享的 syncedSubframeRuntime，保持独立消息协议与阅读态判定；网易入口显式传入划词 UI 端口，避免 QQ 共用入口静态引入未使用的 Vue 样式。
 * 模块边界：只在经过后台认证的阅读 frame 激活，不挂载悬浮球等顶层 UI；翻译请求与异步状态由共享 feature 承担。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {ensureContentFeatureMounted} from './featureLifecycle';
import {config} from '@/src/services/config/store';
import {isQqMailLegacyTopUrl, isQqMailReadmailUrl} from '@/src/features/full-page-translation/qqMailFrames';
import {
    isNeteaseMailChildUrl,
    isNeteaseMailReadUrl,
    isNeteaseMailTopUrl,
    NETEASE_MAIL_FRAME_CHANGED_MESSAGE_TYPE,
    NETEASE_MAIL_FRAME_COMMAND_MESSAGE_TYPE,
    NETEASE_MAIL_FRAME_REFRESH_MESSAGE_TYPE,
    NETEASE_MAIL_FRAME_REQUEST_MESSAGE_TYPE,
} from '@/src/features/full-page-translation/neteaseMailFrames';
import {restoreOriginalContent, type PageTranslationInvocation} from '@/src/features/full-page-translation/public';
import {installSyncedTopFrameBridge, startSyncedSubframeApp} from './syncedSubframeRuntime';

type MailFrameKind = 'qq' | 'netease';
export interface MailFrameSelectionUi {
    mount: (ctx: ContentScriptContext) => unknown | PromiseLike<unknown>;
    unmount: () => void;
}
const messageTypes = {
    qq: {changed: 'qqMailFrameChanged', command: 'qqMailFrameCommand', refresh: 'qqMailFrameRefresh', request: 'qqMailFrameRequest'},
    netease: {
        changed: NETEASE_MAIL_FRAME_CHANGED_MESSAGE_TYPE,
        command: NETEASE_MAIL_FRAME_COMMAND_MESSAGE_TYPE,
        refresh: NETEASE_MAIL_FRAME_REFRESH_MESSAGE_TYPE,
        request: NETEASE_MAIL_FRAME_REQUEST_MESSAGE_TYPE,
    },
} as const;

/** 顶层消息仅通过扩展后台到达；页面事件只提示读取真实会话，不能设置快照。 */
function installMailTopFrameBridge(
    kind: MailFrameKind,
    isEnabled: () => boolean,
    signal: AbortSignal,
    readBrowserDefaultFont?: () => boolean,
): ((invocation?: PageTranslationInvocation) => void) | undefined {
    if (!(kind === 'qq' ? isQqMailLegacyTopUrl(window.location.href) : isNeteaseMailTopUrl(window.location.href))) return;
    return installSyncedTopFrameBridge({
        messages: messageTypes[kind],
        isEnabled,
        signal,
        readBrowserDefaultFont,
        isTargetRoute: () => kind === 'qq' || isNeteaseMailReadUrl(window.location.href),
        bindRouteEvents: kind === 'netease'
            ? (notify, routeSignal) => {
                const routeChanged = () => {
                    if (!isNeteaseMailReadUrl(window.location.href)) restoreOriginalContent();
                    notify();
                };
                window.addEventListener('hashchange', routeChanged, {signal: routeSignal});
                document.addEventListener('fluentread-route-change', routeChanged, {signal: routeSignal});
            }
            : undefined,
    });
}

export function installQqMailTopFrameBridge(
    isEnabled: () => boolean,
    signal: AbortSignal,
    readBrowserDefaultFont?: () => boolean,
): ((invocation?: PageTranslationInvocation) => void) | undefined {
    return installMailTopFrameBridge('qq', isEnabled, signal, readBrowserDefaultFont);
}

export function installNeteaseMailTopFrameBridge(
    isEnabled: () => boolean,
    signal: AbortSignal,
    readBrowserDefaultFont?: () => boolean,
): ((invocation?: PageTranslationInvocation) => void) | undefined {
    return installMailTopFrameBridge('netease', isEnabled, signal, readBrowserDefaultFont);
}

/** 子 frame 先读取顶层授权状态，再挂载手势；未匹配的顶层或子页面没有 UI 和输入监听器。 */
async function startMailFrameApp(ctx: ContentScriptContext, kind: MailFrameKind, selectionUi?: MailFrameSelectionUi): Promise<void> {
    if (window.top === window) return;
    const readTopHref = () => {
        if (kind === 'qq') return '';
        try { return window.top?.location.href ?? ''; } catch { return ''; }
    };
    const topHref = readTopHref();
    if (kind === 'qq' ? !isQqMailReadmailUrl(window.location.href)
        : !isNeteaseMailChildUrl(window.location.href, topHref)) return;
    let selectionMountGeneration = 0;
    let activeActivation: AbortController | null = null;
    await startSyncedSubframeApp({
        ctx,
        messages: messageTypes[kind],
        siteHref: () => kind === 'qq' ? window.location.href : readTopHref() || topHref,
        isReadableFrame: kind === 'qq'
            ? undefined
            : () => isNeteaseMailReadUrl(readTopHref())
                && document.designMode !== 'on' && document.body?.isContentEditable !== true
                && !/editor|compose|write|login|urs/iu.test(`${window.frameElement?.id ?? ''} ${window.frameElement?.className ?? ''}`),
        selectionAvailable: kind === 'netease',
        refreshWhenDisabled: kind === 'netease',
        onAvailabilityChange: kind === 'netease' && selectionUi
            ? (available, activation, isAuthorizedEnabled) => {
                activeActivation = activation;
                if (!available || !activation) {
                    selectionMountGeneration += 1;
                    selectionUi.unmount();
                    return;
                }
                const generation = ++selectionMountGeneration;
                if (config.disableSelectionTranslator === true || config.selectionTranslatorMode === 'disabled') {
                    selectionUi.unmount();
                    return;
                }
                void ensureContentFeatureMounted({
                    mount: () => selectionUi.mount(ctx),
                    isMounted: () => Boolean(document.getElementById('fluent-read-selection-translator-container')),
                    isStillDesired: () => activeActivation === activation && isAuthorizedEnabled()
                        && selectionMountGeneration === generation
                        && config.disableSelectionTranslator !== true && config.selectionTranslatorMode !== 'disabled',
                }).catch(() => {
                    if (activeActivation === activation && selectionMountGeneration === generation) selectionUi.unmount();
                });
            }
            : undefined,
    });
}

export function startQqMailFrameApp(ctx: ContentScriptContext): Promise<void> {
    return startMailFrameApp(ctx, 'qq');
}

export function startNeteaseMailFrameApp(ctx: ContentScriptContext, selectionUi: MailFrameSelectionUi): Promise<void> {
    return startMailFrameApp(ctx, 'netease', selectionUi);
}
