<!--
 * @file src/features/settings/ui/LocalCompanionSettings.vue
 * 文件职责：在设置中心提供 FOCP v1.1「本地算力伴侣（Local Companion）」单层分组卡片，与 EdgeAiResourceHub 及 SettingsGroup 共用统一的澄明编辑级视觉语言。
 * 主要内容：严格通过 Background 消息通道（LOCAL_COMPANION_MESSAGE_TYPE）读写状态与发起探测，采用与原生 SettingsGroup 一致的单层容器与 1px 细分隔线表单结构（零卡片套卡片）；顶部行将总开关与四态诚实状态灯齐平融入卡片首行；提供 36px 等高对齐的 127.0.0.1 回环地址与 192-bit 配对码输入行（含线性眼睛显隐 SVG 图标）、实时硬件/能力标签、桌面端 2 列单行按能力路由开关列表（窄屏自动 1 列、杜绝孤字断行）及嵌入卡片底部的盾牌图标安全承诺条；全部样式消费 tokens.css 语义变量（零硬编码十六进制色值），自动适配亮暗色与 10 套传统色皮肤。
 * 模块边界：纯设置中心 UI 与交互层，不直接发起回环 fetch 请求、不接触 browser.storage 或暴露明文云端 API Key；在 userscript 构建中被完全排除。
 -->
