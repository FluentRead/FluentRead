<!--
 * @file src/features/self-help/ui/SiteDiagnosticSnapshotModal.vue
 * 文件职责：为用户提供站点适配四重本地脱敏 DOM 故障快照的可视化预览、模式切换、敏感项核验与一键导出弹窗。
 * 主要内容：展示命中规则、已降级规则、四重脱敏统计徽章与白名单计算样式；支持即时切换“假文模式 / 原始结构脱敏”及问题现象标签，提供脱敏 DOM 骨架与完整 JSON 双视图预览、一键复制 JSON、复制 GitHub Issue 模板与安全 Blob 下载，全部消费 DESIGN.md 语义 Token 并遵守无障碍与降噪动效规范。
 * 模块边界：仅在本地呈现与导出已脱敏快照，不发起任何网络请求、不读取或修改扩展配置存储，不直接采集宿主页面 DOM；卸载时清理所有临时 Blob URL 与状态提示计时器。
-->
<template>
  <div
    v-if="open && activeBundle"
    class="fr-snapshot-backdrop"
    data-site-diagnostic-backdrop
    data-i18n-ignore
    @click.self="requestClose"
    @keydown.esc="onEscape"
  >
    <section
      class="fr-snapshot-dialog"
      data-site-diagnostic-modal
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      :aria-describedby="descId"
    >
      <header class="fr-snapshot-header">
        <div class="fr-snapshot-heading-group">
          <div class="fr-snapshot-title-row">
            <span class="fr-snapshot-icon" aria-hidden="true">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
                <path d="M10 2.5 16.5 5v4.5c0 4.2-2.7 7.2-6.5 8.5-3.8-1.3-6.5-4.3-6.5-8.5V5L10 2.5Z" />
                <path d="m7.3 10.2 1.8 1.8 3.7-3.9" />
              </svg>
            </span>
            <h2 :id="titleId" class="fr-snapshot-title">{{ text('siteDiagnostic.title') }}</h2>
            <span class="fr-snapshot-pill fr-snapshot-pill--success">{{ text('siteDiagnostic.localOnlyBadge') }}</span>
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
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>

      <div class="fr-snapshot-body">
        <div class="fr-snapshot-summary-grid">
          <div class="fr-snapshot-card" data-snapshot-rules-card>
            <div class="fr-snapshot-card-head">
              <span class="fr-snapshot-card-label">{{ text('siteDiagnostic.matchedRules') }}</span>
              <span class="fr-snapshot-meta-tag">{{ revisionLabel }}</span>
            </div>
            <div class="fr-snapshot-site-line">
              <code class="fr-snapshot-url">{{ siteDisplay }}</code>
              <span v-if="activeBundle.page.isInOpenShadowDom" class="fr-snapshot-pill fr-snapshot-pill--info" data-snapshot-shadow-badge>
                {{ text('siteDiagnostic.shadowDomBadge') }}
              </span>
            </div>
            <div class="fr-snapshot-pills">
              <template v-if="activeBundle.adaptationTrace.matchedRuleIds.length">
                <span
                  v-for="ruleId in activeBundle.adaptationTrace.matchedRuleIds"
                  :key="ruleId"
                  class="fr-snapshot-pill fr-snapshot-pill--brand"
                  data-snapshot-matched-rule
                >
                  {{ ruleId }}
                </span>
              </template>
              <span v-else class="fr-snapshot-muted-note">{{ text('siteDiagnostic.noMatchedRules') }}</span>
              <span
                v-for="ruleId in activeBundle.adaptationTrace.degradedRuleIds"
                :key="`degraded-${ruleId}`"
                class="fr-snapshot-pill fr-snapshot-pill--warning"
                data-snapshot-degraded-rule
              >
                {{ text('siteDiagnostic.degradedRules') }}: {{ ruleId }}
              </span>
            </div>
            <div class="fr-snapshot-decision">
              <span class="fr-snapshot-muted-note">{{ text('siteDiagnostic.targetDecision') }}:</span>
              <code class="fr-snapshot-decision-code">
                {{ activeBundle.adaptationTrace.targetDecision.kind }} · {{ activeBundle.adaptationTrace.targetDecision.reason }}
              </code>
            </div>
          </div>

          <div class="fr-snapshot-card" data-snapshot-privacy-card>
            <div class="fr-snapshot-card-head">
              <span class="fr-snapshot-card-label">{{ text('siteDiagnostic.privacySummaryTitle') }}</span>
              <span class="fr-snapshot-meta-tag fr-snapshot-tabular">{{ text('siteDiagnostic.sizeBytes', {bytes: jsonByteLength}) }}</span>
            </div>
            <div class="fr-snapshot-pills fr-snapshot-tabular">
              <span class="fr-snapshot-pill fr-snapshot-pill--success" data-snapshot-pii-count>
                {{ text('siteDiagnostic.piiBlocked', {count: redactionSummary.piiHits}) }}
              </span>
              <span class="fr-snapshot-pill fr-snapshot-pill--info" data-snapshot-attrs-count>
                {{ text('siteDiagnostic.attrsDropped', {count: redactionSummary.droppedAttributes}) }}
              </span>
              <span class="fr-snapshot-pill fr-snapshot-pill--neutral" data-snapshot-url-count>
                {{ text('siteDiagnostic.urlSanitized', {count: redactionSummary.urlSegmentsRedacted}) }}
              </span>
              <span class="fr-snapshot-pill fr-snapshot-pill--neutral" data-snapshot-nodes-count>
                {{ text('siteDiagnostic.nodesTruncated', {count: redactionSummary.truncatedNodes}) }}
              </span>
            </div>
          </div>
        </div>

        <div class="fr-snapshot-controls">
          <div class="fr-snapshot-control-block">
            <span class="fr-snapshot-control-label">{{ text('siteDiagnostic.modeLabel') }}</span>
            <div class="fr-snapshot-segmented" role="radiogroup" :aria-label="text('siteDiagnostic.modeLabel')">
              <button
                type="button"
                role="radio"
                data-snapshot-mode="structural-lorem"
                :aria-checked="currentMode === 'structural-lorem'"
                :class="['fr-snapshot-segment', {'is-active': currentMode === 'structural-lorem'}]"
                @click="selectMode('structural-lorem')"
              >
                {{ text('siteDiagnostic.modeLorem') }}
              </button>
              <button
                type="button"
                role="radio"
                data-snapshot-mode="pii-masked-only"
                :aria-checked="currentMode === 'pii-masked-only'"
                :class="['fr-snapshot-segment', {'is-active': currentMode === 'pii-masked-only'}]"
                @click="selectMode('pii-masked-only')"
              >
                {{ text('siteDiagnostic.modePiiOnly') }}
              </button>
            </div>
            <p class="fr-snapshot-mode-hint">
              {{ text(currentMode === 'structural-lorem' ? 'siteDiagnostic.modeLoremHint' : 'siteDiagnostic.modePiiOnlyHint') }}
            </p>
          </div>

          <div class="fr-snapshot-control-block">
            <span class="fr-snapshot-control-label">{{ text('siteDiagnostic.symptomLabel') }}</span>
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
        </div>

        <div class="fr-snapshot-preview-shell">
          <div class="fr-snapshot-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              data-snapshot-tab="dom"
              :aria-selected="activeTab === 'dom'"
              :class="['fr-snapshot-tab', {'is-active': activeTab === 'dom'}]"
              @click="activeTab = 'dom'"
            >
              {{ text('siteDiagnostic.tabDom') }}
            </button>
            <button
              type="button"
              role="tab"
              data-snapshot-tab="json"
              :aria-selected="activeTab === 'json'"
              :class="['fr-snapshot-tab', {'is-active': activeTab === 'json'}]"
              @click="activeTab = 'json'"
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
              <span class="fr-snapshot-card-label">{{ text('siteDiagnostic.computedStyles') }}</span>
              <div class="fr-snapshot-pills">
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
import {computed, nextTick, onBeforeUnmount, ref, useId, watch} from 'vue';
import type {SnapshotTextMode} from '@/src/core/site-adaptation/domSnapshot';
import {resolveUiLanguageFromLocale, translate, type TranslationParams} from '@/src/core/i18n';
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {
    formatSiteSnapshotIssueMarkdown,
    type SiteAdaptationDiagnosticBundle,
    type SiteDiagnosticSymptom,
} from '@/src/services/diagnostics/siteSnapshotReport';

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
const closeButton = ref<HTMLButtonElement>();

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
    if (!isOpen) return;
    activeTab.value = 'dom';
    void nextTick(() => {
        closeButton.value?.focus?.();
    });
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
const siteDisplay = computed(() => {
    const page = activeBundle.value!.page;
    return `${page.sanitizedOrigin}${page.sanitizedPathname}`;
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

function requestClose(): void {
    clearFeedback();
    emit('close');
}

function onEscape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    requestClose();
}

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

.fr-snapshot-dialog {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: min(86vh, 720px);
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
  padding: var(--fr-space-4) var(--fr-space-5);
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
  width: 16px;
  height: 16px;
}

.fr-snapshot-title {
  margin: 0;
  font-size: var(--fr-text-lg);
  font-weight: 600;
  line-height: 1.4;
  color: var(--fr-color-ink);
  overflow-wrap: anywhere;
}

.fr-snapshot-subtitle {
  margin: var(--fr-space-1) 0 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
  overflow-wrap: anywhere;
}

.fr-snapshot-close {
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out), color var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-snapshot-close:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.fr-snapshot-close svg {
  width: 16px;
  height: 16px;
}

.fr-snapshot-body {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-4);
  padding: var(--fr-space-4) var(--fr-space-5);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.fr-snapshot-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--fr-space-3);
}

