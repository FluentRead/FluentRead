/**
 * @file src/core/xml/safeXml.ts
 * 文件职责：提供零第三方依赖的纯 TypeScript 防 XXE 安全 XML 解析器与序列化器，为 TBX 术语库等标准 XML 格式提供可信 DOM 底座。
 * 主要内容：显式拒绝 DOCTYPE 与 ENTITY 声明以阻断外部实体注入与实体膨胀攻击，强制字节体积、嵌套深度与节点数上限，支持标准实体与数字字符引用、CDATA、注释、处理指令、属性与嵌套元素解析，并提供对称的安全 XML 序列化与元素查询工具。
 * 模块边界：位于 src/core/xml 纯领域层，不依赖浏览器 DOMParser、Node API、文件系统或任何上层业务模块。
 */

export type SafeXmlErrorCode =
    | 'size-limit'
    | 'depth-limit'
    | 'node-limit'
    | 'xxe-disallowed'
    | 'syntax'
    | 'unclosed-tag'
    | 'tag-mismatch'
    | 'duplicate-attribute'
    | 'unknown-entity'
    | 'invalid-entity'
    | 'empty-document'
    | 'multiple-roots';

export class SafeXmlError extends Error {
    readonly code: SafeXmlErrorCode;
    readonly offset: number;

    constructor(code: SafeXmlErrorCode, message: string, offset = 0) {
        super(message);
        this.name = 'SafeXmlError';
        this.code = code;
        this.offset = offset;
    }
}

export interface SafeXmlText {
    readonly kind: 'text';
    readonly value: string;
}

export interface SafeXmlElement {
    readonly kind: 'element';
    readonly name: string;
    readonly attributes: Readonly<Record<string, string>>;
    readonly children: readonly SafeXmlNode[];
}

export type SafeXmlNode = SafeXmlElement | SafeXmlText;

export interface SafeXmlParseOptions {
    readonly maxBytes?: number;
    readonly maxDepth?: number;
    readonly maxNodes?: number;
}

export interface SafeXmlSerializeOptions {
    readonly declaration?: boolean;
    readonly indent?: string;
}

export const SAFE_XML_DEFAULTS = {
    maxBytes: 2 * 1024 * 1024,
    maxDepth: 64,
    maxNodes: 50_000,
} as const;

const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
};

const UTF8_ENCODER = new TextEncoder();

function isNameStartCode(code: number): boolean {
    return (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122)
        || code === 95
        || code === 58;
}

function isNameCharCode(code: number): boolean {
    return isNameStartCode(code)
        || (code >= 48 && code <= 57)
        || code === 46
        || code === 45;
}