<template>
  <SettingsGroup
    id="local-companion-settings"
    data-testid="local-companion-settings"
    :title="t('localCompanion.title')"
    :description="t('localCompanion.description')"
  >
    <div class="companion-card">
      <!-- 首行：总开关 + 诚实连接状态灯（与上方标题栏左右严格齐平） -->
      <div class="companion-top-bar">
        <div class="companion-enable-copy">
          <div class="companion-heading-row">
            <strong class="companion-enable-title">{{ t('localCompanion.enableLabel') }}</strong>
            <span
              class="companion-status-pill"
              :class="`is-${statusState}`"
              role="status"
              data-testid="companion-status-pill"
              :data-status="statusState"
            >
              <i class="companion-status-dot" :class="`is-${statusState}`" aria-hidden="true" />
              <span>{{ statusLabel }}</span>
            </span>
          </div>
          <p class="companion-enable-desc">{{ t('localCompanion.enableDescription') }}</p>
        </div>

        <el-switch
          :model-value="prefs.enabled"
          class="settings-toggle"
          data-testid="companion-enable-switch"
          :disabled="busy"
          :aria-label="t('localCompanion.enableLabel')"
          @update:model-value="onToggleEnabled"
        />
      </div>

      <!-- 反馈提示横幅 -->
      <div v-if="feedbackText" class="companion-feedback-wrap">
        <p
          class="companion-feedback"
          :class="feedbackKind === 'error' ? 'is-error' : 'is-success'"
          :role="feedbackKind === 'error' ? 'alert' : 'status'"
          data-testid="companion-feedback"
        >
          {{ feedbackText }}
        </p>
      </div>

      <!-- 配置与配对区域（启用时展开，以 1px 细分隔线清晰分层） -->
      <div v-if="prefs.enabled" class="companion-body" data-testid="companion-body">
        <!-- 1. 本机回环地址与测试连接 -->
        <section class="companion-section">
          <div class="companion-section-head">
            <label class="companion-label" for="companion-endpoint-input">
              {{ t('localCompanion.endpointLabel') }}
            </label>
          </div>
          <div class="companion-input-row">
            <input
              id="companion-endpoint-input"
              :value="endpointDraft"
              type="url"
              class="companion-input is-mono"
              data-testid="companion-endpoint-input"
              :placeholder="t('localCompanion.endpointPlaceholder')"
              :disabled="busy"
              :aria-invalid="!endpointValid ? 'true' : undefined"
              :aria-describedby="!endpointValid ? 'companion-endpoint-error' : undefined"
              @input="endpointDraft = ($event.target as HTMLInputElement).value"
              @blur="commitEndpoint"
            >
            <el-button
              type="primary"
              class="companion-action-btn"
              data-testid="companion-test-btn"
              :disabled="busy || !endpointValid"
              :loading="testing"
              @click="handleTestConnection"
            >
              {{ testing ? t('localCompanion.action.testing') : t('localCompanion.action.test') }}
            </el-button>
          </div>
          <p
            v-if="!endpointValid"
            id="companion-endpoint-error"
            class="companion-inline-error"
            role="alert"
            data-testid="companion-endpoint-error"
          >
            {{ t('localCompanion.endpointInvalid') }}
          </p>
        </section>

        <!-- 2. 192-bit 一次性配对码 -->
        <section class="companion-section">
          <div class="companion-section-head">
            <label class="companion-label" for="companion-pair-input">
              {{ t('localCompanion.pairCodeLabel') }}
            </label>
            <span
              class="companion-token-meta"
              :class="{'is-paired': paired}"
              data-testid="companion-token-status"
            >
              {{ paired ? t('localCompanion.tokenStatusPaired', {masked: maskedToken}) : t('localCompanion.tokenStatusUnpaired') }}
            </span>
          </div>

          <div class="companion-input-row">
            <div class="companion-secret-wrap">
              <input
                id="companion-pair-input"
                :value="pairCodeDraft"
                type="text"
                class="companion-input is-mono is-secret"
                :class="{'is-masked': !showPairCode}"
                data-testid="companion-pair-input"
                data-secret-input
                :data-secret-masked="showPairCode ? 'false' : 'true'"
                autocomplete="off"
                spellcheck="false"
                autocapitalize="off"
                autocorrect="off"
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                :placeholder="t('localCompanion.pairCodePlaceholder')"
                :disabled="busy"
                :aria-invalid="pairCodeDraft.trim().length > 0 && !pairCodeValid ? 'true' : undefined"
                @input="pairCodeDraft = ($event.target as HTMLInputElement).value"
              >
              <button
                type="button"
                class="companion-mask-btn"
                data-testid="companion-mask-toggle"
                :disabled="busy"
                :aria-label="t('localCompanion.action.toggleMask')"
                :title="t('localCompanion.action.toggleMask')"
                :aria-pressed="showPairCode"
                @mousedown.prevent
                @click="showPairCode = !showPairCode"
              >
                <svg
                  v-if="showPairCode"
                  class="companion-icon"
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                  <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                  <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
                  <line x1="2" y1="2" x2="22" y2="22" />
                </svg>
                <svg
                  v-else
                  class="companion-icon"
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </button>
            </div>

            <div class="companion-pair-actions">
              <el-button
                type="primary"
                class="companion-action-btn"
                data-testid="companion-pair-btn"
                :disabled="busy || !endpointValid || !pairCodeValid"
                :loading="pairing"
                @click="handlePair"
              >
                {{ pairing ? t('localCompanion.action.pairing') : t('localCompanion.action.pair') }}
              </el-button>
              <el-button
                v-if="paired"
                class="companion-action-btn"
                data-testid="companion-unpair-btn"
                :disabled="busy"
                @click="handleUnpair"
              >
                {{ t('localCompanion.action.unpair') }}
              </el-button>
            </div>
          </div>

          <p
            v-if="pairCodeDraft.trim().length > 0 && !pairCodeValid"
            class="companion-inline-error"
            role="alert"
            data-testid="companion-pair-error"
          >
            {{ t('localCompanion.pairCodeInvalid') }}
          </p>
        </section>

        <!-- 3. 已发现的本机算力能力 -->
        <section class="companion-section" data-testid="companion-capabilities-panel">
          <div class="companion-section-head">
            <span class="companion-label">{{ t('localCompanion.capabilitiesTitle') }}</span>
            <span v-if="hardwareLabel" class="companion-hw-pill" data-testid="companion-hardware-badge">
              {{ t('localCompanion.hardwareLabel') }}: {{ hardwareLabel }}
            </span>
          </div>

          <div v-if="discoveredCapabilities.length > 0" class="companion-cap-tags" data-testid="companion-cap-tags">
            <span
              v-for="cap in discoveredCapabilities"
              :key="cap"
              class="companion-cap-chip"
              :data-discovered-cap="cap"
            >
              {{ t(`localCompanion.capability.${cap}`) }}
            </span>
          </div>
          <p v-else class="companion-muted" data-testid="companion-cap-empty">
            {{ t('localCompanion.capabilitiesEmpty') }}
          </p>
        </section>

        <!-- 4. 按能力路由策略（桌面端 2 列清爽单行开关列表，窄屏 1 列） -->
        <section class="companion-section companion-routing-section" data-testid="companion-routing-panel">
          <div class="companion-section-head">
            <span class="companion-label">{{ t('localCompanion.routingTitle') }}</span>
          </div>
          <div class="companion-routing-grid">
            <label
              v-for="cap in LOCAL_COMPANION_CAPABILITIES"
              :key="cap"
              class="companion-routing-item"
              :data-routing-item="cap"
            >
              <span class="companion-routing-name">{{ t(`localCompanion.capability.${cap}`) }}</span>
              <el-switch
                :model-value="prefs.routing[cap]"
                class="settings-toggle"
                :data-testid="`companion-route-${cap}`"
                :disabled="busy"
                :aria-label="t(`localCompanion.capability.${cap}`)"
                @update:model-value="onToggleCapability(cap, Boolean($event))"
              />
            </label>
          </div>
        </section>

        <!-- 5. 嵌入式安全承诺底栏 -->
        <footer class="companion-safety-bar" data-testid="companion-safety-note">
          <svg
            class="companion-safety-icon"
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          <p class="companion-safety-text">{{ t('localCompanion.syncSafetyNote') }}</p>
        </footer>
      </div>
    </div>
  </SettingsGroup>
