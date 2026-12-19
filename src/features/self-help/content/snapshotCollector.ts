/**
 * @file src/features/self-help/content/snapshotCollector.ts
 * 文件职责：在内容脚本层采集目标 DOM 元素并向纯领域层注入计算样式读取端口，产出本地脱敏的站点适配故障快照包。
 * 主要内容：通过目标元素所属文档的 defaultView.getComputedStyle 构造只读样式端口，调用 createRedactedDomSnapshot 与 buildSiteAdaptationDiagnosticBundle 生成完整诊断包；调用方未显式给出目标决策时，用全文翻译的段落判定登记表（目标元素或最近祖先的最新判定与本页分布）补全“为什么没翻译”的决策说明。
 * 模块边界：仅在用户显式触发诊断快照时同步采集，不驻留持久监听器、不修改宿主 DOM、不写入存储且不执行任何网络上传。
 */

import {describeParagraphDiagnosis} from '@/src/features/full-page-translation/content/public';
import {
    createRedactedDomSnapshot,
    type ReadComputedStylePort,
    type SnapshotTextMode,
} from '@/src/core/site-adaptation/domSnapshot';
import {
    buildSiteAdaptationDiagnosticBundle,
    type SiteAdaptationDiagnosticBundle,
    type SiteAdaptationDiagnosticBundleInput,
} from '@/src/services/diagnostics/siteSnapshotReport';

export interface CollectSiteDiagnosticSnapshotOptions extends Omit<SiteAdaptationDiagnosticBundleInput, 'snapshot'> {
    url?: string;
    textMode?: SnapshotTextMode;
    customTerms?: readonly string[];
    readComputedStyle?: ReadComputedStylePort;
    maxAncestorDepth?: number;
    maxNodes?: number;
    maxHtmlBytes?: number;
}

function defaultReadComputedStyle(element: Element): CSSStyleDeclaration | null {
    const view = element.ownerDocument?.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return null;
    return view.getComputedStyle(element);
}

/** 在内容脚本上下文中为选定元素生成四重脱敏的站点适配诊断快照包。 */
export function collectSiteDiagnosticSnapshot(
    targetElement: Element,
    options: CollectSiteDiagnosticSnapshotOptions = {},
): SiteAdaptationDiagnosticBundle {
    const url = options.url ?? targetElement.ownerDocument?.location?.href ?? 'https://unknown.invalid/';
    const snapshot = createRedactedDomSnapshot(targetElement, {
        url,
        textMode: options.textMode,
        customTerms: options.customTerms,
        readComputedStyle: options.readComputedStyle ?? defaultReadComputedStyle,
        maxAncestorDepth: options.maxAncestorDepth,
        maxNodes: options.maxNodes,
        maxHtmlBytes: options.maxHtmlBytes,
    });
    const paragraph = options.targetDecisionKind === undefined && options.targetDecisionReason === undefined
        ? describeParagraphDiagnosis(targetElement)
        : null;
    return buildSiteAdaptationDiagnosticBundle({
        ...options,
        ...(paragraph ? {targetDecisionKind: paragraph.kind, targetDecisionReason: paragraph.reason} : {}),
        snapshot,
    });
}