.fr-snapshot-card {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  min-width: 0;
  padding: var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
}

.fr-snapshot-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
}

.fr-snapshot-card-label {
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.fr-snapshot-meta-tag {
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-snapshot-site-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-2);
}

.fr-snapshot-url,
.fr-snapshot-decision-code,
.fr-snapshot-style-chip {
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-ink);
  overflow-wrap: anywhere;
}

.fr-snapshot-pills {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1);
}

.fr-snapshot-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  line-height: 1.4;
}

.fr-snapshot-pill--success {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.fr-snapshot-pill--brand {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

.fr-snapshot-pill--warning {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.fr-snapshot-pill--info {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.fr-snapshot-pill--neutral {
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
}

.fr-snapshot-muted-note {
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
}

.fr-snapshot-decision {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-1);
  padding-top: var(--fr-space-1);
  border-top: 1px solid var(--fr-color-line);
}

.fr-snapshot-tabular {
  font-variant-numeric: tabular-nums;
}

.fr-snapshot-controls {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
}

.fr-snapshot-control-block {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
}

.fr-snapshot-control-label {
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.fr-snapshot-segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1);
  padding: var(--fr-space-1);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  width: fit-content;
  max-width: 100%;
}

.fr-snapshot-segment {
  min-height: 30px;
  padding: var(--fr-space-1) var(--fr-space-3);
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out), color var(--fr-duration-fast) var(--fr-ease-out);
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
  color: var(--fr-color-muted);
}

.fr-snapshot-symptom-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.fr-snapshot-chip {
  min-height: 30px;
  padding: var(--fr-space-1) var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-fast) var(--fr-ease-out), background-color var(--fr-duration-fast) var(--fr-ease-out), color var(--fr-duration-fast) var(--fr-ease-out);
}

