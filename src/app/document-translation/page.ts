/**
 * @file src/app/document-translation/page.ts
 * 文件职责：提供文档翻译页面的最小 Vue 挂载函数，把 WXT 页面入口与 DocumentApp 组件及其页面样式连接起来。
 * 主要内容：导入 DocumentApp 与页面样式，创建 Vue 应用并在首次用户交互时按需异步加载 PDF 划词卡片运行时，将选区批注交给文档应用的公开方法；页面卸载同步取消未完成的懒加载并释放运行时资源。
 * 模块边界：这里不处理文件或配置；WXT entrypoint 决定启动时机，文档业务在组件与 feature 中，划词生命周期由 selectionRuntime 管理。
 */
import {createApp} from 'vue';
import DocumentApp from './DocumentApp.vue';
import './document-page.css';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import {ensureAppUiPortsRegistered} from '@/src/app/ui/registerUiPorts';
import type {MaterialSelection} from '@/src/features/vocabulary/material/protocol';

/** 文档翻译 WXT 页面唯一挂载入口。 */
export function mountDocumentTranslationApp(selector: string): void {
    ensureAppUiPortsRegistered();
    const app = createApp(DocumentApp);
    app.use(createUiI18nPlugin({documentRoot: document.body, documentTitleKey: 'metadata.documentTitle'}));
    const owner = app.mount(selector) as unknown as {
        captureDocumentMaterialSelection(range: Range, quote: string): MaterialSelection | undefined;
        markDocumentSelection(range: Range, kind: 'highlight' | 'underline'): boolean;
    };
    let disposed = false;
    let disposeSelection: (() => void) | undefined;
    const detachTriggers = () => {
        document.body.removeEventListener('pointerup', ensureSelectionRuntime);
        document.removeEventListener('selectionchange', ensureSelectionRuntime);
    };
    const ensureSelectionRuntime = () => {
        detachTriggers();
        void import('./selectionRuntime').then(({mountDocumentSelectionTranslation}) => {
            if (disposed) return;
            const selection = mountDocumentSelectionTranslation({
                root: document.body,
                captureMaterial: (range, quote) => owner.captureDocumentMaterialSelection(range, quote),
                markSelection: (range, kind) => owner.markDocumentSelection(range, kind),
            });
            disposeSelection = selection.dispose;
        });
    };
    document.body.addEventListener('pointerup', ensureSelectionRuntime, {passive: true});
    document.addEventListener('selectionchange', ensureSelectionRuntime, {passive: true});
    app.onUnmount(() => {
        disposed = true;
        detachTriggers();
        disposeSelection?.();
    });
}
