/**
 * @file integrations/zotero/icons.ts
 * 文件职责：为 Zotero 原生工具栏、阅读器浮层、侧栏和任务工作台提供统一的矢量图标工厂。
 * 主要内容：基于 SVG DOM 命名空间安全构建精简 16/20px 图标（零 innerHTML、零 Vue 运行时依赖，严格兼容 Zotero CSP 与 XUL/HTML 混合文档），覆盖翻译、双语切换、辅助阅读、队列控制和设置。
 * 模块边界：无业务逻辑、状态或框架依赖，只导出只读 SVG 路径数据与纯 DOM 图标构造器。
 */

export type ZoteroIconName =
    | 'brand'
    | 'translate'
    | 'bilingual'
    | 'switchDoc'
    | 'sparkle'
    | 'hoverSync'
    | 'ruler'
    | 'queue'
    | 'settings'
    | 'play'
    | 'pause'
    | 'retry'
    | 'cancel'
    | 'trash'
    | 'copy'
    | 'check'
    | 'note'
    | 'open'
    | 'source'
    | 'eye'
    | 'eyeOff'
    | 'close'
    | 'plus'
    | 'plug'
    | 'chevronDown'
    | 'pin'
    | 'volume'
    | 'glossary';

export interface IconPathSpec {
    tag: 'path' | 'rect' | 'circle' | 'line' | 'polyline';
    attrs: Record<string, string>;
}

