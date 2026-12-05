/**
 * @file integrations/zotero/nativeItemPane.ts
 * 文件职责：渲染 Zotero 右侧信息栏（ItemPaneManager）中的 FluentRead 原生分区，覆盖文献库视图与 PDF 阅读器视图。
 * 主要内容：以图标优先的紧凑布局呈现当前文献译文状态、一键双语/仅译文翻译、原文↔双语切换、标题与摘要双语悬停高亮、阅读器划词双语卡片及阅读辅助快捷开关。
 * 模块边界：不直接读写文件或发起网络请求，所有数据与动作经回调端口委托给原生控制器。
 */
import type {AttachmentRelation, ItemSummaryMetadata, SelectionTranslateOptions, TranslationSettings, TranslationTask} from './contracts';
import {createSvgIcon} from './icons';
import {ITEM_PANE_CSS, injectScopedStyle} from './nativeStyles';
import {escapeNoteHtml} from './queue';
import {createBilingualInteractiveElement} from './readingAssist';
import {formatServiceDisplayName} from './serviceCatalog';

export interface SelectionSnapshot {
    attachmentID: number;
    text: string;
    translation?: string;
    page?: number;
    loading?: boolean;
    error?: string;
}

export interface ItemPaneCallbacks {
    label(zh: string, en: string): string;
    getSettings(): TranslationSettings;
    updateReadingAssist(patch: Partial<TranslationSettings>): Promise<void>;
    getTaskForAttachment(attachmentID: number): TranslationTask | undefined;
    getActiveCount(): number;
    findRelation(attachmentID: number): Promise<AttachmentRelation>;
    getItemSummary(itemID: number): Promise<ItemSummaryMetadata | undefined>;
    translatePDF(attachmentID: number, output: 'bilingual' | 'translated'): Promise<void>;
    openAttachment(attachmentID: number): Promise<void>;
    pauseTask(taskID: string): Promise<void>;
    resumeTask(taskID: string): Promise<void>;
    cancelTask(taskID: string): Promise<void>;
    saveBilingualNote(taskID: string): Promise<void>;
    saveItemNote?(itemID: number, html: string, tag?: string): Promise<number>;
    peekTranslation?(text: string, options?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>): string | undefined;
    translateText(text: string, options?: SelectionTranslateOptions): Promise<string>;
    getLastSelection(): SelectionSnapshot | undefined;
    copyText(text: string, doc: Document): Promise<boolean>;
    openQueue(): void;
    openPreferences(): void;
}

export interface ItemPaneRenderContext {
    body: HTMLElement;
    item: any;
    tabType?: string;
}

function makeIconButton(
    doc: Document,
    icon: Parameters<typeof createSvgIcon>[1],
    title: string,
    onClick: () => void,
    extraClass = '',
    text?: string,
): HTMLButtonElement {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = `fr-pane-btn ${text ? '' : 'is-icon'} ${extraClass}`.trim();
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.appendChild(createSvgIcon(doc, icon, 14));
    if (text) {
        const span = doc.createElement('span');
        span.textContent = text;
        btn.appendChild(span);
    }
    btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
    });
    return btn;
}

