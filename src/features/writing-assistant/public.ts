/**
 * @file src/features/writing-assistant/public.ts
 * 文件职责：提供写作助手的公开内容生命周期、程序化呼出与通用页面释放接口。
 * 主要内容：为支持的网页导出挂载状态、程序化打开与闲置卸载函数，并导出面板显隐桥接注册接口。
 * 模块边界：此入口供内容组合层挂载真实写作能力，后台协议由应用层单独组装。
 */
export {
    mountWritingAssistant,
    unmountWritingAssistant,
    isWritingAssistantMounted,
    openWritingAssistantForActiveEditor,
    releaseGenericWritingAssistant,
    isWritingAssistantActiveOnGenericPage,
} from './content';
export {
    mountWritingShortcut,
    registerWritingPanelController,
    requestOpenWritingForEditor,
    getLastFocusedWritingEditor,
    type WritingPanelController,
    type WritingShortcutDeps,
} from './shortcutRuntime';