function isWhitespace(char: string | undefined): boolean {
    return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function isValidXmlCodePoint(code: number): boolean {
    return code === 0x09
        || code === 0x0A
        || code === 0x0D
        || (code >= 0x20 && code <= 0xD7FF)
        || (code >= 0xE000 && code <= 0xFFFD)
        || (code >= 0x10000 && code <= 0x10FFFF);
}

function decodeXmlEntities(raw: string, baseOffset: number): string {
    if (!raw.includes('&')) return raw;
    let out = '';
    let index = 0;
    while (index < raw.length) {
        const amp = raw.indexOf('&', index);
        if (amp === -1) {
            out += raw.slice(index);
            break;
        }
        out += raw.slice(index, amp);
        const semi = raw.indexOf(';', amp + 1);
        if (semi === -1) {
            throw new SafeXmlError('invalid-entity', '未闭合的 XML 实体引用。', baseOffset + amp);
        }
        const token = raw.slice(amp + 1, semi);
        if (token.startsWith('#')) {
            const isHex = token[1] === 'x' || token[1] === 'X';
            const digits = isHex ? token.slice(2) : token.slice(1);
            const pattern = isHex ? /^[0-9a-fA-F]+$/u : /^[0-9]+$/u;
            if (!pattern.test(digits)) {
                throw new SafeXmlError('invalid-entity', `无效的字符引用 &${token};。`, baseOffset + amp);
            }
            const code = Number.parseInt(digits, isHex ? 16 : 10);
            if (!isValidXmlCodePoint(code)) {
                throw new SafeXmlError('invalid-entity', `不支持的 XML 字符码点 &${token};。`, baseOffset + amp);
            }
            out += String.fromCodePoint(code);
        } else if (Object.hasOwn(PREDEFINED_ENTITIES, token)) {
            out += PREDEFINED_ENTITIES[token];
        } else {
            throw new SafeXmlError('unknown-entity', `禁止解析自定义或未知实体 &${token};。`, baseOffset + amp);
        }
        index = semi + 1;
    }
    return out;
}

class SafeXmlParser {
    private readonly source: string;
    private readonly maxDepth: number;
    private readonly maxNodes: number;
    private pos = 0;
    private nodeCount = 0;

    constructor(source: string, maxDepth: number, maxNodes: number) {
        this.source = source;
        this.maxDepth = maxDepth;
        this.maxNodes = maxNodes;
    }

    parseDocument(): SafeXmlElement {
        let root: SafeXmlElement | null = null;
        while (this.pos < this.source.length) {
            this.skipWhitespace();
            if (this.pos >= this.source.length) break;
            if (this.source[this.pos] !== '<') {
                throw new SafeXmlError('syntax', 'XML 根元素外存在非法字符数据。', this.pos);
            }
            if (this.trySkipMisc()) continue;
            if (root) {
                throw new SafeXmlError('multiple-roots', 'XML 文档只能包含一个根元素。', this.pos);
            }
            root = this.parseElement(1);
        }
        if (!root) {
            throw new SafeXmlError('empty-document', 'XML 文档缺少根元素。', this.pos);
        }
        return root;
    }

    private skipWhitespace(): void {
        while (this.pos < this.source.length && isWhitespace(this.source[this.pos])) {
            this.pos += 1;
        }
    }

    private assertNoXxeDeclaration(): void {
        const rest = this.source.slice(this.pos, this.pos + 16).toUpperCase();
        if (rest.startsWith('<!DOCTYPE') || rest.startsWith('<!ENTITY')) {
            throw new SafeXmlError('xxe-disallowed', '出于 XXE 安全防护，禁止解析 DOCTYPE 或 ENTITY 声明。', this.pos);
        }
    }

    private trySkipMisc(): boolean {
        if (this.source.startsWith('<!--', this.pos)) {
            const end = this.source.indexOf('-->', this.pos + 4);
            if (end === -1) throw new SafeXmlError('syntax', '未闭合的 XML 注释。', this.pos);
            this.pos = end + 3;
            return true;
        }
        if (this.source.startsWith('<?', this.pos)) {
            const end = this.source.indexOf('?>', this.pos + 2);
            if (end === -1) throw new SafeXmlError('syntax', '未闭合的 XML 处理指令。', this.pos);
            this.pos = end + 2;
            return true;
        }
        this.assertNoXxeDeclaration();
        if (this.source.startsWith('<!', this.pos)) {
            throw new SafeXmlError('syntax', '不支持的 XML 声明语法。', this.pos);
        }
        return false;
    }

    private readName(): string {
        const start = this.pos;
        if (start >= this.source.length || !isNameStartCode(this.source.charCodeAt(start))) {
            throw new SafeXmlError('syntax', '预期有效的 XML 名称。', start);
        }
        this.pos += 1;
        while (this.pos < this.source.length && isNameCharCode(this.source.charCodeAt(this.pos))) {
            this.pos += 1;
        }
        return this.source.slice(start, this.pos);
    }

    private parseElement(depth: number): SafeXmlElement {
        if (depth > this.maxDepth) {
            throw new SafeXmlError('depth-limit', `XML 嵌套深度超过上限 ${this.maxDepth}。`, this.pos);
        }
        this.nodeCount += 1;
        if (this.nodeCount > this.maxNodes) {
            throw new SafeXmlError('node-limit', `XML 节点数超过上限 ${this.maxNodes}。`, this.pos);
        }
        const openStart = this.pos;
        this.pos += 1; // '<'
        const name = this.readName();
        const attributes: Record<string, string> = {};
        let selfClosing = false;

        while (true) {
            const beforeWs = this.pos;
            this.skipWhitespace();
            if (this.pos >= this.source.length) {
                throw new SafeXmlError('unclosed-tag', `标签 <${name}> 未闭合。`, openStart);
            }
            if (this.source.startsWith('/>', this.pos)) {
                this.pos += 2;
                selfClosing = true;
                break;
            }
            if (this.source[this.pos] === '>') {
                this.pos += 1;
                break;
            }
            if (this.pos === beforeWs) {
                throw new SafeXmlError('syntax', `标签 <${name}> 属性之间缺少空白分隔。`, this.pos);
            }
            const attrName = this.readName();
            if (Object.hasOwn(attributes, attrName)) {
                throw new SafeXmlError('duplicate-attribute', `标签 <${name}> 存在重复属性 ${attrName}。`, this.pos);
            }
            this.skipWhitespace();
            if (this.source[this.pos] !== '=') {
                throw new SafeXmlError('syntax', `属性 ${attrName} 缺少等号。`, this.pos);
            }
            this.pos += 1;
            this.skipWhitespace();
            const quote = this.source[this.pos];
            if (quote !== '"' && quote !== "'") {
                throw new SafeXmlError('syntax', `属性 ${attrName} 值必须使用引号包裹。`, this.pos);
            }
            this.pos += 1;
            const valueStart = this.pos;
            const quoteEnd = this.source.indexOf(quote, valueStart);
            if (quoteEnd === -1) {
                throw new SafeXmlError('syntax', `属性 ${attrName} 引号未闭合。`, valueStart);
            }
            const rawAttr = this.source.slice(valueStart, quoteEnd);
            if (rawAttr.includes('<')) {
                throw new SafeXmlError('syntax', `属性 ${attrName} 值不得包含未转义的 "<"。`, valueStart);
            }
            Object.defineProperty(attributes, attrName, {
                value: decodeXmlEntities(rawAttr, valueStart),
                enumerable: true,
                writable: true,
                configurable: true,
            });
            this.pos = quoteEnd + 1;
        }

        if (selfClosing) {
            return {kind: 'element', name, attributes, children: []};
        }

        const children: SafeXmlNode[] = [];
        while (this.pos < this.source.length) {
            if (this.source.startsWith('</', this.pos)) {
                const closeStart = this.pos;
                this.pos += 2;
                const closeName = this.readName();
                this.skipWhitespace();
                if (this.source[this.pos] !== '>') {
                    throw new SafeXmlError('syntax', `结束标签 </${closeName}> 缺少 ">"。`, closeStart);
                }
                this.pos += 1;
                if (closeName !== name) {
                    throw new SafeXmlError('tag-mismatch', `结束标签 </${closeName}> 与开始标签 <${name}> 不匹配。`, closeStart);
                }
                return {kind: 'element', name, attributes, children};
            }
            if (this.source.startsWith('<![CDATA[', this.pos)) {
                const cdataStart = this.pos + 9;
                const cdataEnd = this.source.indexOf(']]>', cdataStart);
                if (cdataEnd === -1) {
                    throw new SafeXmlError('syntax', '未闭合的 CDATA 区块。', this.pos);
                }
                const value = this.source.slice(cdataStart, cdataEnd);
                if (value) children.push({kind: 'text', value});
                this.pos = cdataEnd + 3;
                continue;
            }
            if (this.source[this.pos] === '<') {
                if (this.trySkipMisc()) continue;
                children.push(this.parseElement(depth + 1));
                continue;
            }
            const textStart = this.pos;
            const nextTag = this.source.indexOf('<', textStart);
            if (nextTag === -1) {
                throw new SafeXmlError('unclosed-tag', `标签 <${name}> 缺少结束标签。`, openStart);
            }
            const rawText = this.source.slice(textStart, nextTag);
            const decoded = decodeXmlEntities(rawText, textStart);
            if (decoded) children.push({kind: 'text', value: decoded});
            this.pos = nextTag;
        }
        throw new SafeXmlError('unclosed-tag', `标签 <${name}> 缺少结束标签。`, openStart);
    }
}

/** 安全解析 XML 字符串，拒绝 XXE 与超限载荷并返回不可变元素树。 */
export function parseSafeXml(xml: string, options: SafeXmlParseOptions = {}): SafeXmlElement {
    const maxBytes = options.maxBytes ?? SAFE_XML_DEFAULTS.maxBytes;
    const maxDepth = options.maxDepth ?? SAFE_XML_DEFAULTS.maxDepth;
    const maxNodes = options.maxNodes ?? SAFE_XML_DEFAULTS.maxNodes;
    const content = xml.replace(/^\uFEFF/u, '');
    if (content.length > maxBytes
        || (content.length * 3 > maxBytes && UTF8_ENCODER.encode(content).length > maxBytes)) {
        throw new SafeXmlError('size-limit', `XML 文档大小超过上限 ${maxBytes} 字节。`, 0);
    }
    return new SafeXmlParser(content, maxDepth, maxNodes).parseDocument();
}

/** 转义 XML 文本节点内容。 */
export function escapeXmlText(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

/** 转义 XML 双引号属性值。 */
export function escapeXmlAttribute(value: string): string {
    return escapeXmlText(value)
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');
}

function serializeElementNode(element: SafeXmlElement, indent: string, depth: number): string {
    const pad = indent ? indent.repeat(depth) : '';
    const attrs = Object.entries(element.attributes)
        .map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`)
        .join('');
    if (element.children.length === 0) {
        return `${pad}<${element.name}${attrs}/>`;
    }
    const hasOnlyText = element.children.every((child): child is SafeXmlText => child.kind === 'text');
    if (hasOnlyText) {
        const text = element.children.map((child) => escapeXmlText(child.value)).join('');
        return `${pad}<${element.name}${attrs}>${text}</${element.name}>`;
    }
    const newline = indent ? '\n' : '';
    const inner = element.children
        .map((child) => child.kind === 'text'
            ? `${indent ? indent.repeat(depth + 1) : ''}${escapeXmlText(child.value)}`
            : serializeElementNode(child, indent, depth + 1))
        .join(newline);
    return `${pad}<${element.name}${attrs}>${newline}${inner}${newline}${pad}</${element.name}>`;
}

/** 将安全 XML 元素树序列化为 UTF-8 XML 字符串。 */
export function serializeSafeXml(root: SafeXmlElement, options: SafeXmlSerializeOptions = {}): string {
    const declaration = options.declaration !== false ? '<?xml version="1.0" encoding="UTF-8"?>\n' : '';
    const indent = options.indent ?? '  ';
    return `${declaration}${serializeElementNode(root, indent, 0)}`;
}

/** 提取元素名的本地部分（去掉命名空间前缀并保持原大小写）。 */
export function xmlLocalName(name: string): string {
    const colon = name.indexOf(':');
    return colon >= 0 ? name.slice(colon + 1) : name;
}

/** 返回直接子元素列表，可选按本地名过滤。 */
export function xmlChildElements(element: SafeXmlElement, localName?: string): SafeXmlElement[] {
    const result: SafeXmlElement[] = [];
    for (const child of element.children) {
        if (child.kind !== 'element') continue;
        if (!localName || xmlLocalName(child.name) === localName) result.push(child);
    }
    return result;
}

/** 递归提取元素内全部文本内容。 */
export function xmlTextContent(element: SafeXmlElement): string {
    let out = '';
    for (const child of element.children) {
        out += child.kind === 'text' ? child.value : xmlTextContent(child);
    }
    return out;
}

/** 按精确名或本地名读取元素属性。 */
export function xmlAttr(element: SafeXmlElement, name: string): string | undefined {
    if (Object.hasOwn(element.attributes, name)) return element.attributes[name];
    for (const [key, value] of Object.entries(element.attributes)) {
        if (xmlLocalName(key) === name) return value;
    }
    return undefined;
}
