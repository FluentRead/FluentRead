<!--
 * @file src/features/self-help/ui/SiteDiagnosticSnapshotModal.vue
 * 文件职责：为用户提供站点适配四重本地脱敏 DOM 故障快照的可视化预览、模式切换、敏感项核验与一键导出弹窗。
 * 主要内容：以纵向均衡层次呈现四列等宽本地脱敏 KPI 横条、单行不劈词 URL 与克制规则命中摘要、紧凑横向表单控制区（假文模式 / 原始结构脱敏与问题现象）以及高可读脱敏 DOM 骨架 / 完整 JSON 双视图预览与白名单计算样式；支持一键复制 JSON、复制 GitHub Issue 模板与安全 Blob 下载，全部消费 DESIGN.md 语义 Token，遵守无障碍与降噪动效规范。
 * 模块边界：仅在本地呈现与导出已脱敏快照，不发起任何网络请求、不读取或修改扩展配置存储，不直接采集宿主页面 DOM；卸载时清理所有临时 Blob URL 与状态提示计时器。
-->
<template>
  <div
    v-if="open && activeBundle"
    ref="backdropElement"
    class="fr-snapshot-backdrop"
    data-site-diagnostic-backdrop
    data-i18n-ignore
    @click.self="requestClose"
    @keydown="onModalKeydown"
  >
    <section
      ref="dialogElement"
      class="fr-snapshot-dialog"
      data-site-diagnostic-modal
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      :aria-labelledby="titleId"
      :aria-describedby="descId"
    >
      <header class="fr-snapshot-header">
        <div class="fr-snapshot-heading-group">
          <div class="fr-snapshot-title-row">
            <span class="fr-snapshot-icon" aria-hidden="true">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10 2.5 16.5 5v4.5c0 4.2-2.7 7.2-6.5 8.5-3.8-1.3-6.5-4.3-6.5-8.5V5L10 2.5Z" />
                <path d="m7.3 10.2 1.8 1.8 3.7-3.9" />
              </svg>
            </span>
            <h2 :id="titleId" class="fr-snapshot-title">{{ text('siteDiagnostic.title') }}</h2>
            <span class="fr-snapshot-badge fr-snapshot-badge--local">{{ text('siteDiagnostic.localOnlyBadge') }}</span>
          </div>
          <p :id="descId" class="fr-snapshot-subtitle">{{ text('siteDiagnostic.subtitle') }}</p>
        </div>
        <button
          ref="closeButton"
          type="button"
          class="fr-snapshot-close"
          data-snapshot-close
          :aria-label="text('siteDiagnostic.close')"
          @click="requestClose"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>

      <div class="fr-snapshot-body">
        <section class="fr-snapshot-kpi-panel" data-snapshot-privacy-card>
          <div class="fr-snapshot-kpi-head">
            <span class="fr-snapshot-kpi-title">
              <svg class="fr-snapshot-kpi-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8 2 13 4v3.6c0 3.3-2.1 5.6-5 6.6-2.9-1-5-3.3-5-6.6V4l5-2Z" />
                <path d="m5.8 8.1 1.5 1.5 2.9-3" />
              </svg>
              <span>{{ text('siteDiagnostic.privacySummaryTitle') }}</span>
            </span>
            <span class="fr-snapshot-meta-tag fr-snapshot-tabular">{{ text('siteDiagnostic.sizeBytes', {bytes: jsonByteLength}) }}</span>
          </div>
          <div class="fr-snapshot-kpi-grid fr-snapshot-tabular">
            <div
              v-for="metric in redactionMetrics"
              :key="metric.id"
              class="fr-snapshot-kpi-cell"
              v-bind="{[metric.testAttr]: ''}"
            >
              <span class="fr-snapshot-kpi-text">{{ metric.prefix }}<strong :class="['fr-snapshot-kpi-value', {'is-accent': metric.accent}]">{{ metric.count }}</strong>{{ metric.suffix }}</span>
            </div>
          </div>
        </section>

        <section class="fr-snapshot-rules-panel" data-snapshot-rules-card>
          <div class="fr-snapshot-site-row">
            <div class="fr-snapshot-site-main">
              <svg class="fr-snapshot-site-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="5.8" />
                <path d="M2.6 8h10.8M8 2.2c1.6 1.6 2.4 3.6 2.4 5.8S9.6 12.2 8 13.8C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.2Z" />
              </svg>
              <code class="fr-snapshot-url" data-snapshot-url :title="siteDisplay">{{ siteDisplay }}</code>
              <span v-if="activeBundle.page.isInOpenShadowDom" class="fr-snapshot-tag fr-snapshot-tag--neutral" data-snapshot-shadow-badge>
                {{ text('siteDiagnostic.shadowDomBadge') }}
              </span>
            </div>
            <span class="fr-snapshot-meta-tag fr-snapshot-tabular">{{ revisionLabel }}</span>
          </div>

          <div class="fr-snapshot-trace-row">
            <span class="fr-snapshot-inline-label">{{ text('siteDiagnostic.matchedRules') }}</span>
            <div class="fr-snapshot-tags">
              <template v-if="activeBundle.adaptationTrace.matchedRuleIds.length">
                <code
                  v-for="ruleId in activeBundle.adaptationTrace.matchedRuleIds"
                  :key="ruleId"
                  class="fr-snapshot-tag fr-snapshot-tag--rule"
                  data-snapshot-matched-rule
                >
                  {{ ruleId }}
                </code>
              </template>
              <span v-else class="fr-snapshot-muted-note">{{ text('siteDiagnostic.noMatchedRules') }}</span>
              <span
                v-for="ruleId in activeBundle.adaptationTrace.degradedRuleIds"
                :key="`degraded-${ruleId}`"
                class="fr-snapshot-tag fr-snapshot-tag--warning"
                data-snapshot-degraded-rule
              >
                {{ text('siteDiagnostic.degradedRules') }}: {{ ruleId }}
              </span>
            </div>
          </div>

          <div class="fr-snapshot-decision-row">
            <span class="fr-snapshot-inline-label">{{ text('siteDiagnostic.targetDecision') }}</span>
            <code class="fr-snapshot-decision-code" data-snapshot-decision :title="targetDecisionText">
              {{ targetDecisionText }}
            </code>
          </div>
        </section>

        <div class="fr-snapshot-controls">
          <span class="fr-snapshot-control-label fr-snapshot-control-label--mode">{{ text('siteDiagnostic.modeLabel') }}</span>
          <div class="fr-snapshot-mode-group">
            <div ref="modeGroup" class="fr-snapshot-segmented" role="radiogroup" :aria-label="text('siteDiagnostic.modeLabel')">
              <button
                type="button"
                role="radio"
                data-snapshot-mode="structural-lorem"
                :tabindex="currentMode === 'structural-lorem' ? 0 : -1"
                :aria-checked="currentMode === 'structural-lorem'"
                :class="['fr-snapshot-segment', {'is-active': currentMode === 'structural-lorem'}]"
                @click="selectMode('structural-lorem')"
                @keydown="onModeKeydown"
              >
                {{ text('siteDiagnostic.modeLorem') }}
              </button>
              <button
                type="button"
                role="radio"
                data-snapshot-mode="pii-masked-only"
                :tabindex="currentMode === 'pii-masked-only' ? 0 : -1"
                :aria-checked="currentMode === 'pii-masked-only'"
                :class="['fr-snapshot-segment', {'is-active': currentMode === 'pii-masked-only'}]"
                @click="selectMode('pii-masked-only')"
                @keydown="onModeKeydown"
              >
                {{ text('siteDiagnostic.modePiiOnly') }}
              </button>
            </div>
            <p class="fr-snapshot-mode-hint">
              {{ text(currentMode === 'structural-lorem' ? 'siteDiagnostic.modeLoremHint' : 'siteDiagnostic.modePiiOnlyHint') }}
            </p>
          </div>

          <span class="fr-snapshot-control-label fr-snapshot-control-label--symptom">{{ text('siteDiagnostic.symptomLabel') }}</span>
          <div class="fr-snapshot-symptom-row" role="group" :aria-label="text('siteDiagnostic.symptomLabel')">
            <button
              v-for="item in symptomOptions"
              :key="item.value"
              type="button"
              :data-snapshot-symptom="item.value"
              :aria-pressed="currentSymptom === item.value"
              :class="['fr-snapshot-chip', {'is-active': currentSymptom === item.value}]"
              @click="selectSymptom(item.value)"
            >
              {{ text(item.labelKey) }}
            </button>
          </div>
        </div>

        <div class="fr-snapshot-preview-shell">
          <div ref="tabList" class="fr-snapshot-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              data-snapshot-tab="dom"
              :tabindex="activeTab === 'dom' ? 0 : -1"
              :aria-selected="activeTab === 'dom'"
              :class="['fr-snapshot-tab', {'is-active': activeTab === 'dom'}]"
              @click="activeTab = 'dom'"
              @keydown="onTabKeydown"
            >
              {{ text('siteDiagnostic.tabDom') }}
            </button>
            <button
              type="button"
              role="tab"
              data-snapshot-tab="json"
              :tabindex="activeTab === 'json' ? 0 : -1"
              :aria-selected="activeTab === 'json'"
              :class="['fr-snapshot-tab', {'is-active': activeTab === 'json'}]"
              @click="activeTab = 'json'"
              @keydown="onTabKeydown"
            >
              {{ text('siteDiagnostic.tabJson') }}
            </button>
          </div>

          <div v-if="activeTab === 'dom'" class="fr-snapshot-preview-content" role="tabpanel">
            <pre
              class="fr-snapshot-code"
              data-snapshot-dom-preview
              tabindex="0"
              :aria-label="text('siteDiagnostic.previewDomLabel')"
            >{{ activeBundle.sanitizedDom.minimalHtml }}</pre>
            <div v-if="computedStyleEntries.length" class="fr-snapshot-styles-strip">
              <span class="fr-snapshot-inline-label">{{ text('siteDiagnostic.computedStyles') }}</span>
              <div class="fr-snapshot-tags">
                <code v-for="[prop, val] in computedStyleEntries" :key="prop" class="fr-snapshot-style-chip">
                  {{ prop }}: {{ val }}
                </code>
              </div>
            </div>
          </div>

          <div v-else class="fr-snapshot-preview-content" role="tabpanel">
            <pre
              class="fr-snapshot-code"
              data-snapshot-json-preview
              tabindex="0"
              :aria-label="text('siteDiagnostic.previewJsonLabel')"
            >{{ formattedJson }}</pre>
          </div>
        </div>
      </div>

      <footer class="fr-snapshot-footer">
        <div class="fr-snapshot-feedback">
          <span v-if="statusMessage" class="fr-snapshot-status-ok" role="status" aria-live="polite" data-snapshot-status>
            {{ statusMessage }}
          </span>
          <span v-else-if="errorMessage" class="fr-snapshot-status-error" role="alert" data-snapshot-error>
            {{ errorMessage }}
          </span>
        </div>
        <div class="fr-snapshot-actions">
          <button type="button" class="fr-snapshot-btn fr-snapshot-btn--secondary" data-snapshot-copy-issue @click="copyIssue">
            {{ text('siteDiagnostic.copyIssue') }}
          </button>
          <button type="button" class="fr-snapshot-btn fr-snapshot-btn--secondary" data-snapshot-download @click="downloadJson">
            {{ text('siteDiagnostic.downloadJson') }}
          </button>
          <button type="button" class="fr-snapshot-btn fr-snapshot-btn--primary" data-snapshot-copy-json @click="copyJson">
            {{ text('siteDiagnostic.copyJson') }}
          </button>
        </div>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, ref, useId, watch} from 'vue';