export async function renderNativeItemPane(
    ctx: ItemPaneRenderContext,
    cb: ItemPaneCallbacks,
    isStale: () => boolean,
): Promise<void> {
    const {body, item, tabType} = ctx;
    const doc = body.ownerDocument;
    if (!doc) return;
    injectScopedStyle(doc, 'fluentread-zotero-item-pane-style', ITEM_PANE_CSS);

    const settings = cb.getSettings();
    const t = cb.label;
    const dark = Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    const assistOptions = {
        hoverSentenceHighlight: Boolean(settings.hoverSentenceHighlight),
        informationHighlight: Boolean(settings.informationHighlight),
        informationHighlightDensity: settings.informationHighlightDensity ?? 'medium',
        informationHighlightColor: settings.informationHighlightColor ?? 'rose',
        informationHighlightStyle: settings.informationHighlightStyle ?? 'heatmap',
        readingRuler: Boolean(settings.readingRuler),
        dark,
    };

    const isPdfItem = Boolean(item && !item.deleted && item.isPDFAttachment?.());
    const summary = item ? await cb.getItemSummary(item.id).catch(() => undefined) : undefined;
    if (isStale()) return;

    const primaryPdfID = isPdfItem ? item.id : summary?.attachmentIDs[0];
    const relation: AttachmentRelation = primaryPdfID
        ? await cb.findRelation(primaryPdfID).catch(() => ({isGenerated: false}))
        : {isGenerated: false};
    if (isStale()) return;

    const task = primaryPdfID ? cb.getTaskForAttachment(primaryPdfID) : undefined;
    const root = doc.createElement('div');
    root.className = 'fr-pane';

    // 1. PDF 翻译状态与一键操作卡
    if (primaryPdfID) {
        const card = doc.createElement('div');
        card.className = 'fr-pane-card';
        const topRow = doc.createElement('div');
        topRow.className = 'fr-pane-row';

        const statusEl = doc.createElement('div');
        statusEl.className = 'fr-pane-status';
        const dot = doc.createElement('span');
        dot.className = 'fr-pane-dot';
        const statusText = doc.createElement('span');

        const isActiveTask = task && (task.state === 'running' || task.state === 'queued');
        const rawPct = task && task.total > 0 ? Math.round((task.completed / task.total) * 100) : 0;
        const pct = isActiveTask
            ? (task && task.total > 0 ? Math.min(99, Math.max(1, rawPct)) : 0)
            : Math.min(100, rawPct);
        const readyOutputID = relation.outputAttachmentID ?? task?.outputAttachmentID;

        if (isActiveTask) {
            dot.classList.add('is-running');
            statusText.textContent = task.total > 0
                ? (task.completed >= task.total
                    ? t('导出保存中…', 'Exporting…')
                    : t(`翻译中 ${pct}%`, `Translating ${pct}%`))
                : t('准备中…', 'Preparing…');
        } else if (task?.state === 'paused') {
            statusText.textContent = t(`已暂停 ${pct}%`, `Paused ${pct}%`);
        } else if (task?.state === 'failed') {
            dot.classList.add('is-error');
            statusText.textContent = t('翻译未完成', 'Failed');
        } else if (relation.isGenerated) {
            dot.classList.add('is-ready');
            statusText.textContent = t('当前为译文 PDF', 'Viewing Translation');
        } else if (readyOutputID) {
            dot.classList.add('is-ready');
            statusText.textContent = t('双语 PDF 已就绪', 'Bilingual Ready');
        } else {
            statusText.textContent = t('PDF 未翻译', 'Not Translated');
        }
        statusEl.append(dot, statusText);

        const uiLocale = t('zh-CN', 'en-US');
        const engineChip = doc.createElement('button');
        engineChip.type = 'button';
        engineChip.className = 'fr-pane-chip';
        engineChip.title = `${formatServiceDisplayName(settings, uiLocale, {includeModel: true})} · ${t('点击切换翻译引擎', 'Open engine settings')}`;
        engineChip.textContent = formatServiceDisplayName(settings, uiLocale, {compact: true});
        engineChip.addEventListener('click', () => cb.openPreferences());

        topRow.append(statusEl, engineChip);
        card.appendChild(topRow);

        if (task && (isActiveTask || task.state === 'paused') && task.total > 0) {
            const bar = doc.createElement('div');
            bar.className = 'fr-pane-bar';
            const fill = doc.createElement('i');
            fill.style.width = `${pct}%`;
            bar.appendChild(fill);
            const meta = doc.createElement('div');
            meta.className = 'fr-pane-meta';
            meta.textContent = `${task.completed}/${task.total} · ${task.phase}`;
            card.append(bar, meta);
        }

        const actions = doc.createElement('div');
        actions.className = 'fr-pane-actions';
        if (isActiveTask && task) {
            actions.appendChild(makeIconButton(doc, 'pause', t('暂停', 'Pause'), () => void cb.pauseTask(task.id)));
            actions.appendChild(makeIconButton(doc, 'cancel', t('取消', 'Cancel'), () => void cb.cancelTask(task.id)));
        } else if (task && (task.state === 'paused' || task.state === 'failed')) {
            actions.appendChild(makeIconButton(
                doc,
                task.state === 'failed' ? 'retry' : 'play',
                task.state === 'failed' ? t('重试', 'Retry') : t('继续', 'Resume'),
                () => void cb.resumeTask(task.id),
                'is-primary',
                task.state === 'failed' ? t('重试', 'Retry') : t('继续', 'Resume'),
            ));
            actions.appendChild(makeIconButton(doc, 'cancel', t('取消', 'Cancel'), () => void cb.cancelTask(task.id)));
        } else if (relation.isGenerated && relation.sourceAttachmentID) {
            actions.appendChild(makeIconButton(
                doc,
                'switchDoc',
                t('切换回原版 PDF', 'Switch to Original PDF'),
                () => void cb.openAttachment(relation.sourceAttachmentID!),
                'is-primary',
                t('查看原文', 'Original'),
            ));
        } else if (readyOutputID) {
            actions.appendChild(makeIconButton(
                doc,
                'bilingual',
                t('打开译文 PDF', 'Open Translated PDF'),
                () => void cb.openAttachment(readyOutputID),
                'is-primary',
                t('打开译文', 'Open'),
            ));
            if (task?.state === 'completed' && !task.noteID) {
                actions.appendChild(makeIconButton(
                    doc,
                    'note',
                    t('保存双语笔记', 'Save Bilingual Note'),
                    () => void cb.saveBilingualNote(task.id),
                ));
            }
            actions.appendChild(makeIconButton(
                doc,
                'retry',
                t('重新生成双语 PDF', 'Retranslate PDF'),
                () => void cb.translatePDF(primaryPdfID, 'bilingual'),
            ));
        } else {
            actions.appendChild(makeIconButton(
                doc,
                'bilingual',
                t('翻译为双语对照 PDF', 'Translate to Bilingual PDF'),
                () => void cb.translatePDF(primaryPdfID, 'bilingual'),
                'is-primary',
                t('双语 PDF', 'Bilingual'),
            ));
            actions.appendChild(makeIconButton(
                doc,
                'translate',
                t('仅生成译文 PDF', 'Translate Only PDF'),
                () => void cb.translatePDF(primaryPdfID, 'translated'),
                '',
                t('仅译文', 'Mono'),
            ));
        }
        card.appendChild(actions);
        root.appendChild(card);
    }

    // 2. 阅读器视图：显示最新划词双语卡 + 辅助阅读快捷开关
    const lastSelection = cb.getLastSelection();
    if (tabType === 'reader' && lastSelection && lastSelection.text.trim()) {
        const selCard = doc.createElement('div');
        selCard.className = 'fr-pane-card';
        const selHead = doc.createElement('div');
        selHead.className = 'fr-pane-row';
        const selTitle = doc.createElement('span');
        selTitle.className = 'fr-pane-status';
        selTitle.textContent = lastSelection.page
            ? t(`划词对照 · P.${lastSelection.page}`, `Selection · P.${lastSelection.page}`)
            : t('划词对照', 'Selection');
        const selActs = doc.createElement('div');
        selActs.className = 'fr-pane-actions';
        if (lastSelection.translation) {
            const copyBtn = makeIconButton(doc, 'copy', t('复制译文', 'Copy'), () => {
                void cb.copyText(lastSelection.translation!, doc).then(ok => {
                    if (ok) {
                        copyBtn.replaceChildren(createSvgIcon(doc, 'check', 14));
                        setTimeout(() => copyBtn.replaceChildren(createSvgIcon(doc, 'copy', 14)), 1400);
                    }
                });
            });
            selActs.appendChild(copyBtn);
        }
        selHead.append(selTitle, selActs);
        selCard.appendChild(selHead);

        const bodyWrap = doc.createElement('div');
        bodyWrap.className = 'fr-pane-bi';
        if (lastSelection.loading) {
            const loading = doc.createElement('div');
            loading.className = 'fr-pane-meta';
            loading.textContent = t('正在翻译…', 'Translating…');
            bodyWrap.appendChild(loading);
        } else if (lastSelection.error) {
            const err = doc.createElement('div');
            err.className = 'fr-pane-meta';
            err.textContent = lastSelection.error;
            bodyWrap.appendChild(err);
        } else if (lastSelection.translation) {
            bodyWrap.appendChild(createBilingualInteractiveElement(
                doc,
                lastSelection.text,
                lastSelection.translation,
                assistOptions,
                'stacked',
            ));
        }
        selCard.appendChild(bodyWrap);
        root.appendChild(selCard);
    }

    // 3. 文献库视图：标题与摘要双语对照（命中持久缓存时即时展示，支持复制、存为双语笔记与重译）
    if (tabType !== 'reader' && summary && (summary.title || summary.abstractNote)) {
        const metaCard = doc.createElement('div');
        metaCard.className = 'fr-pane-card';
        const metaHead = doc.createElement('div');
        metaHead.className = 'fr-pane-row';
        const metaLabel = doc.createElement('span');
        metaLabel.className = 'fr-pane-status';
        metaLabel.textContent = t('标题与摘要', 'Title & Abstract');

        const resultHost = doc.createElement('div');
        resultHost.className = 'fr-pane-bi';
        let noteSaved = false;

        const renderMetaResult = (translatedTitle?: string, translatedAbstract?: string) => {
            resultHost.replaceChildren();
            if (translatedTitle) {
                const titleEl = doc.createElement('div');
                titleEl.className = 'fr-pane-meta-title';
                titleEl.textContent = translatedTitle;
                if (summary.title) titleEl.title = summary.title;
                resultHost.appendChild(titleEl);
            }
            if (summary.abstractNote && translatedAbstract) {
                resultHost.appendChild(createBilingualInteractiveElement(
                    doc,
                    summary.abstractNote,
                    translatedAbstract,
                    assistOptions,
                    'stacked',
                ));
            } else if (!translatedTitle && translatedAbstract) {
                const absEl = doc.createElement('div');
                absEl.className = 'fr-bi-target';
                absEl.textContent = translatedAbstract;
                resultHost.appendChild(absEl);
            }

            const metaActions = doc.createElement('div');
            metaActions.className = 'fr-pane-meta-actions';
            const copyPayload = [translatedTitle, translatedAbstract].filter(Boolean).join('\n\n');
            if (copyPayload) {
                const copyBtn = makeIconButton(doc, 'copy', t('复制标题与摘要译文', 'Copy translated title & abstract'), () => {
                    void cb.copyText(copyPayload, doc).then(ok => {
                        if (ok && !isStale()) {
                            copyBtn.replaceChildren(createSvgIcon(doc, 'check', 14));
                            setTimeout(() => {
                                if (!isStale()) copyBtn.replaceChildren(createSvgIcon(doc, 'copy', 14));
                            }, 1400);
                        }
                    });
                });
                metaActions.appendChild(copyBtn);
            }
            if (typeof cb.saveItemNote === 'function') {
                const noteBtn = makeIconButton(doc, 'note', t('保存为双语摘要笔记', 'Save bilingual abstract note'), () => {
                    if (noteSaved) return;
                    const parts: string[] = [];
                    if (summary.title) {
                        parts.push(`<h3>${escapeNoteHtml(summary.title)}</h3>`);
                        if (translatedTitle) parts.push(`<p><strong>${escapeNoteHtml(translatedTitle)}</strong></p>`);
                    }
                    if (summary.abstractNote) {
                        parts.push(`<blockquote><p>${escapeNoteHtml(summary.abstractNote).replace(/\n/gu, '<br/>')}</p></blockquote>`);
                        if (translatedAbstract) parts.push(`<p>${escapeNoteHtml(translatedAbstract).replace(/\n/gu, '<br/>')}</p>`);
                    }
                    const html = `<div>${parts.join('')}</div>`;
                    void cb.saveItemNote!(summary.id, html, 'fluentread:abstract').then(() => {
                        if (!isStale()) {
                            noteSaved = true;
                            noteBtn.replaceChildren(createSvgIcon(doc, 'check', 14));
                        }
                    }).catch(() => undefined);
                });
                if (noteSaved) noteBtn.replaceChildren(createSvgIcon(doc, 'check', 14));
                metaActions.appendChild(noteBtn);
            }
            metaActions.appendChild(makeIconButton(doc, 'retry', t('重新翻译标题与摘要', 'Retranslate title & abstract'), () => {
                runTranslateMeta(true);
            }));
            resultHost.appendChild(metaActions);
        };

        const runTranslateMeta = (bypassCache = false) => {
            noteSaved = false;
            resultHost.replaceChildren();
            const status = doc.createElement('div');
            status.className = 'fr-pane-meta';
            status.textContent = t('正在翻译…', 'Translating…');
            resultHost.appendChild(status);
            const opts: SelectionTranslateOptions = bypassCache ? {bypassCache: true} : {};
            void Promise.all([
                summary.title ? cb.translateText(summary.title, opts) : Promise.resolve(undefined),
                summary.abstractNote ? cb.translateText(summary.abstractNote, opts) : Promise.resolve(undefined),
            ]).then(([translatedTitle, translatedAbstract]) => {
                if (isStale()) return;
                renderMetaResult(translatedTitle, translatedAbstract);
            }).catch(error => {
                if (isStale()) return;
                resultHost.replaceChildren();
                const err = doc.createElement('div');
                err.className = 'fr-pane-meta';
                err.textContent = error instanceof Error ? error.message : t('翻译失败', 'Translation failed');
                resultHost.appendChild(err);
            });
        };

        const translateMetaBtn = makeIconButton(
            doc,
            'translate',
            t('翻译标题与摘要', 'Translate title & abstract'),
            () => runTranslateMeta(false),
            '',
            t('速译', 'Quick'),
        );
        metaHead.append(metaLabel, translateMetaBtn);
        metaCard.append(metaHead, resultHost);

        const cachedTitle = summary.title ? cb.peekTranslation?.(summary.title) : undefined;
        const cachedAbstract = summary.abstractNote ? cb.peekTranslation?.(summary.abstractNote) : undefined;
        if (cachedTitle || cachedAbstract) {
            renderMetaResult(cachedTitle, cachedAbstract);
        }

        root.appendChild(metaCard);
    }

    // 4. 阅读辅助快捷开关（图标化胶囊）
    const assistRow = doc.createElement('div');
    assistRow.className = 'fr-pane-actions';
    assistRow.appendChild(makeIconButton(
        doc,
        'hoverSync',
        t('双语悬停逐句高亮', 'Bilingual Hover Highlight'),
        () => void cb.updateReadingAssist({hoverSentenceHighlight: !settings.hoverSentenceHighlight}),
        settings.hoverSentenceHighlight ? 'is-active' : '',
        t('逐句高亮', 'Pair'),
    ));
    assistRow.appendChild(makeIconButton(
        doc,
        'sparkle',
        t('智能信息高亮（辅助阅读）', 'Smart Info Highlight'),
        () => void cb.updateReadingAssist({informationHighlight: !settings.informationHighlight}),
        settings.informationHighlight ? 'is-active' : '',
        t('重点高亮', 'Focus'),
    ));
    assistRow.appendChild(makeIconButton(
        doc,
        'ruler',
        t('阅读焦点尺（障碍辅助）', 'Reading Focus Ruler'),
        () => void cb.updateReadingAssist({readingRuler: !settings.readingRuler}),
        settings.readingRuler ? 'is-active' : '',
        t('焦点尺', 'Ruler'),
    ));
    root.appendChild(assistRow);

    // 5. 极简底部图标栏（任务队列 + 偏好设置）
    const foot = doc.createElement('div');
    foot.className = 'fr-pane-foot';
    const queueBtn = makeIconButton(doc, 'queue', t('打开翻译任务队列', 'Open Task Queue'), () => cb.openQueue(), '', t('队列', 'Queue'));
    const activeCount = cb.getActiveCount();
    if (activeCount > 0) {
        const badge = doc.createElement('span');
        badge.className = 'fr-pane-badge';
        badge.textContent = String(activeCount);
        queueBtn.appendChild(badge);
    }
    const prefBtn = makeIconButton(doc, 'settings', t('流畅阅读偏好设置', 'FluentRead Preferences'), () => cb.openPreferences());
    foot.append(queueBtn, prefBtn);
    root.appendChild(foot);

    body.replaceChildren(root);
}
