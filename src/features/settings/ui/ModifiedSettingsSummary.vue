<!--
 * @file src/features/settings/ui/ModifiedSettingsSummary.vue
 * 文件职责：在 Options 页面以弹窗形式展示所有与默认配置不同的公开设置项，支持一键跳转定位与单项安全恢复默认。
 * 主要内容：消费 `buildModifiedSettingsOverview` 生成的脱敏分组差异（排除凭据与敏感键），每行显示默认 → 当前值预览、直达按钮和面向安全标量/映射项的单项恢复默认按钮；恢复操作经权威配置 store `requestConfigPatch` 提交并防重入。
 * 模块边界：不直接读写 browser.storage，不维护独立配置副本；导航跳转交由父组件 OptionsApp.vue 执行。
 -->
<template>
  <el-dialog
    :model-value="visible"
    class="modified-settings-dialog"
    data-testid="modified-settings-dialog"
    :title="t('settingsUx.modified.title')"
    width="min(640px, calc(100vw - 32px))"
    align-center
    :append-to-body="!optionsUiRoot"
    destroy-on-close
    @update:model-value="emit('update:visible', Boolean($event))"
  >
    <div class="modified-overview-body">
      <header class="modified-overview-header">
        <p class="modified-overview-subtitle">{{ t('settingsUx.modified.subtitle') }}</p>
        <span class="modified-count-pill" :class="{'is-empty': overview.count === 0}" data-testid="modified-settings-count">
          {{ t('settingsUx.modified.countBadge', {count: overview.count}) }}
        </span>
      </header>

      <div v-if="overview.groups.length === 0" class="modified-empty-state" role="status" data-testid="modified-settings-empty">
        <UiIcon name="check-circle" :size="24" />
        <strong>{{ t('settingsUx.modified.emptyTitle') }}</strong>
        <p>{{ t('settingsUx.modified.emptyDescription') }}</p>
      </div>

      <div v-else class="modified-groups-list" data-testid="modified-settings-groups">
        <section v-for="group in overview.groups" :key="group.id" class="modified-group" :data-modified-group="group.id">
          <h3 class="modified-group-heading">
            <span>{{ translateLegacy(group.label) }}</span>
            <small>{{ group.items.length }}</small>
          </h3>
          <ul class="modified-items-list">
            <li v-for="item in group.items" :key="item.key" class="modified-item-row" :data-modified-key="item.key">
              <div class="modified-item-info">
                <strong class="modified-item-label">{{ translateLegacy(item.label) }}</strong>
                <div class="modified-item-values">
                  <span class="modified-value-before" :title="translateLegacy(item.before)">
                    <em>{{ t('settingsUx.modified.defaultLabel') }}</em>
                    <span>{{ translateLegacy(item.before) }}</span>
                  </span>
                  <span class="modified-value-arrow" aria-hidden="true">→</span>
                  <span class="modified-value-after" :title="translateLegacy(item.after)">
                    <em>{{ t('settingsUx.modified.currentLabel') }}</em>
                    <span>{{ translateLegacy(item.after) }}</span>
                  </span>
                </div>
              </div>
              <div class="modified-item-actions">
                <button
                  type="button"
                  class="modified-action-btn is-jump"
                  :data-modified-jump="item.key"
                  :disabled="busyKey === item.key"
                  @click="jumpToSetting(item)"
                >
                  <span>{{ t('settingsUx.modified.jump') }}</span>
                  <UiIcon name="arrow-right" :size="13" />
                </button>
                <button
                  v-if="item.canReset"
                  type="button"
                  class="modified-action-btn is-reset"
                  :data-modified-reset="item.key"
                  :disabled="busyKey !== null"
                  @click="resetSingleField(item)"
                >
                  <UiIcon name="rotate-ccw" :size="13" />
                  <span>{{ t('settingsUx.modified.reset') }}</span>
                </button>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <p class="modified-privacy-note">
        <UiIcon name="shield" :size="13" />
        <span>{{ t('settingsUx.modified.privacyNote') }}</span>
      </p>
    </div>

    <template #footer>
      <el-button @click="emit('update:visible', false)">{{ t('common.close') }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {computed, inject, onBeforeUnmount, ref} from 'vue';
import browser from 'webextension-polyfill';
import {ElMessage} from 'element-plus';
import {normalizeConfig} from '@/src/core/config/model';
import {requestConfigPatch} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {
  buildModifiedSettingsOverview,
  buildSingleFieldResetPatch,
  type ModifiedSettingDestination,
  type ModifiedSettingEntry,
} from '../model/modifiedSettings';

const props = defineProps<{
  visible: boolean;
  configSnapshot: unknown;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
  navigate: [destination: ModifiedSettingDestination];
}>();

const optionsUiRoot = inject<HTMLElement | null | undefined>('fluentread:options-ui-root', undefined);
const {t, translateLegacy} = useUiI18n();
const busyKey = ref<string | null>(null);
let disposed = false;

onBeforeUnmount(() => {
  disposed = true;
});

const overview = computed(() => buildModifiedSettingsOverview(props.configSnapshot));

function jumpToSetting(item: ModifiedSettingEntry): void {
  emit('update:visible', false);
  emit('navigate', item.destination);
}

async function resetSingleField(item: ModifiedSettingEntry): Promise<void> {
  if (busyKey.value !== null) return;
  const currentConfig = normalizeConfig(props.configSnapshot);
  // 重置按钮仅对 item.canReset 渲染，isSafeResettableDiffKey 保证 patch 非空。
  const patch = buildSingleFieldResetPatch(item.key, currentConfig)!;
  busyKey.value = item.key;
  try {
    await requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
    if (disposed) return;
    const label = translateLegacy(item.label);
    const message = t('settingsUx.modified.resetSuccess', {label});
    ElMessage.success(optionsUiRoot ? {message, appendTo: optionsUiRoot} : message);
  } catch (error) {
    console.warn('[FluentRead] 单项恢复默认失败', error);
    if (disposed) return;
    const message = t('settingsUx.modified.resetFailed');
    ElMessage.error(optionsUiRoot ? {message, appendTo: optionsUiRoot} : message);
  } finally {
    if (!disposed) busyKey.value = null;
  }
}
</script>

<style scoped>
.modified-overview-body {
  display: grid;
  gap: 14px;
}

.modified-overview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
}