import type {SnapshotTextMode} from '@/src/core/site-adaptation/domSnapshot';
import {resolveUiLanguageFromLocale, translate, type TranslationParams} from '@/src/core/i18n';
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {resolveRovingIndex, useModalFocusTrap} from '@/src/ui/useModalFocusTrap';
import {
    formatSiteSnapshotIssueMarkdown,
    type SiteAdaptationDiagnosticBundle,
    type SiteDiagnosticSymptom,
} from '@/src/services/diagnostics/siteSnapshotReport';

const MODE_OPTIONS: readonly SnapshotTextMode[] = ['structural-lorem', 'pii-masked-only'];
const TAB_OPTIONS = ['dom', 'json'] as const;

const props = withDefaults(defineProps<{
    open: boolean;
    bundle: SiteAdaptationDiagnosticBundle | null;
    language?: string;
    rebuild?: (options: {textMode: SnapshotTextMode; symptom: SiteDiagnosticSymptom}) => SiteAdaptationDiagnosticBundle;
}>(), {
    language: 'zh-CN',
});

const emit = defineEmits<{
    close: [];
    'update:textMode': [mode: SnapshotTextMode];
    'update:symptom': [symptom: SiteDiagnosticSymptom];
}>();

const symptomOptions: ReadonlyArray<{value: SiteDiagnosticSymptom; labelKey: string}> = [
    {value: 'missing-content', labelKey: 'siteDiagnostic.symptomMissing'},
    {value: 'over-translated-ui', labelKey: 'siteDiagnostic.symptomOverTranslated'},
    {value: 'layout-broken', labelKey: 'siteDiagnostic.symptomLayout'},
    {value: 'spa-not-updating', labelKey: 'siteDiagnostic.symptomSpa'},
    {value: 'other', labelKey: 'siteDiagnostic.symptomOther'},
];

