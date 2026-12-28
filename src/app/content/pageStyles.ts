/**
 * @file src/app/content/pageStyles.ts
 * 文件职责：为当前顶层文档或受支持邮件子页面安装公共翻译样式，并让用户的译文外观微调随页面样式一起生效与移除。
 * 主要内容：合并双语译文、页面状态和专属范围样式，让词书绘制复用已安装规则而无需再次使整页样式失效；通过 AdoptedStyleSheetPool 优先在开放 ShadowRoot 间零拷贝共享单一 CSSStyleSheet（受限环境自动降级为独立 style 节点），以弱引用登记并 O(1) 同步外观，避免持有已卸载组件；
 * 移除函数退订并删除 document 和开放根内自己的样式，且绑定 WXT context 失效，供各内容组合根在停用、往返缓存暂停和卸载时清理。
 * 模块边界：仅绑定内联 CSS、配置订阅与文档生命周期，不发现候选、不挂载 UI，也不修改宿主样式表；外观 CSS 的生成与节点管理由 translationAppearance 负责。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {config, subscribeConfig} from '@/src/services/config/store';
import translationDisplayStyles from '@/src/ui/styles/translation-display.css?inline';
import pageStyles from './page.css?inline';
import sentenceHighlightStyles from '@/src/ui/styles/bilingual-sentence-highlight.css?inline';
import reencounterStyles from '@/src/ui/styles/vocabulary-reencounter.css?inline';
import {AdoptedStyleSheetPool} from './adoptedStyleSheetPool';
import {syncTranslationAppearanceCss} from './translationAppearance';
import {buildTranslationAppearanceCss} from '@/src/core/config/translationAppearance';
import {subscribeTranslationDocumentStyles, subscribeTranslationStyleRoots} from '@/src/features/full-page-translation/content/public';
import {ensureAppShadowUiDefaults} from './shadowUiDefaults';

export interface InstallPageStylesOptions {
    /** 延后注入文档级 <style> 与共享构造样式表池，直到首次翻译、高亮、词书或显式样式请求。 */
    lazy?: boolean;
}

export const ENSURE_PAGE_STYLES_EVENT = 'fluentread-ensure-page-styles';

export function installPageStyles(ctx: ContentScriptContext, options?: InstallPageStylesOptions): () => void {
    ensureAppShadowUiDefaults();
    const existing = document.getElementById('fluent-read-page-styles');
    if (existing) return () => undefined;
    let baseCss: string | null = null;
    let style: HTMLStyleElement | null = null;
    let appearanceCss = '';
    let shadowPool: AdoptedStyleSheetPool | null = null;
    let installed = false;
    let removed = false;
    let detachInvalidation: (() => void) | undefined;
    const childDocumentCleanups = new Set<() => void>();

    const ensureInstalled = (): void => {
        if (removed || installed) return;
        installed = true;
        baseCss = `${translationDisplayStyles}\n${pageStyles}\n${sentenceHighlightStyles}\n${reencounterStyles}`;
        style = document.createElement('style');
        style.id = 'fluent-read-page-styles';
        style.textContent = baseCss;
        (document.head ?? document.documentElement).appendChild(style);
        appearanceCss = buildTranslationAppearanceCss(config.translationAppearance);
        // CSS 不穿过 ShadowRoot；优先通过文档级共享 CSSStyleSheet 零拷贝挂载到开放根，不支持时回退为独立 style。
        shadowPool = new AdoptedStyleSheetPool(style.ownerDocument, `${baseCss}\n${appearanceCss}`);
        // 外观与页面样式同生共灭：配置变化时已显示和后续出现的译文一起更新，无需重新翻译。
        syncTranslationAppearanceCss(document, appearanceCss);
    };

    const unsubscribeRoots = subscribeTranslationStyleRoots(root => {
        ensureInstalled();
        shadowPool?.attach(root);
    });
    const unsubscribeChildDocuments = subscribeTranslationDocumentStyles((childDoc) => {
        if (childDoc === document) return () => undefined;
        ensureInstalled();
        const mountTarget = childDoc.head ?? childDoc.documentElement;
        if (!mountTarget || !baseCss) return () => undefined;
        const existingChild = childDoc.getElementById('fluent-read-page-styles');
        if (existingChild) return () => undefined;
        const childStyle = childDoc.createElement('style');
        childStyle.id = 'fluent-read-page-styles';
        childStyle.setAttribute('data-fr-translation-owned', 'true');
        childStyle.textContent = baseCss;
        mountTarget.appendChild(childStyle);
        syncTranslationAppearanceCss(childDoc, appearanceCss);
        const unsubscribeAppearance = subscribeConfig((nextConfig) => {
            syncTranslationAppearanceCss(childDoc, buildTranslationAppearanceCss(nextConfig.translationAppearance));
        });
        const cleanupChild = () => {
            childDocumentCleanups.delete(cleanupChild);
            unsubscribeAppearance();
            childStyle.remove();
            syncTranslationAppearanceCss(childDoc, '');
        };
        childDocumentCleanups.add(cleanupChild);
        return cleanupChild;
    });
    const unsubscribe = subscribeConfig((nextConfig) => {
        if (!installed) return;
        const nextAppearanceCss = buildTranslationAppearanceCss(nextConfig.translationAppearance);
        syncTranslationAppearanceCss(document, nextAppearanceCss);
        if (nextAppearanceCss === appearanceCss) return;
        appearanceCss = nextAppearanceCss;
        shadowPool!.updateCss(`${baseCss!}\n${appearanceCss}`);
    });
    const onEnsure = (): void => {
        ensureInstalled();
    };
    if (options?.lazy) {
        document.addEventListener('fluentread-translation-started', onEnsure);
        document.addEventListener(ENSURE_PAGE_STYLES_EVENT, onEnsure);
    } else {
        ensureInstalled();
    }
    const remove = () => {
        if (removed) return;
        removed = true;
        detachInvalidation?.();
        detachInvalidation = undefined;
        document.removeEventListener('fluentread-translation-started', onEnsure);
        document.removeEventListener(ENSURE_PAGE_STYLES_EVENT, onEnsure);
        unsubscribe();
        unsubscribeRoots();
        unsubscribeChildDocuments();
        for (const cleanupChild of Array.from(childDocumentCleanups)) cleanupChild();
        if (installed) {
            shadowPool!.dispose();
            style!.remove();
            syncTranslationAppearanceCss(document, '');
        }
    };
    const detach = ctx.onInvalidated(remove);
    // WXT 返回撤销函数；脚本端旧适配器可返回 void，同步失效时也立即撤销。
    if (typeof detach === 'function') {
        if (removed) detach();
        else detachInvalidation = detach;
    }
    return remove;
}
