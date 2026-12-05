/**
 * @file integrations/zotero/nativeReaderUI.ts
 * 文件职责：构造 Zotero 内置 PDF/EPUB 阅读器的纯图标工具栏按钮、阅读辅助弹层与划词内联翻译卡片。
 * 主要内容：提供无文字冗余的 16px 工具栏图标（智能状态：待译/进度百分比/原文↔双语一键切换）、辅助阅读设置弹层（双语逐句高亮、智能信息高亮、阅读焦点尺），以及阅读器内联划词翻译卡（无需弹窗，一键复制与存为双语笔记）。
 * 模块边界：不直接访问 Zotero 全局，所有宿主动作与翻译请求均通过回调契约注入。
 */
import {INFORMATION_HIGHLIGHT_PALETTES} from '../../src/features/information-highlight/domain/public';
import type {
    AttachmentRelation,
    ReadingHighlightColor,
    ReadingHighlightDensity,
    SelectionTranslateOptions,
    TranslationSettings,
    TranslationTask,
} from './contracts';
import {createBrandBadgeSvg, createSvgIcon} from './icons';
import {injectScopedStyle, READER_STYLE_ID, READER_UI_CSS} from './nativeStyles';
import {createBilingualInteractiveElement} from './readingAssist';
import {detectSmartTargetLanguage} from './settings';

export interface ReaderToolbarCallbacks {
    label(zh: string, en: string): string;
    getSettings(): TranslationSettings;
    updateSettings(patch: Partial<TranslationSettings>): Promise<void>;
    getTaskForAttachment(attachmentID: number): TranslationTask | undefined;
    findRelation(attachmentID: number): Promise<AttachmentRelation>;
    onTranslateClick(attachmentID: number, relation: AttachmentRelation, task?: TranslationTask): void;
    openQueue(): void;
    openPreferences(): void;
}

export interface SelectionPopupCallbacks {
    label(zh: string, en: string): string;
    getSettings(): TranslationSettings;
    translateSelection(text: string, signal: AbortSignal, options?: SelectionTranslateOptions): Promise<string>;
    peekTranslation?(text: string, options?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>): string | undefined;
    saveSelectionNote(attachmentID: number, text: string, translation: string, page?: number): Promise<void>;
    appendGlossary?(source: string, target: string): Promise<{added: boolean}>;
    copyText(text: string, doc: Document): Promise<boolean>;
    onSelectionStateChange(snapshot: {
        attachmentID: number;
        text: string;
        translation?: string;
        page?: number;
        loading?: boolean;
        error?: string;
    }): void;
    openWorkspaceSelection(attachmentID: number, text: string, page?: number): void;
}

const SWATCH_COLORS: readonly ReadingHighlightColor[] = ['rose', 'amber', 'mint', 'blue', 'violet', 'slate'];