const idBase = useId();
const titleId = `fr-site-snapshot-title-${idBase}`;
const descId = `fr-site-snapshot-desc-${idBase}`;
const backdropElement = ref<HTMLElement>();
const dialogElement = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const modeGroup = ref<HTMLElement>();
const tabList = ref<HTMLElement>();

const displayLanguage = computed(() => resolveUiLanguageFromLocale(props.language));
const messageRevision = ref(0);
watch(displayLanguage, (language, _previous, onCleanup) => {
    let active = true;
    onCleanup(() => {
        active = false;
    });
    void ensureUiLanguageBundle(language).then((loaded) => {
        if (active && loaded) messageRevision.value += 1;
    }).catch(() => undefined);
}, {immediate: true});

function text(key: string, params?: TranslationParams): string {
    void messageRevision.value;
    return translate(key, displayLanguage.value, params);
}

function formatMetricParts(key: string, count: number): {prefix: string; count: number; suffix: string} {
    const formatted = text(key, {count});
    const token = String(count);
    const index = formatted.indexOf(token);
    return {
        prefix: formatted.slice(0, index),
        count,
        suffix: formatted.slice(index + token.length),
    };
}

const activeTab = ref<'dom' | 'json'>('dom');
const currentMode = ref<SnapshotTextMode>('structural-lorem');
const currentSymptom = ref<SiteDiagnosticSymptom>('missing-content');
const rebuiltBundle = ref<SiteAdaptationDiagnosticBundle | null>(null);
const statusMessage = ref('');
const errorMessage = ref('');