</template>

<script setup lang="ts">
import {computed, onMounted, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {
  DEFAULT_LOCAL_COMPANION_PREFERENCES,
  LOCAL_COMPANION_CAPABILITIES,
  LOCAL_COMPANION_MESSAGE_TYPE,
  isValidCompanionPairingCode,
  isValidLocalCompanionBaseUrl,
  normalizeLocalCompanionBaseUrl,
  type LocalCompanionCapability,
  type LocalCompanionConnectionState,
  type LocalCompanionPreferences,
} from '@/src/core/config/localCompanion';
import type {LocalCompanionStatusSnapshot} from '@/src/services/local-companion/router';
import {useUiI18n} from '@/src/ui/i18n';
import SettingsGroup from './components/SettingsGroup.vue';

const props = withDefaults(defineProps<{active?: boolean}>(), {active: true});
const {t} = useUiI18n();

const snapshot = ref<LocalCompanionStatusSnapshot>({
  state: 'disabled',
  preferences: DEFAULT_LOCAL_COMPANION_PREFERENCES,
  paired: false,
  maskedToken: '',
  discoveredCapabilities: [],
});
const loaded = ref(false);
const endpointDraft = ref<string>(DEFAULT_LOCAL_COMPANION_PREFERENCES.baseUrl);
const pairCodeDraft = ref('');
const showPairCode = ref(false);
const loading = ref(false);
const testing = ref(false);
const pairing = ref(false);
const feedbackText = ref('');
const feedbackKind = ref<'success' | 'error'>('success');

const busy = computed(() => loading.value || testing.value || pairing.value);
const prefs = computed<LocalCompanionPreferences>(() => snapshot.value.preferences);
const statusState = computed<LocalCompanionConnectionState>(() => snapshot.value.state);
const paired = computed(() => snapshot.value.paired);
const maskedToken = computed(() => snapshot.value.maskedToken);
const hardwareLabel = computed(() => snapshot.value.hardware ?? '');
const discoveredCapabilities = computed(() => snapshot.value.discoveredCapabilities);

const endpointValid = computed(() => isValidLocalCompanionBaseUrl(endpointDraft.value));
const pairCodeValid = computed(() => isValidCompanionPairingCode(pairCodeDraft.value));

const statusLabel = computed(() => {
  const keyMap: Record<LocalCompanionConnectionState, string> = {
    disabled: 'localCompanion.status.disabled',
    disconnected: 'localCompanion.status.disconnected',
    ready: 'localCompanion.status.ready',
    'fallback-browser': 'localCompanion.status.fallbackBrowser',
  };
  return t(keyMap[statusState.value]);
});

function applySnapshot(next: LocalCompanionStatusSnapshot): void {
  snapshot.value = next;
  loaded.value = true;
  endpointDraft.value = next.preferences.baseUrl;
}

async function sendCompanionAction(payload: Record<string, unknown>): Promise<LocalCompanionStatusSnapshot | null> {
  const response = await browser.runtime.sendMessage({
    type: LOCAL_COMPANION_MESSAGE_TYPE,
    ...payload,
  }) as {success?: boolean; snapshot?: LocalCompanionStatusSnapshot; error?: string} | undefined;
  if (response?.success && response.snapshot) {
    applySnapshot(response.snapshot);
    return response.snapshot;
  }
  return null;
}

async function loadStatus(): Promise<void> {
  loading.value = true;
  try {
    await sendCompanionAction({action: 'status'});
  } catch {
    feedbackKind.value = 'error';
    feedbackText.value = t('localCompanion.feedback.unreachable');
  } finally {
    loading.value = false;
  }
}

async function onToggleEnabled(nextValue: unknown): Promise<void> {
  const enabled = Boolean(nextValue);
  loading.value = true;
  feedbackText.value = '';
  try {
    await sendCompanionAction({action: 'updatePrefs', patch: {enabled}});
  } catch {
    feedbackKind.value = 'error';
    feedbackText.value = t('localCompanion.feedback.unreachable');
  } finally {
    loading.value = false;
  }
}

async function commitEndpoint(): Promise<void> {
  const normalized = normalizeLocalCompanionBaseUrl(endpointDraft.value);
  if (!normalized || normalized === prefs.value.baseUrl) return;
  loading.value = true;
  try {
    await sendCompanionAction({action: 'updatePrefs', patch: {baseUrl: normalized}});
  } finally {
    loading.value = false;
  }
}

async function handleTestConnection(): Promise<void> {
  if (!endpointValid.value) return;
  await commitEndpoint();
  testing.value = true;
  feedbackText.value = '';
  try {
    const next = await sendCompanionAction({action: 'test'});
    if (next && next.protocolVersion) {
      feedbackKind.value = 'success';
      feedbackText.value = t('localCompanion.feedback.connected', {
        version: next.protocolVersion,
        count: next.discoveredCapabilities.length,
      });
    } else {
      feedbackKind.value = 'error';
      feedbackText.value = t('localCompanion.feedback.unreachable');
    }
  } catch {
    feedbackKind.value = 'error';
    feedbackText.value = t('localCompanion.feedback.unreachable');
  } finally {
    testing.value = false;
  }
}

async function handlePair(): Promise<void> {
  if (!endpointValid.value || !pairCodeValid.value) return;
  await commitEndpoint();
  pairing.value = true;
  feedbackText.value = '';
  try {
    const next = await sendCompanionAction({action: 'pair', code: pairCodeDraft.value.trim()});
    if (next?.paired) {
      pairCodeDraft.value = '';
      showPairCode.value = false;
      feedbackKind.value = 'success';
      feedbackText.value = t('localCompanion.feedback.paired');
    } else {
      feedbackKind.value = 'error';
      feedbackText.value = t('localCompanion.feedback.pairFailed');
    }
  } catch {
    feedbackKind.value = 'error';
    feedbackText.value = t('localCompanion.feedback.pairFailed');
  } finally {
    pairing.value = false;
  }
}

async function handleUnpair(): Promise<void> {
  loading.value = true;
  feedbackText.value = '';
  try {
    await sendCompanionAction({action: 'unpair'});
    showPairCode.value = false;
    feedbackKind.value = 'success';
    feedbackText.value = t('localCompanion.feedback.unpaired');
  } catch {
    feedbackKind.value = 'error';
    feedbackText.value = t('localCompanion.feedback.unreachable');
  } finally {
    loading.value = false;
  }
}

async function onToggleCapability(capability: LocalCompanionCapability, enabled: boolean): Promise<void> {
  loading.value = true;
  try {
    await sendCompanionAction({
      action: 'updatePrefs',
      patch: {routing: {...prefs.value.routing, [capability]: enabled}},
    });
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  if (props.active) void loadStatus();
});

watch(() => props.active, isActive => {
  if (!isActive) showPairCode.value = false;
  if (isActive && !loaded.value) void loadStatus();
});

watch(busy, isBusy => {
  if (isBusy) showPairCode.value = false;
});
</script>

<style scoped>
.companion-card {
  display: flex;
  flex-direction: column;
}

.companion-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-4);
  min-height: var(--fr-settings-row-min-height, 62px);
  padding: var(--fr-settings-row-padding-block, 14px) var(--fr-card-padding-inline, var(--fr-space-5));
}