function shouldAutoTranslateSelection(text: string): boolean {
    const compact = text.trim();
    if (compact.length < 2) return false;
    return !/^[\d\s.,;:()[\]{}\-+/*=%]+$/u.test(compact);
}

function isEligibleGlossarySelection(text: string): boolean {
    const compact = text.trim();
    return compact.length >= 2 && compact.length <= 64 && !/[\r\n]/u.test(compact);
}

export function buildReaderToolbarControls(
    doc: Document,
    attachmentID: number,
    isGenerated: boolean,
    cb: ReaderToolbarCallbacks,
): {buttons: HTMLButtonElement[]; refresh: () => void; cleanup: () => void} {
    injectScopedStyle(doc, READER_STYLE_ID, READER_UI_CSS);
    const t = cb.label;

    // 按钮 1：翻译 / 双语切换（使用 FluentRead 官方品牌图标 + 极简状态点/进度）
    const translateBtn = doc.createElement('button');
    translateBtn.type = 'button';
    translateBtn.className = 'toolbar-button fluentread-zotero-toolbar fr-z-tb-btn';

    // 按钮 2：阅读辅助（智能高亮 / 双语悬停 / 焦点尺）
    const assistBtn = doc.createElement('button');
    assistBtn.type = 'button';
    assistBtn.className = 'toolbar-button fluentread-zotero-assist-btn fr-z-tb-btn';
    const assistTitle = t('阅读辅助（双语高亮 / 智能高亮 / 焦点尺）', 'Reading Assist (Pair Highlight / Focus / Ruler)');
    assistBtn.title = assistTitle;
    assistBtn.setAttribute('aria-label', assistTitle);

    let cachedRelation: AttachmentRelation = {isGenerated};
    let popover: HTMLElement | undefined;
    let outsideCleanup: (() => void) | undefined;

    const closePopover = () => {
        outsideCleanup?.();
        outsideCleanup = undefined;
        popover?.remove();
        popover = undefined;
        assistBtn.setAttribute('aria-expanded', 'false');
    };

    const renderTranslateButton = () => {
        const task = cb.getTaskForAttachment(attachmentID);
        translateBtn.replaceChildren();
        const isActive = task && (task.state === 'running' || task.state === 'queued');
        if (isActive) {
            translateBtn.classList.add('is-active');
            translateBtn.appendChild(createBrandBadgeSvg(doc, 16));
            if (task.total > 0) {
                const exporting = task.completed >= task.total;
                const pct = exporting
                    ? 99
                    : Math.min(99, Math.max(1, Math.round((task.completed / task.total) * 100)));
                const pctEl = doc.createElement('span');
                pctEl.className = 'fr-z-tb-pct';
                pctEl.textContent = `${pct}%`;
                translateBtn.appendChild(pctEl);
                const tip = exporting
                    ? t('流畅阅读正在导出保存译文 PDF…（点击查看队列）', 'FluentRead exporting translated PDF… (click for queue)')
                    : t(`流畅阅读正在翻译 · ${pct}%（点击查看队列）`, `FluentRead translating · ${pct}% (click for queue)`);
                translateBtn.title = tip;
                translateBtn.setAttribute('aria-label', tip);
            } else {
                const dot = doc.createElement('span');
                dot.className = 'fr-z-tb-dot is-brand';
                translateBtn.appendChild(dot);
                const tip = t('流畅阅读正在准备翻译…（点击查看队列）', 'FluentRead preparing translation… (click for queue)');
                translateBtn.title = tip;
                translateBtn.setAttribute('aria-label', tip);
            }
            return;
        }
        translateBtn.classList.remove('is-active');
        if (cachedRelation.isGenerated && cachedRelation.sourceAttachmentID) {
            translateBtn.appendChild(createSvgIcon(doc, 'switchDoc', 16));
            const tip = t('流畅阅读：切换回原版 PDF', 'FluentRead: Switch to Original PDF');
            translateBtn.title = tip;
            translateBtn.setAttribute('aria-label', tip);
            return;
        }
        translateBtn.appendChild(createBrandBadgeSvg(doc, 16));
        const hasOutput = Boolean(cachedRelation.outputAttachmentID ?? task?.outputAttachmentID);
        if (hasOutput) {
            const dot = doc.createElement('span');
            dot.className = 'fr-z-tb-dot';
            translateBtn.appendChild(dot);
            const tip = t('流畅阅读：打开双语对照 PDF', 'FluentRead: Open Bilingual PDF');
            translateBtn.title = tip;
            translateBtn.setAttribute('aria-label', tip);
        } else {
            const tip = t('流畅阅读：翻译此 PDF', 'FluentRead: Translate this PDF');
            translateBtn.title = tip;
            translateBtn.setAttribute('aria-label', tip);
        }
    };

    const renderAssistButton = () => {
        const s = cb.getSettings();
        const anyAssistOn = Boolean(s.hoverSentenceHighlight || s.informationHighlight || s.readingRuler);
        assistBtn.replaceChildren(createSvgIcon(doc, 'sparkle', 16));
        assistBtn.classList.toggle('is-active', anyAssistOn);
        if (anyAssistOn) {
            const dot = doc.createElement('span');
            dot.className = 'fr-z-tb-dot is-brand';
            assistBtn.appendChild(dot);
        }
    };

    const renderPopoverContent = (panel: HTMLElement) => {
        const s = cb.getSettings();
        panel.replaceChildren();

        const head = doc.createElement('div');
        head.className = 'fr-z-pop-head';
        const title = doc.createElement('span');
        title.className = 'fr-z-pop-title';
        title.append(createSvgIcon(doc, 'sparkle', 14), doc.createTextNode(t('阅读辅助', 'Reading Assist')));
        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'fr-z-act-icon';
        closeBtn.title = t('关闭', 'Close');
        closeBtn.appendChild(createSvgIcon(doc, 'close', 13));
        closeBtn.addEventListener('click', closePopover);
        head.append(title, closeBtn);
        panel.appendChild(head);

        const addSwitchRow = (
            icon: Parameters<typeof createSvgIcon>[1],
            labelText: string,
            checked: boolean,
            onToggle: () => void,
        ) => {
            const row = doc.createElement('div');
            row.className = 'fr-z-pop-row';
            row.setAttribute('role', 'switch');
            row.setAttribute('aria-checked', String(checked));
            row.tabIndex = 0;
            const left = doc.createElement('span');
            left.className = 'fr-z-pop-label';
            left.append(createSvgIcon(doc, icon, 14), doc.createTextNode(labelText));
            const sw = doc.createElement('span');
            sw.className = `fr-z-switch ${checked ? 'is-on' : ''}`;
            row.append(left, sw);
            const trigger = () => {onToggle();};
            row.addEventListener('click', trigger);
            row.addEventListener('keydown', e => {
                if (e.key === 'Enter' || e.key === ' ') {e.preventDefault(); trigger();}
            });
            panel.appendChild(row);
        };

        addSwitchRow(
            'hoverSync',
            t('双语悬停逐句高亮', 'Bilingual Hover Sync'),
            Boolean(s.hoverSentenceHighlight),
            () => void cb.updateSettings({hoverSentenceHighlight: !s.hoverSentenceHighlight}).then(() => {
                renderAssistButton();
                refreshPopover();
            }),
        );

        addSwitchRow(
            'sparkle',
            t('智能信息高亮', 'Smart Info Highlight'),
            Boolean(s.informationHighlight),
            () => void cb.updateSettings({informationHighlight: !s.informationHighlight}).then(() => {
                renderAssistButton();
                refreshPopover();
            }),
        );

        if (s.informationHighlight) {
            const sub = doc.createElement('div');
            sub.className = 'fr-z-pop-sub';
            const densityRow = doc.createElement('div');
            densityRow.className = 'fr-z-pills';
            const densities: Array<{val: ReadingHighlightDensity; label: string}> = [
                {val: 'low', label: t('少', 'Low')},
                {val: 'medium', label: t('适中', 'Med')},
                {val: 'high', label: t('多', 'High')},
            ];
            for (const d of densities) {
                const pill = doc.createElement('button');
                pill.type = 'button';
                pill.className = `fr-z-pill ${(s.informationHighlightDensity ?? 'medium') === d.val ? 'is-active' : ''}`;
                pill.textContent = d.label;
                pill.addEventListener('click', () => {
                    void cb.updateSettings({informationHighlightDensity: d.val}).then(() => {
                        refreshPopover();
                    });
                });
                densityRow.appendChild(pill);
            }
            const swatchRow = doc.createElement('div');
            swatchRow.className = 'fr-z-swatches';
            for (const color of SWATCH_COLORS) {
                const sw = doc.createElement('button');
                sw.type = 'button';
                sw.className = `fr-z-swatch ${(s.informationHighlightColor ?? 'rose') === color ? 'is-active' : ''}`;
                sw.style.background = INFORMATION_HIGHLIGHT_PALETTES[color].swatch;
                sw.title = color;
                sw.setAttribute('aria-label', color);
                sw.addEventListener('click', () => {
                    void cb.updateSettings({informationHighlightColor: color}).then(() => {
                        refreshPopover();
                    });
                });
                swatchRow.appendChild(sw);
            }
            sub.append(densityRow, swatchRow);
            panel.appendChild(sub);
        }

        addSwitchRow(
            'ruler',
            t('阅读焦点尺（障碍辅助）', 'Reading Focus Ruler'),
            Boolean(s.readingRuler),
            () => void cb.updateSettings({readingRuler: !s.readingRuler}).then(() => {
                renderAssistButton();
                refreshPopover();
            }),
        );

        const foot = doc.createElement('div');
        foot.className = 'fr-z-pop-foot';
        const qBtn = doc.createElement('button');
        qBtn.type = 'button';
        qBtn.className = 'fr-z-icon-link';
        qBtn.append(createSvgIcon(doc, 'queue', 13), doc.createTextNode(t('任务队列', 'Queue')));
        qBtn.addEventListener('click', () => {closePopover(); cb.openQueue();});
        const pBtn = doc.createElement('button');
        pBtn.type = 'button';
        pBtn.className = 'fr-z-icon-link';
        pBtn.append(createSvgIcon(doc, 'settings', 13), doc.createTextNode(t('偏好设置', 'Settings')));
        pBtn.addEventListener('click', () => {closePopover(); cb.openPreferences();});
        foot.append(qBtn, pBtn);
        panel.appendChild(foot);
    };

    const positionPopover = (panel: HTMLElement) => {
        const rect = assistBtn.getBoundingClientRect?.();
        const winWidth = doc.defaultView?.innerWidth || 800;
        const winHeight = doc.defaultView?.innerHeight || 600;
        const panelWidth = panel.offsetWidth || 256;
        const rawLeft = rect && (rect.right > 0 || rect.width > 0) ? rect.right - panelWidth : 12;
        const maxLeft = Math.max(8, winWidth - panelWidth - 8);
        const left = Math.max(8, Math.min(maxLeft, Math.round(rawLeft)));
        const minTop = 40;
        const anchorBottom = rect && rect.bottom > 0 ? rect.bottom : 34;
        const preferredTop = Math.max(minTop, Math.round(anchorBottom + 6));
        const maxHeight = Math.max(160, winHeight - minTop - 12);
        panel.style.maxHeight = `${maxHeight}px`;
        const measuredHeight = panel.getBoundingClientRect?.().height || panel.offsetHeight || 220;
        const clampedHeight = Math.min(measuredHeight, maxHeight);
        const maxTop = Math.max(minTop, winHeight - clampedHeight - 8);
        const top = Math.max(minTop, Math.min(maxTop, preferredTop));
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
    };

    const refreshPopover = () => {
        if (!popover) return;
        renderPopoverContent(popover);
        positionPopover(popover);
    };

    const togglePopover = () => {
        if (popover) {closePopover(); return;}
        const panel = doc.createElement('div');
        panel.className = 'fr-z-popover';
        renderPopoverContent(panel);
        (doc.body ?? doc.documentElement)?.appendChild(panel);
        positionPopover(panel);
        popover = panel;
        assistBtn.setAttribute('aria-expanded', 'true');

        const onOutside = (e: Event) => {
            const target = e.target as Node | null;
            if (target && (panel.contains(target) || assistBtn.contains(target))) return;
            closePopover();
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') closePopover();
        };
        const onResize = () => {
            if (popover) positionPopover(popover);
        };
        doc.addEventListener('pointerdown', onOutside, true);
        doc.addEventListener('keydown', onKey, true);
        doc.defaultView?.addEventListener?.('resize', onResize);
        outsideCleanup = () => {
            doc.removeEventListener('pointerdown', onOutside, true);
            doc.removeEventListener('keydown', onKey, true);
            doc.defaultView?.removeEventListener?.('resize', onResize);
        };
    };

    translateBtn.addEventListener('click', () => {
        cb.onTranslateClick(attachmentID, cachedRelation, cb.getTaskForAttachment(attachmentID));
    });
    assistBtn.addEventListener('click', togglePopover);

    let relationLoaded = false;
    let relationInFlight = false;
    let relationQueued = false;
    let lastKnownTaskState: TranslationTask['state'] | undefined;

    const refreshRelation = () => {
        if (relationInFlight) {
            relationQueued = true;
            return;
        }
        relationInFlight = true;
        relationQueued = false;
        void cb.findRelation(attachmentID).then(rel => {
            relationInFlight = false;
            relationLoaded = true;
            cachedRelation = rel;
            renderTranslateButton();
            if (relationQueued) refreshRelation();
        }, () => {
            relationInFlight = false;
            if (relationQueued) refreshRelation();
        });
    };

    const refresh = () => {
        const task = cb.getTaskForAttachment(attachmentID);
        const nextState = task?.state;
        const transitionedToTerminal = nextState !== lastKnownTaskState
            && (nextState === 'completed' || nextState === 'failed' || nextState === 'canceled');
        lastKnownTaskState = nextState;
        renderTranslateButton();
        renderAssistButton();
        if (!relationLoaded || transitionedToTerminal) {
            refreshRelation();
        }
    };
    refresh();

    return {
        buttons: [translateBtn, assistBtn],
        refresh,
        cleanup() {
            closePopover();
            translateBtn.remove();
            assistBtn.remove();
        },
    };
}

/** 构造 Zotero 划词浮层内的零弹窗内联翻译组件。 */
export function buildInlineSelectionWidget(
    doc: Document,
    attachmentID: number,
    text: string,
    page: number | undefined,
    cb: SelectionPopupCallbacks,
): {element: HTMLElement; cleanup: () => void} {
    injectScopedStyle(doc, READER_STYLE_ID, READER_UI_CSS);
    const t = cb.label;
    const settings = cb.getSettings();
    const dark = Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    const initialDir = detectSmartTargetLanguage(text, settings.sourceLanguage, settings.targetLanguage);
    let activeSource = initialDir.effectiveSource;
    let activeTarget = initialDir.effectiveTarget;
    let isReversed = initialDir.autoReversed;
    let layoutMode: 'target-only' | 'stacked' = 'target-only';
    let glossaryState: 'idle' | 'added' | 'exists' = 'idle';

    const win = doc.defaultView as (Window & {
        speechSynthesis?: SpeechSynthesis;
        SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
    }) | null;
    const synth = win?.speechSynthesis;
    const UtteranceCtor = win?.SpeechSynthesisUtterance
        ?? (typeof SpeechSynthesisUtterance !== 'undefined' ? SpeechSynthesisUtterance : undefined);
    const ttsAvailable = Boolean(synth && typeof synth.speak === 'function' && UtteranceCtor);
    let speaking = false;

    const stopSpeech = () => {
        if (!speaking) return;
        speaking = false;
        try {synth?.cancel?.();} catch { /* ignore */ }
    };

    const formatDirectionPill = (): string => {
        const tgt = activeTarget.toLowerCase();
        if (tgt.startsWith('en')) return t('中 → 英', 'ZH → EN');
        if (tgt.startsWith('zh')) return t('英 → 中', 'EN → ZH');
        return `→ ${activeTarget}`;
    };

    const wrap = doc.createElement('div');
    wrap.className = 'fr-z-sel-wrap';

    const bar = doc.createElement('div');
    bar.className = 'fr-z-sel-bar';
    const triggerBtn = doc.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.className = 'fluentread-zotero-selection fr-z-sel-trigger';
    const triggerLabel = t('流畅阅读翻译', 'Translate with FluentRead');
    triggerBtn.title = triggerLabel;
    triggerBtn.setAttribute('aria-label', triggerLabel);
    triggerBtn.appendChild(createBrandBadgeSvg(doc, 16));
    bar.appendChild(triggerBtn);

    const dirPill = doc.createElement('button');
    dirPill.type = 'button';
    dirPill.className = `fr-z-dir-pill${isReversed ? ' is-reversed' : ''}`;
    const updateDirPill = () => {
        dirPill.textContent = formatDirectionPill();
        dirPill.classList.toggle('is-reversed', isReversed);
        const dirTip = t('点击切换翻译方向', 'Click to flip translation direction');
        dirPill.title = dirTip;
        dirPill.setAttribute('aria-label', dirTip);
    };
    updateDirPill();
    bar.appendChild(dirPill);
    wrap.appendChild(bar);

    let card: HTMLElement | undefined;
    let controller: AbortController | undefined;
    let currentTranslation = '';
    let saved = false;
    let disposed = false;

    const ensureCard = (): HTMLElement => {
        if (!card) {
            card = doc.createElement('div');
            card.className = 'fr-z-sel-card';
            wrap.appendChild(card);
        }
        return card;
    };

    const renderTranslatedCard = (translated: string) => {
        const hostCard = ensureCard();
        const s = cb.getSettings();
        hostCard.classList.toggle('is-bilingual', layoutMode === 'stacked');
        hostCard.replaceChildren();
        hostCard.appendChild(createBilingualInteractiveElement(
            doc,
            text,
            translated,
            {
                hoverSentenceHighlight: layoutMode === 'stacked' ? true : Boolean(s.hoverSentenceHighlight),
                informationHighlight: Boolean(s.informationHighlight),
                informationHighlightDensity: s.informationHighlightDensity ?? 'medium',
                informationHighlightColor: s.informationHighlightColor ?? 'rose',
                informationHighlightStyle: s.informationHighlightStyle ?? 'heatmap',
                readingRuler: false,
                dark,
            },
            layoutMode,
        ));

        const actions = doc.createElement('div');
        actions.className = 'fr-z-sel-actions';

        if (isEligibleGlossarySelection(text) && typeof cb.appendGlossary === 'function') {
            const termBtn = doc.createElement('button');
            termBtn.type = 'button';
            termBtn.className = `fr-z-sel-term-btn${glossaryState !== 'idle' ? ' is-done' : ''}`;
            const termTitle = t('添加到学术术语表', 'Add to academic glossary');
            termBtn.title = termTitle;
            termBtn.setAttribute('aria-label', termTitle);
            const renderTermBtn = () => {
                termBtn.classList.toggle('is-done', glossaryState !== 'idle');
                const icon = glossaryState === 'idle' ? 'glossary' : 'check';
                const labelText = glossaryState === 'added'
                    ? t('已加术语', 'Added')
                    : glossaryState === 'exists'
                        ? t('已存在', 'Exists')
                        : t('+ 术语', '+ Term');
                termBtn.replaceChildren(createSvgIcon(doc, icon, 12), doc.createTextNode(labelText));
            };
            renderTermBtn();
            termBtn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                if (glossaryState !== 'idle' || !currentTranslation.trim()) return;
                void cb.appendGlossary!(text.trim(), currentTranslation.trim()).then(result => {
                    if (disposed) return;
                    glossaryState = result.added ? 'added' : 'exists';
                    renderTermBtn();
                }).catch(() => undefined);
            });
            actions.appendChild(termBtn);
        }

        const iconGroup = doc.createElement('div');
        iconGroup.className = 'fr-z-sel-act-group';

        const makeAct = (
            icon: Parameters<typeof createSvgIcon>[1],
            title: string,
            handler: (btn: HTMLButtonElement) => void,
            active = false,
        ) => {
            const b = doc.createElement('button');
            b.type = 'button';
            b.className = `fr-z-act-icon${active ? ' is-active' : ''}`;
            b.title = title;
            b.setAttribute('aria-label', title);
            b.appendChild(createSvgIcon(doc, icon, 14));
            b.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                handler(b);
            });
            return b;
        };

        iconGroup.appendChild(makeAct(
            'bilingual',
            t('切换双语对照', 'Toggle bilingual view'),
            () => {
                layoutMode = layoutMode === 'stacked' ? 'target-only' : 'stacked';
                if (currentTranslation) renderTranslatedCard(currentTranslation);
            },
            layoutMode === 'stacked',
        ));

        iconGroup.appendChild(makeAct('copy', t('复制译文', 'Copy translation'), btn => {
            void cb.copyText(currentTranslation, doc).then(ok => {
                if (ok && !disposed) {
                    btn.classList.add('is-done');
                    btn.replaceChildren(createSvgIcon(doc, 'check', 14));
                    setTimeout(() => {
                        if (!disposed) {
                            btn.classList.remove('is-done');
                            btn.replaceChildren(createSvgIcon(doc, 'copy', 14));
                        }
                    }, 1500);
                }
            });
        }));

        const noteBtn = makeAct('note', t('保存为双语笔记', 'Save bilingual note'), btn => {
            if (saved) return;
            void cb.saveSelectionNote(attachmentID, text, currentTranslation, page).then(() => {
                if (!disposed) {
                    saved = true;
                    btn.classList.add('is-done');
                    btn.replaceChildren(createSvgIcon(doc, 'check', 14));
                }
            }).catch(() => undefined);
        });
        if (saved) {
            noteBtn.classList.add('is-done');
            noteBtn.replaceChildren(createSvgIcon(doc, 'check', 14));
        }
        iconGroup.appendChild(noteBtn);

        if (ttsAvailable) {
            iconGroup.appendChild(makeAct(
                'volume',
                t('朗读原文', 'Read source aloud'),
                btn => {
                    if (speaking) {
                        stopSpeech();
                        btn.classList.remove('is-active');
                        return;
                    }
                    try {
                        synth!.cancel?.();
                        const utterance = new UtteranceCtor!(text);
                        utterance.lang = activeSource && activeSource !== 'auto'
                            ? activeSource
                            : (/\p{Script=Han}/u.test(text) ? 'zh-CN' : 'en-US');
                        utterance.onend = () => {
                            speaking = false;
                            if (!disposed) btn.classList.remove('is-active');
                        };
                        utterance.onerror = () => {
                            speaking = false;
                            if (!disposed) btn.classList.remove('is-active');
                        };
                        speaking = true;
                        btn.classList.add('is-active');
                        synth!.speak(utterance);
                    } catch {
                        speaking = false;
                        btn.classList.remove('is-active');
                    }
                },
                speaking,
            ));
        }

        iconGroup.appendChild(makeAct('retry', t('重新翻译', 'Retranslate'), () => runTranslate(true)));
        iconGroup.appendChild(makeAct('open', t('在工作台打开', 'Open in FluentRead'), () => {
            cb.openWorkspaceSelection(attachmentID, text, page);
        }));

        actions.appendChild(iconGroup);
        hostCard.appendChild(actions);
    };

    const runTranslate = (bypassCache = false) => {
        controller?.abort();
        stopSpeech();
        const active = controller = new AbortController();
        currentTranslation = '';
        saved = false;
        glossaryState = 'idle';
        const translateOpts: SelectionTranslateOptions = {
            sourceLanguage: activeSource,
            targetLanguage: activeTarget,
            bypassCache,
        };

        if (!bypassCache && typeof cb.peekTranslation === 'function') {
            const cached = cb.peekTranslation(text, {
                sourceLanguage: activeSource,
                targetLanguage: activeTarget,
            });
            if (cached) {
                currentTranslation = cached;
                cb.onSelectionStateChange({attachmentID, text, translation: cached, page, loading: false});
                renderTranslatedCard(cached);
                return;
            }
        }

        const hostCard = ensureCard();
        hostCard.replaceChildren();
        const loading = doc.createElement('div');
        loading.className = 'fr-z-sel-loading';
        loading.textContent = t('正在翻译…', 'Translating…');
        hostCard.appendChild(loading);
        cb.onSelectionStateChange({attachmentID, text, page, loading: true});

        void cb.translateSelection(text, active.signal, translateOpts).then(translated => {
            if (disposed || active.signal.aborted || !card) return;
            currentTranslation = translated;
            cb.onSelectionStateChange({attachmentID, text, translation: translated, page, loading: false});
            renderTranslatedCard(translated);
        }).catch(error => {
            if (disposed || active.signal.aborted || !card) return;
            const message = error instanceof Error ? error.message : t('翻译失败', 'Translation failed');
            cb.onSelectionStateChange({attachmentID, text, page, loading: false, error: message});
            card.replaceChildren();
            const errRow = doc.createElement('div');
            errRow.className = 'fr-z-sel-error-row';
            const err = doc.createElement('span');
            err.className = 'fr-z-sel-error';
            err.textContent = message;
            const retryBtn = doc.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'fr-z-act-icon';
            retryBtn.title = t('重试', 'Retry');
            retryBtn.setAttribute('aria-label', t('重试', 'Retry'));
            retryBtn.appendChild(createSvgIcon(doc, 'retry', 14));
            retryBtn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                runTranslate(true);
            });
            errRow.append(err, retryBtn);
            card.appendChild(errRow);
        });
    };

    dirPill.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const defaultTarget = cb.getSettings().targetLanguage || 'zh-Hans';
        if (activeTarget.toLowerCase().startsWith('en')) {
            activeTarget = defaultTarget.toLowerCase().startsWith('en') ? 'zh-Hans' : defaultTarget;
            activeSource = 'en';
        } else {
            activeTarget = 'en';
            activeSource = /\p{Script=Han}/u.test(text) ? 'zh-Hans' : 'auto';
        }
        isReversed = activeTarget.toLowerCase() !== defaultTarget.toLowerCase();
        updateDirPill();
        runTranslate(false);
    });

    triggerBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        runTranslate(false);
    });

    if (settings.autoTranslateSelection !== false && shouldAutoTranslateSelection(text)) {
        runTranslate(false);
    }

    return {
        element: wrap,
        cleanup() {
            disposed = true;
            controller?.abort();
            stopSpeech();
            wrap.remove();
        },
    };
}