.fr-snapshot-chip:hover {
  border-color: var(--fr-color-line-strong);
  color: var(--fr-color-ink);
}

.fr-snapshot-chip.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
}

.fr-snapshot-preview-shell {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
  overflow: hidden;
}

.fr-snapshot-tabs {
  display: flex;
  gap: var(--fr-space-1);
  padding: var(--fr-space-2) var(--fr-space-3) 0;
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
  cursor: pointer;
  transition: color var(--fr-duration-fast) var(--fr-ease-out), border-color var(--fr-duration-fast) var(--fr-ease-out);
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
  padding: var(--fr-space-3);
}

.fr-snapshot-code {
  margin: 0;
  max-height: 200px;
  padding: var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.fr-snapshot-styles-strip {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
}

.fr-snapshot-style-chip {
  padding: 2px var(--fr-space-2);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-surface);
}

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
  min-width: 160px;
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
  gap: var(--fr-space-2);
}

.fr-snapshot-btn {
  min-height: 36px;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  font: inherit;
  font-size: var(--fr-text-base);
  font-weight: 600;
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

@media (prefers-reduced-motion: reduce) {
  .fr-snapshot-dialog,
  .fr-snapshot-close,
  .fr-snapshot-segment,
  .fr-snapshot-chip,
  .fr-snapshot-tab,
  .fr-snapshot-btn {
    transition: none;
  }

  .fr-snapshot-btn:active:not(:disabled) {
    transform: none;
  }
}
</style>