let statusTimer: ReturnType<typeof setTimeout> | undefined;
const downloadUrls = new Map<string, ReturnType<typeof setTimeout>>();

function clearFeedback(): void {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = undefined;
    statusMessage.value = '';
    errorMessage.value = '';
}

function showStatus(message: string): void {
    clearFeedback();
    statusMessage.value = message;
    statusTimer = setTimeout(() => {
        statusMessage.value = '';
        statusTimer = undefined;
    }, 3000);
}

watch(() => props.bundle, (next) => {
    rebuiltBundle.value = null;
    if (!next) return;
    currentMode.value = next.sanitizedDom.textMode;
    currentSymptom.value = next.issueReport.symptom;
}, {immediate: true});

watch(() => props.open, (isOpen) => {
    clearFeedback();
    if (isOpen) activeTab.value = 'dom';
});

const activeBundle = computed<SiteAdaptationDiagnosticBundle | null>(() => {
    const base = rebuiltBundle.value ?? props.bundle;
    if (!base) return null;
    if (base.issueReport.symptom === currentSymptom.value) return base;
    const expectedBehavior = currentSymptom.value === 'over-translated-ui'
        ? 'keep-original'
        : currentSymptom.value === 'layout-broken'
            ? 'fix-layout'
            : 'translate';
    return {
        ...base,
        issueReport: {
            symptom: currentSymptom.value,
            expectedBehavior,
        },
    };
});

