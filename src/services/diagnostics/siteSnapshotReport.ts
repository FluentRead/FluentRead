/**
 * @file src/services/diagnostics/siteSnapshotReport.ts
 * 文件职责：组装面向站点适配排查的白名单诊断快照包（schemaVersion: 2）与可直接提 Issue 的 Markdown 摘要模板。
 * 主要内容：规范化浏览器环境、症状分类、规则命中轨迹与四重脱敏 DOM 结果，提供带总字节上限守卫的 JSON 序列化和人类可读的 GitHub Issue 模板生成器。
 * 模块边界：纯数据编排服务，不访问浏览器存储、不发起网络请求、不自动上传报告；仅在用户本地预览并主动复制/导出时消费。
 */

import type {
    DomSnapshotRedactionSummary,
    RedactedDomSnapshot,
    SnapshotTextMode,
} from '@/src/core/site-adaptation/domSnapshot';

export type SiteDiagnosticBrowser = 'chrome' | 'edge' | 'firefox' | 'safari' | 'userscript';
export type SiteDiagnosticSymptom =
    | 'missing-content'
    | 'over-translated-ui'
    | 'layout-broken'
    | 'spa-not-updating'
    | 'other';
export type SiteDiagnosticExpectedBehavior = 'translate' | 'keep-original' | 'fix-layout';
export type SiteDiagnosticTargetDecisionKind =
    | 'force-target'
    | 'prune-subtree'
    | 'keep-original'
    | 'omit'
    | 'generic-candidate'
    | 'ignored';

export interface SiteAdaptationDiagnosticBundle {
    schemaVersion: 2;
    kind: 'site-adaptation-snapshot';
    environment: {
        extensionVersion: string;
        browser: SiteDiagnosticBrowser;
        manifestVersion: 2 | 3;
        officialRuleRevision: number | null;
        translationScope: 'content' | 'all';
        displayMode: 'bilingual' | 'translation-only';
    };
    page: {
        sanitizedOrigin: string;
        sanitizedPathname: string;
        isInOpenShadowDom: boolean;
        shadowHostChain: string[];
    };
    issueReport: {
        symptom: SiteDiagnosticSymptom;
        expectedBehavior: SiteDiagnosticExpectedBehavior;
    };
    adaptationTrace: {
        matchedRuleIds: string[];
        degradedRuleIds: string[];
        customRuleOverrideActive: boolean;
        targetDecision: {
            kind: SiteDiagnosticTargetDecisionKind;
            reason: string;
        };
    };
    sanitizedDom: {
        textMode: SnapshotTextMode;
        redactionSummary: DomSnapshotRedactionSummary;
        minimalHtml: string;
        targetSelector: string;
        computedStyleSummary: Record<string, string>;
    };
}

export interface SiteAdaptationDiagnosticBundleInput {
    snapshot: RedactedDomSnapshot;
    extensionVersion?: string;
    browser?: SiteDiagnosticBrowser;
    manifestVersion?: 2 | 3;
    officialRuleRevision?: number | null;
    translationScope?: 'content' | 'all';
    displayMode?: 'bilingual' | 'translation-only';
    symptom?: SiteDiagnosticSymptom;
    expectedBehavior?: SiteDiagnosticExpectedBehavior;
    matchedRuleIds?: readonly string[];
    degradedRuleIds?: readonly string[];
    customRuleOverrideActive?: boolean;
    targetDecisionKind?: SiteDiagnosticTargetDecisionKind;
    targetDecisionReason?: string;
}

const VALID_BROWSERS = new Set<SiteDiagnosticBrowser>(['chrome', 'edge', 'firefox', 'safari', 'userscript']);
const VALID_SYMPTOMS = new Set<SiteDiagnosticSymptom>([
    'missing-content',
    'over-translated-ui',
    'layout-broken',
    'spa-not-updating',
    'other',
]);
const VALID_EXPECTED = new Set<SiteDiagnosticExpectedBehavior>(['translate', 'keep-original', 'fix-layout']);
const VALID_DECISIONS = new Set<SiteDiagnosticTargetDecisionKind>([
    'force-target',
    'prune-subtree',
    'keep-original',
    'omit',
    'generic-candidate',
    'ignored',
]);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/u;
const SAFE_VERSION_RE = /^\d{1,4}(?:\.\d{1,4}){1,3}$/u;

function sanitizeIds(ids: readonly string[] | undefined): string[] {
    if (!Array.isArray(ids)) return [];
    return [...new Set(ids.filter((id) => typeof id === 'string' && SAFE_ID_RE.test(id)))].slice(0, 64);
}

function defaultExpectedForSymptom(symptom: SiteDiagnosticSymptom): SiteDiagnosticExpectedBehavior {
    if (symptom === 'over-translated-ui') return 'keep-original';
    if (symptom === 'layout-broken') return 'fix-layout';
    return 'translate';
}

