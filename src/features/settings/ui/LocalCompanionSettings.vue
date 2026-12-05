<!--
 * @file src/features/settings/ui/LocalCompanionSettings.vue
 * 文件职责：在设置中心提供 FOCP v1.1「本地算力伴侣（Local Companion）」管理卡片，呈现诚实连接状态灯、安全配对网关、本机能力发现标签与按能力路由开关。
 * 主要内容：严格通过 Background 消息通道（LOCAL_COMPANION_MESSAGE_TYPE）读写状态与发起探测，支持未启用/未连接/已配对就绪/已降级回浏览器运行四态状态灯、127.0.0.1 回环地址实时校验、192-bit 一次性配对码脱敏掩码输入、一键测试连接与解除配对、实时渲染已发现的硬件与原生算力能力标签及按能力路由开关；全部样式消费 tokens.css 语义变量（零硬编码十六进制色值），自动适配亮暗色与 10 套传统色皮肤。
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
      <!-- 顶部：总开关 + 诚实连接状态灯 -->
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
      <p
        v-if="feedbackText"
        class="companion-feedback"
        :class="feedbackKind === 'error' ? 'is-error' : 'is-success'"
        :role="feedbackKind === 'error' ? 'alert' : 'status'"
        data-testid="companion-feedback"
      >
        {{ feedbackText }}
      </p>

      <!-- 配置与配对区域（启用时展开） -->
      <div v-if="prefs.enabled" class="companion-body" data-testid="companion-body">
        <!-- 回环地址与一键测试连接 -->
        <section class="companion-panel">
          <div class="companion-field-row">
            <label class="companion-field">
              <span class="companion-label">{{ t('localCompanion.endpointLabel') }}</span>
              <input
                :value="endpointDraft"
                type="url"
                class="companion-input"
                data-testid="companion-endpoint-input"
                :placeholder="t('localCompanion.endpointPlaceholder')"
                :disabled="busy"
                :aria-invalid="!endpointValid ? 'true' : undefined"
                :aria-describedby="!endpointValid ? 'companion-endpoint-error' : undefined"
                @input="endpointDraft = ($event.target as HTMLInputElement).value"
                @blur="commitEndpoint"
              >
            </label>
            <el-button
              size="small"
              type="primary"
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

        <!-- 192-bit 安全配对区 -->
        <section class="companion-panel">
          <div class="companion-panel-head">
            <span class="companion-label">{{ t('localCompanion.pairCodeLabel') }}</span>
            <span class="companion-token-meta" data-testid="companion-token-status">
              {{ paired ? t('localCompanion.tokenStatusPaired', {masked: maskedToken}) : t('localCompanion.tokenStatusUnpaired') }}
            </span>
          </div>

          <div class="companion-field-row">
            <div class="companion-secret-wrap">
              <input
                :value="pairCodeDraft"
                :type="showPairCode ? 'text' : 'password'"
                class="companion-input is-mono"
                data-testid="companion-pair-input"
                autocomplete="off"
                spellcheck="false"
                :placeholder="t('localCompanion.pairCodePlaceholder')"
                :disabled="busy"
                :aria-invalid="pairCodeDraft.trim().length > 0 && !pairCodeValid ? 'true' : undefined"
                @input="pairCodeDraft = ($event.target as HTMLInputElement).value"
              >
              <button
                type="button"
                class="companion-mask-btn"
                data-testid="companion-mask-toggle"
                :aria-label="t('localCompanion.action.toggleMask')"
                :aria-pressed="showPairCode"
                @click="showPairCode = !showPairCode"
              >
                {{ showPairCode ? '●' : '○' }}
              </button>
            </div>

            <div class="companion-pair-actions">
              <el-button
                size="small"
                type="primary"
                data-testid="companion-pair-btn"
                :disabled="busy || !endpointValid || !pairCodeValid"
                :loading="pairing"
                @click="handlePair"
              >
                {{ pairing ? t('localCompanion.action.pairing') : t('localCompanion.action.pair') }}
              </el-button>
              <el-button
                v-if="paired"
                size="small"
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

        <!-- 实时本机硬件与能力发现标签 -->
        <section class="companion-panel" data-testid="companion-capabilities-panel">
          <div class="companion-panel-head">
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

        <!-- 按能力路由策略开关 -->
        <section class="companion-panel" data-testid="companion-routing-panel">
          <div class="companion-panel-head">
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

        <p class="companion-safety-note" data-testid="companion-safety-note">
          {{ t('localCompanion.syncSafetyNote') }}
        </p>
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
  if (isActive && !loaded.value) void loadStatus();
});
</script>

<style scoped>
.companion-card {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
}

.companion-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--fr-space-3);
}

.companion-enable-copy {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  min-width: 0;
}

.companion-heading-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-enable-title {
  font-size: var(--fr-text-md);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.companion-enable-desc {
  margin: 0;
  font-size: var(--fr-text-sm);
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

.companion-feedback {
  margin: 0;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  font-size: var(--fr-text-sm);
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
  gap: var(--fr-space-3);
}

.companion-panel {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
}

.companion-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-label {
  font-size: var(--fr-text-sm);
  font-weight: 600;
  color: var(--fr-color-ink);
}

.companion-token-meta {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-family: var(--fr-font-mono);
}

.companion-field-row {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}

.companion-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1 1 220px;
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
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-base);
  box-sizing: border-box;
  transition: border-color var(--fr-duration-fast) var(--fr-ease-out);
}

.companion-input.is-mono {
  font-family: var(--fr-font-mono);
  padding-right: 36px;
}

.companion-input:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.companion-mask-btn {
  position: absolute;
  right: 6px;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
}

.companion-mask-btn:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
}

.companion-mask-btn:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.companion-pair-actions {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
}

.companion-inline-error {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-danger);
}

.companion-hw-pill {
  padding: 2px 8px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-brand-soft, var(--fr-color-brand-soft));
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-xs);
  font-weight: 600;
  font-family: var(--fr-font-mono);
}

.companion-cap-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.companion-cap-chip {
  padding: 3px 9px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
}

.companion-muted {
  margin: 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
}

.companion-routing-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--fr-space-2);
}

.companion-routing-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: var(--fr-space-2) var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface);
}

.companion-routing-name {
  font-size: var(--fr-text-sm);
  color: var(--fr-color-ink);
  overflow-wrap: anywhere;
}

.companion-safety-note {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}

@media (prefers-reduced-motion: reduce) {
  .companion-input {
    transition: none;
  }
}
</style>