.companion-enable-copy {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  min-width: 0;
  flex: 1;
}

.companion-heading-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-enable-title {
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.45;
  color: var(--fr-color-ink);
}

.companion-enable-desc {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.55;
  color: var(--fr-color-muted);
}

.companion-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
}

.companion-status-pill.is-ready {
  border-color: color-mix(in srgb, var(--fr-success) 30%, var(--fr-color-line));
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.companion-status-pill.is-fallback-browser {
  border-color: color-mix(in srgb, var(--fr-warning) 30%, var(--fr-color-line));
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.companion-status-pill.is-disconnected {
  border-color: color-mix(in srgb, var(--fr-danger) 28%, var(--fr-color-line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.companion-status-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-muted);
  flex-shrink: 0;
}

.companion-status-dot.is-ready {
  background: var(--fr-success-indicator);
  box-shadow: var(--fr-success-indicator-ring);
}

.companion-status-dot.is-fallback-browser {
  background: var(--fr-warning);
}

.companion-status-dot.is-disconnected {
  background: var(--fr-danger);
}

.companion-feedback-wrap {
  padding: 0 var(--fr-card-padding-inline, var(--fr-space-5)) var(--fr-space-3);
}

.companion-feedback {
  margin: 0;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  font-size: var(--fr-text-sm);
  line-height: 1.5;
}

.companion-feedback.is-success {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.companion-feedback.is-error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.companion-body {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--fr-card-border, var(--fr-color-line));
}

.companion-section {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: var(--fr-space-4) var(--fr-card-padding-inline, var(--fr-space-5));
}

.companion-section + .companion-section {
  border-top: 1px solid var(--fr-card-border, var(--fr-color-line));
}

.companion-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-label {
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.45;
  color: var(--fr-color-ink);
}

.companion-token-meta {
  font-size: var(--fr-text-xs);
  line-height: 1.4;
  color: var(--fr-color-muted);
  font-family: var(--fr-font-mono);
  font-variant-numeric: tabular-nums;
}

.companion-token-meta.is-paired {
  padding: 2px 8px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-success-soft);
  color: var(--fr-success);
  font-weight: 600;
}

.companion-input-row {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-width: 0;
}

.companion-secret-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 220px;
  min-width: 0;
}

.companion-input {
  flex: 1 1 220px;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-control-radius, var(--fr-radius-sm));
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-base);
  line-height: 1.4;
  box-sizing: border-box;
  transition:
    border-color var(--fr-duration-fast) var(--fr-ease-out),
    box-shadow var(--fr-duration-fast) var(--fr-ease-out);
}

