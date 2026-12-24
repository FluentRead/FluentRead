/**
 * @file src/features/writing-assistant/content.ts
 * 文件职责：将写作网页界面挂载到 WXT 管理的隔离 Shadow DOM，并提供程序化呼出与通用页面闲置释放能力。
 * 主要内容：固定宿主身份防止重复挂载，异步挂载失效后立即移除；支持面向当前或最近聚焦编辑框的程序化呼出，并在通用网页收起面板后允许立即卸载以释放页面观察器。
 * 模块边界：只组装 UI 生命周期与呼出协调，不实现模型、编辑器或配置策略；应用注册表控制启停。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {isWritingEligibleUrl, isWritingPage} from '@/src/core/config/writing';
import {isExtensionDisabledOnSite} from '@/src/core/site-rules/domain';
import {createVueShadowUi} from '@/src/platform/shadow-ui/vue';
import {config} from '@/src/services/config/store';
import {
    clearPendingWritingOpenTarget,
    ensureWritingEditorsLoaded,
    getLastFocusedWritingEditor,
    hasWritingPanelController,
    isWritingPanelBusy,
    isWritingPanelOpen,
    registerGenericWritingReleaser,
    registerWritingPanelController,
    requestOpenWritingForEditor,
} from './shortcutRuntime';
import WritingSurface from './ui/WritingSurface.vue';

let mounted: Awaited<ReturnType<typeof createVueShadowUi>> | undefined;
let generation = 0;

export async function mountWritingAssistant(ctx: ContentScriptContext): Promise<void> {
    const owner = ++generation;
    const ui = await createVueShadowUi(ctx, {name: 'fluent-read-writing-assistant', hostId: 'fluent-read-writing-assistant', component: WritingSurface});
    if (owner !== generation) { ui.remove(); return; }
    mounted?.remove();
    mounted = ui;
    registerGenericWritingReleaser(releaseGenericWritingAssistant);
}

export function unmountWritingAssistant(): void {
    generation++;
    clearPendingWritingOpenTarget();
    registerWritingPanelController(null);
    registerGenericWritingReleaser(null);
    mounted?.remove();
    mounted = undefined;
}

export function isWritingAssistantMounted(): boolean {
    return Boolean(mounted);
}

/** 通用网页面板关闭时允许释放写作界面及其页面观察器，一等写作网站保持挂载。 */
export function releaseGenericWritingAssistant(href: string = window.location.href): void {
    if (!isWritingPage(href) && isWritingAssistantMounted()) {
        unmountWritingAssistant();
    }
}

/** 供内容功能注册表判断通用网站上的按需写作实例是否仍处于活跃打开或后台生成保留状态。 */
export function isWritingAssistantActiveOnGenericPage(): boolean {
    if (!isWritingAssistantMounted()) return false;
    return hasWritingPanelController() ? (isWritingPanelOpen() || isWritingPanelBusy()) : true;
}

/** 针对当前聚焦、最近聚焦或一等站点的首个编辑框程序化打开写作助手面板。 */
export async function openWritingAssistantForActiveEditor(
    ctx: ContentScriptContext,
    doc: Document = document,
    href: string = window.location.href,
): Promise<boolean> {
    if (!config.on || !config.writing.enabled || !isWritingEligibleUrl(href)) return false;
    if (isExtensionDisabledOnSite(href, [...config.disabledExtensionDomains, ...config.writing.disabledDomains])) return false;
    await ensureWritingEditorsLoaded();
    const editor = getLastFocusedWritingEditor(doc, href);
    if (!editor) return false;
    requestOpenWritingForEditor(editor);
    if (!isWritingAssistantMounted()) {
        try {
            await mountWritingAssistant(ctx);
        } catch {
            clearPendingWritingOpenTarget();
            return false;
        }
    }
    return true;
}