const redactionSummary = computed(() => activeBundle.value!.sanitizedDom.redactionSummary);
const redactionMetrics = computed(() => {
    const summary = redactionSummary.value;
    return [
        {id: 'pii', testAttr: 'data-snapshot-pii-count', accent: true, ...formatMetricParts('siteDiagnostic.piiBlocked', summary.piiHits)},
        {id: 'attrs', testAttr: 'data-snapshot-attrs-count', accent: false, ...formatMetricParts('siteDiagnostic.attrsDropped', summary.droppedAttributes)},
        {id: 'url', testAttr: 'data-snapshot-url-count', accent: false, ...formatMetricParts('siteDiagnostic.urlSanitized', summary.urlSegmentsRedacted)},
        {id: 'nodes', testAttr: 'data-snapshot-nodes-count', accent: false, ...formatMetricParts('siteDiagnostic.nodesTruncated', summary.truncatedNodes)},
    ];
});
const siteDisplay = computed(() => {
    const page = activeBundle.value!.page;
    return `${page.sanitizedOrigin}${page.sanitizedPathname}`;
});
const targetDecisionText = computed(() => {
    const decision = activeBundle.value!.adaptationTrace.targetDecision;
    return `${decision.kind} · ${decision.reason}`;
});
const revisionLabel = computed(() => {
    const rev = activeBundle.value!.environment.officialRuleRevision;
    return rev !== null
        ? text('siteDiagnostic.ruleRevision', {revision: rev})
        : text('siteDiagnostic.ruleRevisionBuiltin');
});
const computedStyleEntries = computed(() => Object.entries(activeBundle.value!.sanitizedDom.computedStyleSummary));
const formattedJson = computed(() => JSON.stringify(activeBundle.value, null, 2));
const jsonByteLength = computed(() => new TextEncoder().encode(formattedJson.value).byteLength);

function selectMode(mode: SnapshotTextMode): void {
    if (currentMode.value === mode) return;
    currentMode.value = mode;
    emit('update:textMode', mode);
    if (props.rebuild) {
        rebuiltBundle.value = props.rebuild({textMode: mode, symptom: currentSymptom.value});
    }
    clearFeedback();
}

function selectSymptom(symptom: SiteDiagnosticSymptom): void {
    if (currentSymptom.value === symptom) return;
    currentSymptom.value = symptom;
    emit('update:symptom', symptom);
    if (props.rebuild) {
        rebuiltBundle.value = props.rebuild({textMode: currentMode.value, symptom});
    }
    clearFeedback();
}

async function writeToClipboard(content: string): Promise<void> {
    clearFeedback();
    try {
        await navigator.clipboard.writeText(content);
        showStatus(text('siteDiagnostic.copied'));
    } catch {
        errorMessage.value = text('siteDiagnostic.copyFailed');
    }
}

function copyJson(): void {
    void writeToClipboard(formattedJson.value);
}

function copyIssue(): void {
    void writeToClipboard(formatSiteSnapshotIssueMarkdown(activeBundle.value!));
}

function downloadJson(): void {
    clearFeedback();
    let objectUrl: string | undefined;
    try {
        objectUrl = URL.createObjectURL(new Blob([formattedJson.value], {type: 'application/json'}));
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = 'fluentread-site-diagnostic-snapshot.json';
        link.click();
    } catch {
        errorMessage.value = text('siteDiagnostic.downloadFailed');
    } finally {
        if (objectUrl) {
            const ownedUrl = objectUrl;
            downloadUrls.set(ownedUrl, setTimeout(() => {
                URL.revokeObjectURL(ownedUrl);
                downloadUrls.delete(ownedUrl);
            }, 1000));
        }
    }
}

