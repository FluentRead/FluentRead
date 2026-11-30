/**
 * @file src/features/writing-assistant/entryPlacement.ts
 * 文件职责：把写作入口放入各一等支持网站的原生操作行。
 * 主要内容：锁定入口宿主的布局身份，并按站点约定将宿主放在原生发送、评论或发布按钮之前或之后；Gmail 发送按钮位于 .dC 组合按钮内时自动插在 .dC 整组之后，GitHub 识别 .BtnGroup 及单按钮包装层并向左跨过 Close/Cancel 等同组操作按钮，确保入口稳定位于 GitHub Issue/PR 操作按钮组最左侧（含 row-reverse 反向排版）。
 * 模块边界：只处理入口宿主的 DOM 布局，不读取网页内容、不定位模型面板。
 */
import type {FirstClassWritingSite} from '@/src/core/config/writing';
import {WRITING_SITE_PROFILES} from './siteProfiles';

export type WritingEntrySite = FirstClassWritingSite;

const ACTION_CONTROL_SELECTOR = 'button, [role="button"], input[type="submit"], input[type="button"], .BtnGroup';
const NON_ACTION_CONTENT_SELECTOR = 'textarea, select, input:not([type="submit"]):not([type="button"]):not([type="hidden"]), a[href], label';
const NON_WRAPPER_TAGS = new Set(['FORM', 'FIELDSET', 'MAIN', 'SECTION', 'ARTICLE', 'BODY', 'HTML', 'FOOTER']);
const PAGE_CONTAINER_TAGS = new Set(['MAIN', 'SECTION', 'ARTICLE', 'BODY', 'HTML']);

const WRITING_ENTRY_HOST_STYLE = [
    'all:initial !important',
    'display:inline-flex !important',
    'align-items:center !important',
    'justify-content:center !important',
    'position:static !important',
    'vertical-align:middle !important',
    'flex:0 0 auto !important',
    'width:auto !important',
    'height:32px !important',
    'margin-inline:4px !important',
    'padding:0 !important',
    'border:0 !important',
    'line-height:0 !important',
    'white-space:nowrap !important',
    'z-index:auto !important',
].join(';');

export function prepareWritingEntryHost(host: HTMLElement): void {
    host.style.cssText = WRITING_ENTRY_HOST_STYLE;
}

function isWritingEntryHost(node: Element, host: HTMLElement): boolean {
    return node === host || node.hasAttribute('data-fluent-read-ui');
}

function isActionSibling(element: Element, host: HTMLElement): boolean {
    if (isWritingEntryHost(element, host)) return false;
    if (element.matches(ACTION_CONTROL_SELECTOR)) return true;
    if (element.matches(NON_ACTION_CONTENT_SELECTOR) || element.querySelector(NON_ACTION_CONTENT_SELECTOR)) return false;
    return element.querySelector(ACTION_CONTROL_SELECTOR) !== null;
}

function resolveGitHubTarget(action: HTMLElement, host: HTMLElement): HTMLElement {
    let target = action.closest<HTMLElement>('.BtnGroup') ?? action;
    while (target.parentElement && !NON_WRAPPER_TAGS.has(target.parentElement.tagName)) {
        const parent = target.parentElement;
        const ownChildren = [...parent.children].filter(child => !isWritingEntryHost(child, host));
        const grandParent = parent.parentElement;
        if (ownChildren.length !== 1 || !grandParent || PAGE_CONTAINER_TAGS.has(grandParent.tagName)) break;
        const hasSiblingAction = [...grandParent.children].some(child => child !== parent && isActionSibling(child, host));
        if (!hasSiblingAction) break;
        target = parent;
    }
    return target;
}

function resolveGitHubPlacement(target: HTMLElement, host: HTMLElement): {anchor: Element; insertAfter: boolean} {
    const parent = target.parentElement!;
    const insertAfter = parent.ownerDocument.defaultView?.getComputedStyle?.(parent)?.flexDirection === 'row-reverse';
    let anchor: Element = target;
    let cursor = insertAfter ? anchor.nextElementSibling : anchor.previousElementSibling;
    while (cursor) {
        if (isWritingEntryHost(cursor, host)) {
            cursor = insertAfter ? cursor.nextElementSibling : cursor.previousElementSibling;
            continue;
        }
        if (!isActionSibling(cursor, host)) break;
        anchor = cursor;
        cursor = insertAfter ? anchor.nextElementSibling : anchor.previousElementSibling;
    }
    return {anchor, insertAfter};
}

/** 将入口作为原生操作行的真实子节点插入，而不是放在页面上方的 fixed 浮层。 */
export function placeWritingEntry(action: HTMLElement, host: HTMLElement, site: WritingEntrySite): boolean {
    const target = site === 'gmail'
        ? action.closest<HTMLElement>('.dC') ?? action
        : site === 'github'
            ? resolveGitHubTarget(action, host)
            : action;
    const parent = target.parentElement;
    if (!target.isConnected || !parent) return false;
    if (site === 'github') {
        const {anchor, insertAfter} = resolveGitHubPlacement(target, host);
        if (insertAfter) {
            if (anchor.nextElementSibling !== host) parent.insertBefore(host, anchor.nextSibling);
        } else if (anchor.previousElementSibling !== host) {
            parent.insertBefore(host, anchor);
        }
        return host.parentElement === parent;
    }
    if (WRITING_SITE_PROFILES[site].placement === 'before') {
        if (target.previousElementSibling !== host) parent.insertBefore(host, target);
    } else if (target.nextElementSibling !== host) {
        parent.insertBefore(host, target.nextSibling);
    }
    return host.parentElement === parent;
}