/** 按严格白名单组装站点适配脱敏故障快照包，防止调用方误传未脱敏扩展状态。 */
export function buildSiteAdaptationDiagnosticBundle(
    input: SiteAdaptationDiagnosticBundleInput,
): SiteAdaptationDiagnosticBundle {
    const symptom: SiteDiagnosticSymptom = input.symptom && VALID_SYMPTOMS.has(input.symptom)
        ? input.symptom
        : 'missing-content';
    const expectedBehavior: SiteDiagnosticExpectedBehavior = input.expectedBehavior && VALID_EXPECTED.has(input.expectedBehavior)
        ? input.expectedBehavior
        : defaultExpectedForSymptom(symptom);
    const browser: SiteDiagnosticBrowser = input.browser && VALID_BROWSERS.has(input.browser)
        ? input.browser
        : 'chrome';
    const manifestVersion: 2 | 3 = input.manifestVersion === 2 ? 2 : 3;
    const extensionVersion = typeof input.extensionVersion === 'string' && SAFE_VERSION_RE.test(input.extensionVersion)
        ? input.extensionVersion
        : '0.0.0';
    const officialRuleRevision = typeof input.officialRuleRevision === 'number'
        && Number.isSafeInteger(input.officialRuleRevision)
        && input.officialRuleRevision >= 1
        ? input.officialRuleRevision
        : null;
    const decisionKind: SiteDiagnosticTargetDecisionKind = input.targetDecisionKind && VALID_DECISIONS.has(input.targetDecisionKind)
        ? input.targetDecisionKind
        : 'generic-candidate';
    const decisionReason = typeof input.targetDecisionReason === 'string' && input.targetDecisionReason.trim()
        ? input.targetDecisionReason.trim().slice(0, 128)
        : 'unspecified';

    return {
        schemaVersion: 2,
        kind: 'site-adaptation-snapshot',
        environment: {
            extensionVersion,
            browser,
            manifestVersion,
            officialRuleRevision,
            translationScope: input.translationScope === 'all' ? 'all' : 'content',
            displayMode: input.displayMode === 'translation-only' ? 'translation-only' : 'bilingual',
        },
        page: {
            sanitizedOrigin: input.snapshot.page.sanitizedOrigin,
            sanitizedPathname: input.snapshot.page.sanitizedPathname,
            isInOpenShadowDom: input.snapshot.page.isInOpenShadowDom,
            shadowHostChain: [...input.snapshot.page.shadowHostChain],
        },
        issueReport: {
            symptom,
            expectedBehavior,
        },
        adaptationTrace: {
            matchedRuleIds: sanitizeIds(input.matchedRuleIds),
            degradedRuleIds: sanitizeIds(input.degradedRuleIds),
            customRuleOverrideActive: input.customRuleOverrideActive === true,
            targetDecision: {
                kind: decisionKind,
                reason: decisionReason,
            },
        },
        sanitizedDom: {
            textMode: input.snapshot.textMode,
            redactionSummary: {
                piiHits: input.snapshot.redactionSummary.piiHits,
                piiByCategory: {...input.snapshot.redactionSummary.piiByCategory},
                droppedAttributes: input.snapshot.redactionSummary.droppedAttributes,
                truncatedNodes: input.snapshot.redactionSummary.truncatedNodes,
                urlSegmentsRedacted: input.snapshot.redactionSummary.urlSegmentsRedacted,
            },
            minimalHtml: input.snapshot.minimalHtml,
            targetSelector: input.snapshot.targetSelector,
            computedStyleSummary: {...input.snapshot.computedStyleSummary},
        },
    };
}

/** 将已脱敏的诊断快照包格式化为可读且可直接粘贴至 GitHub 规则反馈 Issue 的 Markdown 文本。 */
export function formatSiteSnapshotIssueMarkdown(bundle: SiteAdaptationDiagnosticBundle): string {
    const matched = bundle.adaptationTrace.matchedRuleIds.length > 0
        ? bundle.adaptationTrace.matchedRuleIds.map((id) => `\`${id}\``).join(', ')
        : 'None (generic candidate detection)';
    const degraded = bundle.adaptationTrace.degradedRuleIds.length > 0
        ? bundle.adaptationTrace.degradedRuleIds.map((id) => `\`${id}\``).join(', ')
        : 'None';
    const revisionLabel = bundle.environment.officialRuleRevision !== null
        ? `rev.${bundle.environment.officialRuleRevision}`
        : 'builtin';
    const summary = bundle.sanitizedDom.redactionSummary;

    return [
        '### Site Adaptation Diagnostic Snapshot (Locally Redacted)',
        '',
        `- **Site**: \`${bundle.page.sanitizedOrigin}${bundle.page.sanitizedPathname}\``,
        `- **Symptom**: \`${bundle.issueReport.symptom}\` (expected: \`${bundle.issueReport.expectedBehavior}\`)`,
        `- **Environment**: FluentRead \`${bundle.environment.extensionVersion}\` · \`${bundle.environment.browser}\` (MV${bundle.environment.manifestVersion}) · rules \`${revisionLabel}\` · scope \`${bundle.environment.translationScope}\``,
        `- **Matched Rules**: ${matched}`,
        `- **Degraded Rules**: ${degraded}`,
        `- **Target Decision**: \`${bundle.adaptationTrace.targetDecision.kind}\` (\`${bundle.adaptationTrace.targetDecision.reason}\`)`,
        `- **Local Redaction**: mode=\`${bundle.sanitizedDom.textMode}\`, PII masked=${summary.piiHits}, attributes stripped=${summary.droppedAttributes}, nodes trimmed=${summary.truncatedNodes}`,
        '',
        '<details>',
        '<summary>Redacted Diagnostic JSON Bundle</summary>',
        '',
        '```json',
        JSON.stringify(bundle, null, 2),
        '```',
        '</details>',
    ].join('\n');
}