function onModeKeydown(event: KeyboardEvent): void {
    const nextIndex = resolveRovingIndex(event.key, MODE_OPTIONS.indexOf(currentMode.value), MODE_OPTIONS.length);
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMode = MODE_OPTIONS[nextIndex]!;
    selectMode(nextMode);
    modeGroup.value?.querySelector?.<HTMLButtonElement>(`[data-snapshot-mode="${nextMode}"]`)?.focus?.();
}

function onTabKeydown(event: KeyboardEvent): void {
    const nextIndex = resolveRovingIndex(event.key, TAB_OPTIONS.indexOf(activeTab.value), TAB_OPTIONS.length);
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = TAB_OPTIONS[nextIndex]!;
    activeTab.value = nextTab;
    tabList.value?.querySelector?.<HTMLButtonElement>(`[data-snapshot-tab="${nextTab}"]`)?.focus?.();
}

function requestClose(): void {
    clearFeedback();
    emit('close');
}

const {onKeydown: onModalKeydown} = useModalFocusTrap({
    isOpen: () => Boolean(props.open && activeBundle.value),
    dialogRef: dialogElement,
    boundaryRef: backdropElement,
    initialFocus: () => closeButton.value,
    onEscape: requestClose,
});

onBeforeUnmount(() => {
    clearFeedback();
    for (const [url, timer] of downloadUrls) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
    }
    downloadUrls.clear();
});
</script>

<style scoped>
.fr-snapshot-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483645;
  display: grid;
  place-items: center;
  padding: var(--fr-space-4);
  background: color-mix(in srgb, var(--fr-color-ink) 42%, transparent);
  color: var(--fr-color-ink);
  font-family: var(--interface-font-family, var(--fr-font-sans, system-ui, sans-serif));
  font-size: var(--fr-text-base);
  line-height: 1.5;
}

:global(:root.dark) .fr-snapshot-backdrop,
:global([data-theme="dark"]) .fr-snapshot-backdrop,
:global(.fr-dark-theme) .fr-snapshot-backdrop {
  background: color-mix(in srgb, var(--fr-color-canvas) 78%, transparent);
}

.fr-snapshot-dialog {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(740px, 100%);
  max-height: min(90vh, 760px);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-lg);
  background: var(--fr-color-surface);
  box-shadow: var(--fr-shadow-lg);
  overflow: hidden;
  transition: opacity var(--fr-duration-normal) var(--fr-ease-out);
}

.fr-snapshot-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--fr-space-3);
  padding: var(--fr-space-3) var(--fr-space-5);
  border-bottom: 1px solid var(--fr-color-line);
}

.fr-snapshot-heading-group {
  min-width: 0;
  flex: 1;
}

.fr-snapshot-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-2);
}

.fr-snapshot-icon {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand);
  flex-shrink: 0;
}

.fr-snapshot-icon svg {
  width: 15px;
  height: 15px;
}

.fr-snapshot-title {
  margin: 0;
  font-size: var(--fr-text-lg);
  font-weight: 600;
  line-height: 1.35;
  color: var(--fr-color-ink);
  overflow-wrap: anywhere;
}

.fr-snapshot-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}

.fr-snapshot-badge--local {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.fr-snapshot-subtitle {
  margin: 2px 0 0;
  font-size: var(--fr-text-sm);
  line-height: 1.45;
  color: var(--fr-color-muted);
  overflow-wrap: anywhere;
}

.fr-snapshot-close {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition: background-color var(--fr-duration-instant) var(--fr-ease-out), color var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-snapshot-close:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-snapshot-close svg {
  width: 15px;
  height: 15px;
}

.fr-snapshot-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  padding: var(--fr-space-3) var(--fr-space-5);
  overflow-y: auto;
  overscroll-behavior: contain;
}

/* 区块 A：本地四重脱敏 4 列等宽 KPI 紧凑横条 */
.fr-snapshot-kpi-panel {
  flex-shrink: 0;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
  overflow: hidden;
}

.fr-snapshot-kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: 7px var(--fr-space-3);
  border-bottom: 1px solid var(--fr-color-line);
}

