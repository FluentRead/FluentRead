/**
 * @file src/shared/dom/emailComposeBoundary.ts
 * 文件职责：集中提供 Gmail 与 Outlook 网页邮件编写框中签名与引用回复链的边界选择器与查找工具。
 * 主要内容：导出 EMAIL_COMPOSE_BOUNDARY_SELECTOR 与 findEmailComposeBoundary，供输入框翻译与写作助手共享同一边界规则而不产生跨 feature 内部依赖。
 * 模块边界：位于 src/shared 无状态基础层，仅对传入元素执行只读 querySelector 查询，不修改 DOM、不依赖配置或浏览器扩展 API。
 */

export const EMAIL_COMPOSE_BOUNDARY_SELECTOR = [
    '.gmail_signature',
    '[data-smartmail="gmail_signature"]',
    '.gmail_signature_prefix',
    '.gmail_quote',
    '.gmail_extra',
    '#Signature',
    '[data-testid="Signature"]',
    '#appendonsend',
    '#divRplyFwdMsg',
].join(', ');

/** 查找邮件编写框内首个签名或引用回复边界节点，便于正文读写止步于签名之前。 */
export function findEmailComposeBoundary(element: HTMLElement): Element | null {
    return element.querySelector?.(EMAIL_COMPOSE_BOUNDARY_SELECTOR) ?? null;
}
