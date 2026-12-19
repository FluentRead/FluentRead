/**
 * @file src/features/selection-translation/dictionary/ankiTemplate.ts
 * 文件职责：提供零 eval、符合 CSP 约束的 Anki 卡片模板渲染器与安全 HTML 转义/净化工具。
 * 主要内容：支持 {{word}}、{{reading}}、{{definition}}、{{sentence}}、{{translation}}、{{audio}}、{{screenshot}}、{{url}}、{{title}} 占位符，默认 HTML 转义，支持 {{{rawHtml}}} 净化原始标记及 {{#field}}...{{/field}} / {{^field}}...{{/field}} 条件块。
 * 模块边界：纯函数文本处理，不访问网络、DOM、存储或动态代码执行。
 */

export const ANKI_TEMPLATE_FIELDS = [
    'word',
    'reading',
    'definition',
    'sentence',
    'translation',
    'audio',
    'screenshot',
    'url',
    'title',
] as const;

export type AnkiTemplateField = typeof ANKI_TEMPLATE_FIELDS[number];

export interface AnkiTemplateContext {
    word?: string;
    reading?: string;
    definition?: string;
    sentence?: string;
    translation?: string;
    audio?: string;
    screenshot?: string;
    url?: string;
    title?: string;
    [key: string]: string | undefined;
}

const VALID_FIELD_NAME_RE = /^[a-zA-Z0-9_]+$/;
const DANGEROUS_BLOCK_TAG_RE = /<(script|style|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_SINGLE_TAG_RE = /<\/?(?:script|style|iframe|object|embed|svg|math)\b[^>]*\/?>/gi;
const EVENT_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const DANGEROUS_URI_ATTR_RE = /(\s(?:href|src)\s*=\s*)(["']?)\s*(?:javascript|vbscript|data\s*:\s*text\/html):[^"'\s>]*\2/gi;

export function escapeAnkiHtml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;')
        .replace(/\r?\n/g, '<br>');
}

export function sanitizeAnkiRawHtml(raw: string): string {
    return raw
        .replace(DANGEROUS_BLOCK_TAG_RE, '')
        .replace(DANGEROUS_SINGLE_TAG_RE, '')
        .replace(EVENT_HANDLER_ATTR_RE, '')
        .replace(DANGEROUS_URI_ATTR_RE, '$1$2$2');
}

function findClosingSectionIndex(template: string, key: string, fromIndex: number): {closeStart: number; closeEnd: number} | null {
    const openNormal = `{{#${key}}}`;
    const openInverted = `{{^${key}}}`;
    const closeTag = `{{/${key}}}`;
    let depth = 1;
    let cursor = fromIndex;

    while (cursor < template.length) {
        const nextOpenNormal = template.indexOf(openNormal, cursor);
        const nextOpenInverted = template.indexOf(openInverted, cursor);
        const nextClose = template.indexOf(closeTag, cursor);

        if (nextClose === -1) return null;

        let nextOpen = -1;
        if (nextOpenNormal !== -1 && (nextOpenInverted === -1 || nextOpenNormal < nextOpenInverted)) {
            nextOpen = nextOpenNormal;
        } else if (nextOpenInverted !== -1) {
            nextOpen = nextOpenInverted;
        }

        if (nextOpen !== -1 && nextOpen < nextClose) {
            depth += 1;
            cursor = nextOpen + openNormal.length;
        } else {
            depth -= 1;
            if (depth === 0) {
                return {closeStart: nextClose, closeEnd: nextClose + closeTag.length};
            }
            cursor = nextClose + closeTag.length;
        }
    }
    return null;
}

export function renderAnkiTemplate(template: string, context: AnkiTemplateContext): string {
    let output = '';
    let cursor = 0;

    while (cursor < template.length) {
        const openIndex = template.indexOf('{{', cursor);
        if (openIndex === -1) {
            output += template.slice(cursor);
            break;
        }
        output += template.slice(cursor, openIndex);

        if (template.startsWith('{{{', openIndex)) {
            const closeIndex = template.indexOf('}}}', openIndex + 3);
            if (closeIndex === -1) {
                output += template.slice(openIndex);
                break;
            }
            const key = template.slice(openIndex + 3, closeIndex).trim();
            if (VALID_FIELD_NAME_RE.test(key)) {
                output += sanitizeAnkiRawHtml(context[key] ?? '');
            } else {
                output += template.slice(openIndex, closeIndex + 3);
            }
            cursor = closeIndex + 3;
            continue;
        }

        const closeIndex = template.indexOf('}}', openIndex + 2);
        if (closeIndex === -1) {
            output += template.slice(openIndex);
            break;
        }

        const tag = template.slice(openIndex + 2, closeIndex).trim();
        if ((tag.startsWith('#') || tag.startsWith('^')) && VALID_FIELD_NAME_RE.test(tag.slice(1).trim())) {
            const isInverted = tag.startsWith('^');
            const key = tag.slice(1).trim();
            const closing = findClosingSectionIndex(template, key, closeIndex + 2);
            if (closing) {
                const value = context[key];
                const hasValue = Boolean(value && value.trim().length > 0);
                if (isInverted ? !hasValue : hasValue) {
                    output += renderAnkiTemplate(template.slice(closeIndex + 2, closing.closeStart), context);
                }
                cursor = closing.closeEnd;
                continue;
            }
        } else if (VALID_FIELD_NAME_RE.test(tag)) {
            output += escapeAnkiHtml(context[tag] ?? '');
            cursor = closeIndex + 2;
            continue;
        }

        output += template.slice(openIndex, closeIndex + 2);
        cursor = closeIndex + 2;
    }

    return output;
}

export function renderAnkiFields(
    templates: Record<string, string>,
    context: AnkiTemplateContext,
): Record<string, string> {
    const rendered: Record<string, string> = {};
    for (const [fieldName, fieldTemplate] of Object.entries(templates)) {
        rendered[fieldName] = renderAnkiTemplate(fieldTemplate, context);
    }
    return rendered;
}