.fr-snapshot-kpi-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.fr-snapshot-kpi-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--fr-success);
}

.fr-snapshot-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  background: var(--fr-color-surface);
}

.fr-snapshot-kpi-cell {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: var(--fr-space-2) 10px;
  text-align: center;
}

.fr-snapshot-kpi-cell + .fr-snapshot-kpi-cell {
  border-left: 1px solid var(--fr-color-line);
}

.fr-snapshot-kpi-text {
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1.4;
  color: var(--fr-color-muted);
  overflow-wrap: break-word;
}

.fr-snapshot-kpi-value {
  font-size: var(--fr-text-lg);
  font-weight: 700;
  line-height: 1.2;
  color: var(--fr-color-ink);
  font-variant-numeric: tabular-nums;
}

.fr-snapshot-kpi-value.is-accent {
  color: var(--fr-success);
}

/* 区块 B：页面 URL 与规则命中紧凑单条卡片 */
.fr-snapshot-rules-panel {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 9px var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
}

.fr-snapshot-site-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  min-width: 0;
}

.fr-snapshot-site-main {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-width: 0;
  flex: 1;
}

.fr-snapshot-site-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--fr-color-muted);
}

.fr-snapshot-url {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  color: var(--fr-color-ink);
}

.fr-snapshot-meta-tag {
  flex-shrink: 0;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
  white-space: nowrap;
}

.fr-snapshot-trace-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px var(--fr-space-2);
  padding-top: 7px;
  border-top: 1px solid var(--fr-color-line);
}

.fr-snapshot-decision-row {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-width: 0;
}

.fr-snapshot-inline-label {
  flex-shrink: 0;
  font-size: var(--fr-text-xs);
  font-weight: 600;
  color: var(--fr-color-muted);
  white-space: nowrap;
}

.fr-snapshot-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.fr-snapshot-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--fr-radius-xs);
  font-size: var(--fr-text-xs);
  line-height: 1.5;
  white-space: nowrap;
}

.fr-snapshot-tag--neutral {
  flex-shrink: 0;
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font-weight: 500;
}

.fr-snapshot-tag--rule {
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-family: var(--fr-font-mono);
  font-weight: 500;
}

.fr-snapshot-tag--warning {
  border: 1px solid color-mix(in srgb, var(--fr-warning) 28%, var(--fr-color-line));
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
  font-weight: 600;
}

.fr-snapshot-muted-note {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}

.fr-snapshot-decision-code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-ink);
}

.fr-snapshot-tabular {
  font-variant-numeric: tabular-nums;
}

/* 区块 C：紧凑双行横向表单控制区 */
.fr-snapshot-controls {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: start;
  gap: var(--fr-space-2) var(--fr-space-3);
}

.fr-snapshot-control-label {
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
  white-space: nowrap;
}

.fr-snapshot-control-label--mode {
  padding-top: 7px;
}

.fr-snapshot-control-label--symptom {
  padding-top: 5px;
}

.fr-snapshot-mode-group {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  min-width: 0;
}

.fr-snapshot-segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
  padding: 3px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  width: fit-content;
  max-width: 100%;
}

.fr-snapshot-segment {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 3px var(--fr-space-3);
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out), color var(--fr-duration-fast) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-snapshot-segment:hover:not(.is-active) {
  color: var(--fr-color-ink);
}

.fr-snapshot-segment:active {
  transform: scale(0.985);
}

.fr-snapshot-segment.is-active {
  border-color: var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
  box-shadow: var(--fr-shadow-xs);
}

.fr-snapshot-mode-hint {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.45;
  color: var(--fr-color-muted);
}