.companion-input.is-mono {
  font-family: var(--fr-font-mono);
}

.companion-input.is-secret {
  padding-right: 40px;
}

.companion-input.is-masked {
  -webkit-text-security: disc;
}

.companion-input.is-masked::placeholder {
  -webkit-text-security: none;
}

.companion-input:hover:not(:disabled) {
  border-color: var(--fr-color-brand-border);
}

.companion-input:focus-visible {
  border-color: var(--fr-color-brand);
  box-shadow: var(--fr-focus-ring);
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 1px;
}

.companion-input[aria-invalid="true"] {
  border-color: var(--fr-danger);
}

.companion-mask-btn {
  position: absolute;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    color var(--fr-duration-instant) var(--fr-ease-out);
}

.companion-mask-btn:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.companion-mask-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.companion-mask-btn:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 1px;
}

.companion-icon {
  display: block;
  flex-shrink: 0;
}

.companion-pair-actions {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  flex-shrink: 0;
}

.companion-input-row :deep(.el-button.companion-action-btn) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: 36px;
  min-height: 36px;
  margin-left: 0;
  padding: 0 var(--fr-space-4);
  border-radius: var(--fr-control-radius, var(--fr-radius-sm));
  font-size: var(--fr-text-base);
  font-weight: 500;
  line-height: 1;
  transition:
    background-color var(--fr-duration-instant) var(--fr-ease-out),
    border-color var(--fr-duration-instant) var(--fr-ease-out),
    transform var(--fr-duration-instant) var(--fr-ease-out);
}