export const ICON_SPECS: Record<ZoteroIconName, readonly IconPathSpec[]> = {
    brand: [
        {tag: 'path', attrs: {d: 'M6.8 4.8A7.6 7.6 0 0 1 17.6 6.2'}},
        {tag: 'polyline', attrs: {points: '18 3.4 18 6.6 14.8 6.6'}},
        {tag: 'path', attrs: {d: 'M17.2 19.2A7.6 7.6 0 0 1 6.4 17.8'}},
        {tag: 'polyline', attrs: {points: '6 20.6 6 17.4 9.2 17.4'}},
        {tag: 'path', attrs: {d: 'M3.2 16L6.2 8.2L9.2 16M4.2 13.6h4'}},
        {tag: 'rect', attrs: {x: '12.2', y: '9.8', width: '8.4', height: '4.4', rx: '0.8'}},
        {tag: 'line', attrs: {x1: '16.4', y1: '7.8', x2: '16.4', y2: '16.6'}},
    ],
    translate: [
        {tag: 'path', attrs: {d: 'M6.8 4.8A7.6 7.6 0 0 1 17.6 6.2'}},
        {tag: 'polyline', attrs: {points: '18 3.4 18 6.6 14.8 6.6'}},
        {tag: 'path', attrs: {d: 'M17.2 19.2A7.6 7.6 0 0 1 6.4 17.8'}},
        {tag: 'polyline', attrs: {points: '6 20.6 6 17.4 9.2 17.4'}},
        {tag: 'path', attrs: {d: 'M3.2 16L6.2 8.2L9.2 16M4.2 13.6h4'}},
        {tag: 'rect', attrs: {x: '12.2', y: '9.8', width: '8.4', height: '4.4', rx: '0.8'}},
        {tag: 'line', attrs: {x1: '16.4', y1: '7.8', x2: '16.4', y2: '16.6'}},
    ],
    bilingual: [
        {tag: 'rect', attrs: {x: '3', y: '4', width: '18', height: '16', rx: '2.5'}},
        {tag: 'line', attrs: {x1: '12', y1: '4', x2: '12', y2: '20'}},
        {tag: 'path', attrs: {d: 'M6 9h3.5M6 12.5h3.5M6 16h2.5M14.5 9h3.5M14.5 12.5h3.5M14.5 16h2.5'}},
    ],
    switchDoc: [
        {tag: 'path', attrs: {d: 'M7 7h10l-3-3M17 17H7l3 3'}},
        {tag: 'path', attrs: {d: 'M7 7l3-3M17 17l-3 3'}},
    ],
    sparkle: [
        {tag: 'path', attrs: {d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z'}},
        {tag: 'path', attrs: {d: 'M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z'}},
    ],
    hoverSync: [
        {tag: 'rect', attrs: {x: '3', y: '5', width: '8', height: '5', rx: '1.5'}},
        {tag: 'rect', attrs: {x: '13', y: '14', width: '8', height: '5', rx: '1.5'}},
        {tag: 'path', attrs: {d: 'M11 7.5h3a2 2 0 0 1 2 2V14M13 16.5h-3a2 2 0 0 1-2-2V10'}},
    ],
    ruler: [
        {tag: 'rect', attrs: {x: '3', y: '9', width: '18', height: '6', rx: '1.5'}},
        {tag: 'path', attrs: {d: 'M5 5h14M5 19h14M7 12h10'}},
    ],
    queue: [
        {tag: 'path', attrs: {d: 'M4 6h16M4 12h11M4 18h8'}},
        {tag: 'circle', attrs: {cx: '18', cy: '15', r: '3'}},
    ],
    settings: [
        {tag: 'circle', attrs: {cx: '12', cy: '12', r: '3'}},
        {tag: 'path', attrs: {d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'}},
    ],
    play: [
        {tag: 'path', attrs: {d: 'M7 5.5l11 6.5-11 6.5V5.5z', fill: 'currentColor', stroke: 'none'}},
    ],
    pause: [
        {tag: 'rect', attrs: {x: '6.5', y: '5', width: '3.5', height: '14', rx: '1', fill: 'currentColor', stroke: 'none'}},
        {tag: 'rect', attrs: {x: '14', y: '5', width: '3.5', height: '14', rx: '1', fill: 'currentColor', stroke: 'none'}},
    ],
    retry: [
        {tag: 'path', attrs: {d: 'M4 12a8 8 0 0 1 14.3-4.9L20 9'}},
        {tag: 'path', attrs: {d: 'M20 4v5h-5'}},
        {tag: 'path', attrs: {d: 'M20 12a8 8 0 0 1-14.3 4.9L4 15'}},
    ],
    cancel: [
        {tag: 'circle', attrs: {cx: '12', cy: '12', r: '9'}},
        {tag: 'path', attrs: {d: 'M9 9l6 6M15 9l-6 6'}},
    ],
    trash: [
        {tag: 'path', attrs: {d: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6'}},
    ],
    copy: [
        {tag: 'rect', attrs: {x: '9', y: '9', width: '11', height: '11', rx: '2'}},
        {tag: 'path', attrs: {d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'}},
    ],
    check: [
        {tag: 'polyline', attrs: {points: '5 12.5 10 17.5 19 7.5'}},
    ],
    note: [
        {tag: 'path', attrs: {d: 'M5 4h14a1 1 0 0 1 1 1v10l-5 5H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z'}},
        {tag: 'path', attrs: {d: 'M14 20v-5h5M8 9h8M8 13h5'}},
    ],
    open: [
        {tag: 'path', attrs: {d: 'M14 4h6v6M10 14L20 4'}},
        {tag: 'path', attrs: {d: 'M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6'}},
    ],
    source: [
        {tag: 'path', attrs: {d: 'M6 3h9l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z'}},
        {tag: 'path', attrs: {d: 'M14 3v5h5M9 13h6M9 17h4'}},
    ],
    eye: [
        {tag: 'path', attrs: {d: 'M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z'}},
        {tag: 'circle', attrs: {cx: '12', cy: '12', r: '2.8'}},
    ],
    eyeOff: [
        {tag: 'path', attrs: {d: 'M3 3l18 18M10.6 10.6a2.5 2.5 0 0 0 2.8 2.8'}},
        {tag: 'path', attrs: {d: 'M6.5 6.8C4.2 8.4 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.5 4.8-1.3M9.9 5.7A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a15.3 15.3 0 0 1-2.5 3.4'}},
    ],
    close: [
        {tag: 'path', attrs: {d: 'M6 6l12 12M18 6L6 18'}},
    ],
    plus: [
        {tag: 'path', attrs: {d: 'M12 5v14M5 12h14'}},
    ],
    plug: [
        {tag: 'path', attrs: {d: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0V8zM12 16v5'}},
    ],
    chevronDown: [
        {tag: 'polyline', attrs: {points: '6 9 12 15 18 9'}},
    ],
    pin: [
        {tag: 'path', attrs: {d: 'M15 4l5 5-3 3 1 5-4-1-4 4-1-5-5-1 4-4-1-4 5 1 3-3z'}},
    ],
    volume: [
        {tag: 'path', attrs: {d: 'M11 5L6 9H3v6h3l5 4V5z'}},
        {tag: 'path', attrs: {d: 'M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13'}},
    ],
    glossary: [
        {tag: 'path', attrs: {d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v18H6.5A2.5 2.5 0 0 1 4 18.5v-13z'}},
        {tag: 'path', attrs: {d: 'M8 8h7M8 12h5M16 14v4M14 16h4'}},
    ],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 在任意 HTML/XUL 文档中安全创建 SVG 图标元素（无 innerHTML，符合严格 CSP）。 */
export function createSvgIcon(doc: Document, name: ZoteroIconName, size = 16, className = 'fr-icon'): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    for (const part of ICON_SPECS[name]) {
        const node = doc.createElementNS(SVG_NS, part.tag);
        for (const [key, value] of Object.entries(part.attrs)) {
            node.setAttribute(key, value);
        }
        svg.appendChild(node);
    }
    return svg;
}

/**
 * 构建纯内联 SVG 版本的 FluentRead 官方品牌徽章（粉红圆角底 `#ef4776` + 白色 `A ⇄ 中` 双弧箭头）。
 * 用于 Zotero `resource://` 阅读器 iframe 内部，彻底规避跨协议 `chrome://` `<img>` 被 Gecko 拦截为空白方框的问题。
 */
export function createBrandBadgeSvg(doc: Document, size = 16, className = 'fr-z-brand-svg'): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);

    const add = (tag: IconPathSpec['tag'], attrs: Record<string, string>) => {
        const node = doc.createElementNS(SVG_NS, tag);
        for (const [key, value] of Object.entries(attrs)) {
            node.setAttribute(key, value);
        }
        svg.appendChild(node);
    };

    // 官方粉红圆角方底
    add('rect', {x: '0.5', y: '0.5', width: '23', height: '23', rx: '5.5', fill: '#ef4776'});

    const whiteStroke = {
        fill: 'none',
        stroke: '#ffffff',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
    };
    // 顶部向右弧形箭头
    add('path', {...whiteStroke, d: 'M7.2 5.4A7.2 7.2 0 0 1 17.2 6.0', 'stroke-width': '1.75'});
    add('polyline', {...whiteStroke, points: '17.6 3.5 17.6 6.4 14.7 6.4', 'stroke-width': '1.75'});
    // 底部向左弧形箭头
    add('path', {...whiteStroke, d: 'M16.8 18.6A7.2 7.2 0 0 1 6.8 18.0', 'stroke-width': '1.75'});
    add('polyline', {...whiteStroke, points: '6.4 20.5 6.4 17.6 9.3 17.6', 'stroke-width': '1.75'});
    // 左侧字母 A
    add('path', {...whiteStroke, d: 'M3.8 16L6.7 8.4L9.6 16M4.8 13.7h3.8', 'stroke-width': '1.85'});
    // 右侧汉字 中
    add('rect', {...whiteStroke, x: '12.5', y: '10.0', width: '7.8', height: '4.2', rx: '0.6', 'stroke-width': '1.7'});
    add('line', {...whiteStroke, x1: '16.4', y1: '8.0', x2: '16.4', y2: '16.5', 'stroke-width': '1.8'});

    return svg;
}