.fr-snapshot-symptom-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.fr-snapshot-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 3px 11px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color var(--fr-duration-fast) var(--fr-ease-out), background-color var(--fr-duration-fast) var(--fr-ease-out), color var(--fr-duration-fast) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-snapshot-chip:hover {
  border-color: var(--fr-color-line-strong);
  color: var(--fr-color-ink);
}

.fr-snapshot-chip:active {
  transform: scale(0.985);
}

.fr-snapshot-chip.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
}

/* 区块 D：代码预览壳（释放垂直空间，默认可见 6–8 行完整脱敏 DOM 代码） */
.fr-snapshot-preview-shell {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
  overflow: hidden;
}

.fr-snapshot-tabs {
  display: flex;
  align-items: center;
  gap: var(--fr-space-1);
  padding: 0 var(--fr-space-3);
  border-bottom: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
}

.fr-snapshot-tab {
  padding: var(--fr-space-2) var(--fr-space-3);
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--fr-duration-fast) var(--fr-ease-out), border-color var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-snapshot-tab:hover:not(.is-active) {
  color: var(--fr-color-ink);
}

.fr-snapshot-tab.is-active {
  border-bottom-color: var(--fr-color-brand);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
}

.fr-snapshot-preview-content {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: 10px var(--fr-space-3);
}

.fr-snapshot-code {
  box-sizing: border-box;
  margin: 0;
  min-height: 170px;
  max-height: 240px;
  padding: 10px var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-sm);
  line-height: 1.55;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.fr-snapshot-styles-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px var(--fr-space-2);
}

.fr-snapshot-style-chip {
  padding: 1px 6px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
  line-height: 1.5;
  white-space: nowrap;
}

/* 底部操作栏 */
.fr-snapshot-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3);
  padding: var(--fr-space-3) var(--fr-space-5);
  border-top: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
}

.fr-snapshot-feedback {
  flex: 1;
  min-width: 140px;
  font-size: var(--fr-text-sm);
}

.fr-snapshot-status-ok {
  color: var(--fr-success);
  font-weight: 500;
}

.fr-snapshot-status-error {
  color: var(--fr-danger);
  font-weight: 500;
}

.fr-snapshot-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--fr-space-2);
}

.fr-snapshot-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 7px 14px;
  border-radius: var(--fr-radius-sm);
  font: inherit;
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--fr-duration-instant) var(--fr-ease-out), border-color var(--fr-duration-instant) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out);
}

.fr-snapshot-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.fr-snapshot-btn--secondary {
  border: 1px solid var(--fr-color-line-strong);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
}

.fr-snapshot-btn--secondary:hover {
  background: var(--fr-color-surface-hover);
}

.fr-snapshot-btn--primary {
  border: 1px solid var(--fr-color-brand-action);
  background: var(--skin-action-bg, var(--fr-color-brand-action-gradient, var(--fr-color-brand-action)));
  color: var(--skin-action-text, white);
  box-shadow: var(--fr-shadow-brand-action);
}

.fr-snapshot-btn--primary:hover {
  background: var(--skin-action-hover, var(--fr-color-brand-action-gradient-hover, var(--fr-color-brand-action-hover)));
  box-shadow: var(--fr-shadow-brand-action-hover);
}

.fr-snapshot-dialog button:focus-visible,
.fr-snapshot-code:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

@media (max-width: 560px) {
  .fr-snapshot-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .fr-snapshot-kpi-cell:nth-child(odd) {
    border-left: 0;
  }

  .fr-snapshot-kpi-cell:nth-child(n + 3) {
    border-top: 1px solid var(--fr-color-line);
  }

  .fr-snapshot-controls {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }

  .fr-snapshot-control-label--mode,
  .fr-snapshot-control-label--symptom {
    padding-top: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-snapshot-dialog,
  .fr-snapshot-close,
  .fr-snapshot-segment,
  .fr-snapshot-chip,
  .fr-snapshot-tab,
  .fr-snapshot-btn {
    transition: none;
  }

  .fr-snapshot-segment:active,
  .fr-snapshot-chip:active,
  .fr-snapshot-btn:active:not(:disabled) {
    transform: none;
  }
}
</style>