.companion-input-row :deep(.el-button.companion-action-btn:active:not(:disabled)) {
  transform: scale(0.985);
}

.companion-input-row :deep(.el-button.companion-action-btn > span) {
  white-space: nowrap;
  overflow-wrap: normal;
  line-height: 1;
}

.companion-inline-error {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  color: var(--fr-danger);
}

.companion-hw-pill {
  padding: 2px 10px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-brand-soft, var(--fr-color-brand-soft));
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  font-family: var(--fr-font-mono);
  font-variant-numeric: tabular-nums;
}

.companion-cap-tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-cap-chip {
  padding: 4px 10px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1.35;
}

.companion-muted {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.55;
  color: var(--fr-color-muted);
}

.companion-routing-section {
  padding-bottom: var(--fr-space-3);
}

.companion-routing-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: var(--fr-space-6);
  row-gap: 0;
}

.companion-routing-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3);
  min-width: 0;
  min-height: 48px;
  padding: var(--fr-space-1) var(--fr-space-2);
  margin-inline: calc(var(--fr-space-2) * -1);
  border-bottom: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-xs);
  cursor: pointer;
  transition: background-color var(--fr-duration-instant) var(--fr-ease-out);
}

.companion-routing-item:hover {
  background: var(--fr-color-surface-soft);
}

.companion-routing-item:nth-last-child(-n + 2) {
  border-bottom: 0;
}

.companion-routing-name {
  min-width: 0;
  font-size: var(--fr-text-base);
  font-weight: 500;
  line-height: 1.45;
  color: var(--fr-color-ink);
  word-break: keep-all;
  overflow-wrap: break-word;
}

.companion-safety-bar {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3) var(--fr-card-padding-inline, var(--fr-space-5));
  border-top: 1px solid var(--fr-card-border, var(--fr-color-line));
  background: var(--fr-color-surface-soft);
}

.companion-safety-icon {
  flex-shrink: 0;
  color: var(--fr-success);
}

.companion-safety-text {
  margin: 0;
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  color: var(--fr-color-muted);
}

@media (max-width: 780px) {
  .companion-routing-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .companion-routing-item:nth-last-child(2) {
    border-bottom: 1px solid var(--fr-color-line);
  }

  .companion-routing-item:last-child {
    border-bottom: 0;
  }
}

@media (max-width: 560px) {
  .companion-input-row {
    flex-wrap: wrap;
  }

  .companion-pair-actions {
    width: 100%;
    justify-content: flex-end;
  }
}

@media (prefers-reduced-motion: reduce) {
  .companion-input,
  .companion-mask-btn,
  .companion-routing-item,
  .companion-input-row :deep(.el-button.companion-action-btn) {
    transition: none;
  }

  .companion-input-row :deep(.el-button.companion-action-btn:active:not(:disabled)) {
    transform: none;
  }
}

@media (forced-colors: active) {
  .companion-mask-btn {
    color: ButtonText;
  }

  .companion-mask-btn:focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .companion-mask-btn::after {
    content: '';
    position: absolute;
    inset: -8px;
  }
}
</style>