.modified-overview-subtitle {
  margin: 0;
  flex: 1 1 260px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.55;
}

.modified-count-pill {
  flex: none;
  padding: 4px 10px;
  border-radius: 999px;
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-count-pill.is-empty {
  color: var(--fr-success);
  background: var(--fr-success-soft);
}

.modified-empty-state {
  display: grid;
  justify-items: center;
  gap: 6px;
  padding: 28px 18px;
  border: 1px dashed var(--line);
  border-radius: 12px;
  color: var(--muted);
  text-align: center;
}

.modified-empty-state strong {
  color: var(--ink);
  font-size: 13px;
}

.modified-empty-state p {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}

.modified-groups-list {
  display: grid;
  gap: 14px;
  max-height: min(52vh, 460px);
  padding-right: 4px;
  overflow-y: auto;
}

.modified-group {
  display: grid;
  gap: 6px;
}

.modified-group-heading {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: var(--ink);
  font-size: 12px;
  font-weight: 600;
}

.modified-group-heading small {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.modified-items-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  overflow: hidden;
}

.modified-item-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding: 11px 14px;
}

.modified-item-row + .modified-item-row {
  border-top: 1px solid var(--line);
}

.modified-item-info {
  display: grid;
  gap: 4px;
  flex: 1 1 260px;
  min-width: 0;
}

.modified-item-label {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.modified-item-values {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 11.5px;
  line-height: 1.5;
}

.modified-value-before,
.modified-value-after {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.modified-value-before em,
.modified-value-after em {
  font-style: normal;
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted);
}

.modified-value-before span {
  color: var(--muted);
}

.modified-value-after span {
  color: var(--ink);
  font-weight: 500;
}

.modified-value-arrow {
  color: var(--muted);
}

.modified-item-actions {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 6px;
}

.modified-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-control-radius, 8px);
  color: var(--ink);
  background: var(--surface);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 140ms ease, color 140ms ease, background-color 140ms ease;
}

.modified-action-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--brand) 42%, var(--line));
  color: var(--brand-strong);
  background: var(--brand-soft);
}

.modified-action-btn.is-reset {
  color: var(--muted);
}

.modified-action-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.modified-action-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.modified-privacy-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
}

@media (prefers-reduced-motion: reduce) {
  .modified-action-btn {
    transition: none;
  }
}
</style>
