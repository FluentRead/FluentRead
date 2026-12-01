<!--
 * @file src/features/settings/ui/ScenarioPresetsSettings.vue
 * 文件职责：在通用设置中直接呈现五大核心阅读场景预设卡片，支持单卡片一键应用、多选组合合并与一键撤销，并实时标识当前配置已满足的场景。
 * 主要内容：复用 core/config/scenarioPresets 的五类场景定义、满足态判定与非破坏性补丁计算，为每张卡片渲染统一线条图标、能力标签、已满足徽章与带勾选图标的满足态按钮；支持单点一键应用及多选组合预览，组合应用成功后自动清空选中项，并在应用前捕获变更字段原值以呈现可一键撤销或关闭的轻量状态条。
 * 模块边界：只负责场景预设的交互展示、预览、撤销快照与回调触发，不直接读写浏览器存储；实际配置提交通过父组件传入的 applyPatch 或回退更新绑定 config 完成。
-->
<template>
  <SettingsGroup
    :title="t('scenarioPresets.settings.title')"
    :description="t('scenarioPresets.settings.description')"
    data-testid="scenario-presets-settings"
  >
    <div class="scenario-presets-panel" data-testid="scenario-presets-panel">
      <div class="scenario-presets-grid" role="group" :aria-label="t('scenarioPresets.settings.title')">
        <article
          v-for="preset in SCENARIO_PRESETS"
          :key="preset.id"
          class="scenario-preset-card"
          :class="{
            'is-selected': selectedIds.includes(preset.id),
            'is-satisfied': satisfiedMap[preset.id],
          }"
          :data-scenario-id="preset.id"
          :data-satisfied="satisfiedMap[preset.id] ? 'true' : 'false'"
        >
          <div class="scenario-preset-card-head">
            <span class="scenario-preset-title-wrap">
              <span class="scenario-preset-icon" aria-hidden="true">
                <UiIcon :name="preset.icon" :size="16" />
              </span>
              <strong>{{ t(preset.titleKey) }}</strong>
            </span>
            <span
              v-if="satisfiedMap[preset.id]"
              class="scenario-preset-active-badge"
              data-testid="scenario-preset-active-badge"
            >
              <UiIcon name="check" :size="12" />
              <span>{{ t('scenarioPresets.settings.activeBadge') }}</span>
            </span>
          </div>

          <p class="scenario-preset-card-desc">{{ t(preset.descriptionKey) }}</p>

          <div class="scenario-preset-chips">
            <span
              v-for="chipKey in preset.chipKeys"
              :key="chipKey"
              class="scenario-preset-chip"
            >
              {{ t(chipKey) }}
            </span>
          </div>

          <div class="scenario-preset-card-footer">
            <button
              type="button"
              class="scenario-preset-quick-btn"
              :class="{ 'is-satisfied': satisfiedMap[preset.id] }"
              :data-scenario-apply="preset.id"
              :disabled="applying"
              @click="applySinglePreset(preset.id)"
            >
              <UiIcon v-if="satisfiedMap[preset.id]" name="check" :size="13" aria-hidden="true" />
              <span>{{ satisfiedMap[preset.id] ? t('scenarioPresets.settings.activeBadge') : t('scenarioPresets.settings.applyNow') }}</span>
            </button>
            <button
              type="button"
              class="scenario-preset-select-btn"
              :class="{ 'is-selected': selectedIds.includes(preset.id) }"
              :aria-pressed="selectedIds.includes(preset.id)"
              :data-scenario-select="preset.id"
              :disabled="applying"
              @click="toggleScenario(preset.id)"
            >
              <span class="scenario-preset-check" aria-hidden="true">✓</span>
              <span>{{ t('scenarioPresets.settings.selectToggle') }}</span>
            </button>
          </div>
        </article>
      </div>

      <div v-if="undoPatch" class="scenario-presets-undo" role="status" data-testid="scenario-presets-undo">
        <span>{{ t('scenarioPresets.settings.appliedUndoHint') }}</span>
        <div class="scenario-presets-undo-actions">
          <button
            type="button"
            class="scenario-preset-undo-btn"
            data-testid="scenario-presets-undo-btn"
            :disabled="applying"
            @click="undoLastApply"
          >
            {{ t('scenarioPresets.settings.undoButton') }}
          </button>
          <button
            type="button"
            class="scenario-preset-dismiss-btn"
            data-testid="scenario-presets-undo-dismiss"
            :disabled="applying"
            :aria-label="t('scenarioPresets.settings.dismissUndo')"
            @click="undoPatch = null"
          >
            ×
          </button>
        </div>
      </div>

      <div v-if="preview.scenarioIds.length > 0" class="scenario-presets-preview" data-testid="scenario-presets-preview">
        <div class="scenario-presets-preview-title">{{ t('scenarioPresets.preview.title') }}</div>
        <ul class="scenario-presets-preview-list">
          <li v-for="featureKey in preview.featureSummaryKeys" :key="featureKey">{{ t(featureKey) }}</li>
        </ul>
        <p class="scenario-presets-safety">{{ t('scenarioPresets.preview.safeNote') }}</p>
        <div class="scenario-presets-actions">
          <el-button
            type="primary"
            size="small"
            data-testid="scenario-presets-apply"
            :disabled="preview.scenarioIds.length === 0 || applying"
            @click="applySelectedPresets"
          >
            {{ t('scenarioPresets.settings.applyButton') }}
          </el-button>
          <el-button
            size="small"
            text
            data-testid="scenario-presets-clear"
            :disabled="applying"
            @click="selectedIds = []"
          >
            {{ t('scenarioPresets.settings.clearSelection') }}
          </el-button>
        </div>
      </div>
    </div>
  </SettingsGroup>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {ElMessage} from 'element-plus';
import type {Config} from '@/src/core/config/model';
import {
    buildScenarioPresetPatch,
    isScenarioPresetSatisfied,
    SCENARIO_PRESETS,
    type ScenarioPresetId,
} from '@/src/core/config/scenarioPresets';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useSettingsActionContext} from '../model/useSettingsActionContext';
import SettingsGroup from './components/SettingsGroup.vue';

const props = withDefaults(defineProps<{
    config: Config;
    active?: boolean;
    applyPatch?: (patch: Partial<Config>) => Promise<void> | void;
}>(), {active: true});

const {t} = useUiI18n();
const context = useSettingsActionContext(() => props.active, () => [props.config]);
const selectedIds = ref<ScenarioPresetId[]>([]);
const applying = ref(false);
const undoPatch = ref<Partial<Config> | null>(null);

watch(() => props.config, () => {
    undoPatch.value = null;
});

const preview = computed(() => buildScenarioPresetPatch(selectedIds.value, props.config));

const satisfiedMap = computed<Record<ScenarioPresetId, boolean>>(() => ({
    academic: isScenarioPresetSatisfied('academic', props.config),
    developer: isScenarioPresetSatisfied('developer', props.config),
    'social-feed': isScenarioPresetSatisfied('social-feed', props.config),
    manga: isScenarioPresetSatisfied('manga', props.config),
    'video-learning': isScenarioPresetSatisfied('video-learning', props.config),
}));

function cloneConfigValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(cloneConfigValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cloneConfigValue(v)]),
        );
    }
    return value;
}

function captureRollbackPatch(changedKeys: readonly string[]): Partial<Config> {
    const rollback: Record<string, unknown> = {};
    const record = props.config as unknown as Record<string, unknown>;
    for (const key of changedKeys) {
        if (record[key] !== undefined) {
            rollback[key] = cloneConfigValue(record[key]);
        }
    }
    return rollback as Partial<Config>;
}

function toggleScenario(id: ScenarioPresetId): void {
    if (applying.value) return;
    if (selectedIds.value.includes(id)) {
        selectedIds.value = selectedIds.value.filter((item) => item !== id);
    } else {
        selectedIds.value = [...selectedIds.value, id];
    }
}

async function applyPresets(ids: readonly ScenarioPresetId[], clearSelection = false): Promise<void> {
    if (!context.active.value || applying.value || ids.length === 0) return;
    const current = context.capture();
    const result = buildScenarioPresetPatch(ids, props.config);
    if (result.alreadySatisfied) {
        ElMessage.info(t('scenarioPresets.settings.alreadySatisfied'));
        return;
    }
    const previousValues = captureRollbackPatch(result.changedKeys);
    applying.value = true;
    try {
        if (props.applyPatch) {
            await props.applyPatch(result.patch);
        } else {
            Object.assign(props.config, result.patch);
        }
        if (!current()) return;
        undoPatch.value = previousValues;
        if (clearSelection) selectedIds.value = [];
        ElMessage.success(t('scenarioPresets.settings.applied'));
    } catch {
        if (current()) ElMessage.error(t('scenarioPresets.settings.saveFailed'));
    } finally {
        applying.value = false;
    }
}

async function undoLastApply(): Promise<void> {
    if (!context.active.value || applying.value || !undoPatch.value) return;
    const current = context.capture();
    const patch = undoPatch.value;
    applying.value = true;
    try {
        if (props.applyPatch) {
            await props.applyPatch(patch);
        } else {
            Object.assign(props.config, patch);
        }
        if (!current()) return;
        undoPatch.value = null;
        ElMessage.info(t('scenarioPresets.settings.undone'));
    } catch {
        if (current()) ElMessage.error(t('scenarioPresets.settings.saveFailed'));
    } finally {
        applying.value = false;
    }
}

async function applySinglePreset(id: ScenarioPresetId): Promise<void> {
    await applyPresets([id]);
}

async function applySelectedPresets(): Promise<void> {
    await applyPresets(selectedIds.value, true);
}
</script>

<style scoped>
.scenario-presets-panel {
  --scenario-on-brand: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px var(--fr-card-padding-inline, 20px) 18px;
}

.scenario-presets-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(248px, 100%), 1fr));
  gap: 12px;
}

.scenario-preset-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    box-shadow var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.scenario-preset-card.is-satisfied {
  border-color: color-mix(in srgb, var(--fr-success) 35%, var(--fr-color-line, var(--line)));
}

.scenario-preset-card.is-selected {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fr-color-brand, var(--brand)) 20%, transparent);
}

.scenario-preset-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.scenario-preset-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: var(--fr-text-base, 13px);
  line-height: 1.4;
}

.scenario-preset-title-wrap strong {
  min-width: 0;
  color: var(--fr-color-ink, var(--ink));
  font-weight: 600;
  overflow-wrap: anywhere;
}

.scenario-preset-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand, var(--brand));
}

.scenario-preset-card.is-selected .scenario-preset-icon {
  background: var(--fr-color-surface, var(--surface));
}

.scenario-preset-active-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-success-soft);
  color: var(--fr-success);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.4;
}

.scenario-preset-card-desc {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--fr-color-muted, var(--muted));
  overflow-wrap: anywhere;
}

.scenario-preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.scenario-preset-chip {
  padding: 2px 8px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
}

.scenario-preset-card-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  padding-top: 6px;
}

.scenario-preset-quick-btn,
.scenario-preset-select-btn,
.scenario-preset-undo-btn,
.scenario-preset-dismiss-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.scenario-preset-quick-btn {
  flex: 1 1 auto;
  border: 1px solid var(--fr-color-brand-action, var(--brand));
  background: var(--fr-color-brand-action, var(--brand));
  color: var(--scenario-on-brand);
}

.scenario-preset-quick-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand-action-hover, var(--brand-strong));
  background: var(--fr-color-brand-action-hover, var(--brand-strong));
}

.scenario-preset-card.is-satisfied .scenario-preset-quick-btn {
  border-color: color-mix(in srgb, var(--fr-success) 35%, var(--fr-color-line, var(--line)));
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.scenario-preset-card.is-satisfied .scenario-preset-quick-btn:hover:not(:disabled) {
  border-color: var(--fr-success);
  color: var(--fr-success);
}

.scenario-preset-select-btn {
  flex: none;
  border: 1px solid var(--fr-color-line, var(--line));
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-muted, var(--muted));
}

.scenario-preset-select-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--fr-color-ink, var(--ink));
}

.scenario-preset-select-btn.is-selected {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand-strong, var(--brand-strong));
}

.scenario-preset-quick-btn:active:not(:disabled),
.scenario-preset-select-btn:active:not(:disabled),
.scenario-preset-undo-btn:active:not(:disabled),
.scenario-preset-dismiss-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.scenario-preset-quick-btn:focus-visible,
.scenario-preset-select-btn:focus-visible,
.scenario-preset-undo-btn:focus-visible,
.scenario-preset-dismiss-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.scenario-preset-quick-btn:disabled,
.scenario-preset-select-btn:disabled,
.scenario-preset-undo-btn:disabled,
.scenario-preset-dismiss-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.scenario-preset-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: 1.5px solid var(--fr-color-line-strong, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  color: transparent;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.scenario-preset-select-btn.is-selected .scenario-preset-check {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand, var(--brand));
  color: var(--scenario-on-brand);
}

.scenario-presets-undo {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  border: 1px solid color-mix(in srgb, var(--fr-success) 35%, var(--fr-color-line, var(--line)));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-success-soft);
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-sm, 12px);
}

.scenario-presets-undo-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.scenario-preset-undo-btn {
  min-height: 26px;
  padding: 2px 10px;
  border: 1px solid var(--fr-success);
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-success);
}

.scenario-preset-dismiss-btn {
  min-height: 26px;
  min-width: 26px;
  padding: 2px 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fr-color-muted, var(--muted));
}

.scenario-preset-dismiss-btn:hover:not(:disabled) {
  color: var(--fr-color-ink, var(--ink));
}

.scenario-presets-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
}

.scenario-presets-preview-title {
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  line-height: 1.4;
}

.scenario-presets-preview-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 6px 20px;
  margin: 0;
  padding-left: 18px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--fr-color-ink, var(--ink));
}

.scenario-presets-preview-list li {
  overflow-wrap: anywhere;
}

.scenario-presets-preview-list li::marker {
  color: var(--fr-color-brand, var(--brand));
}

.scenario-presets-safety {
  margin: 0;
  padding-top: 10px;
  border-top: 1px solid var(--fr-color-line, var(--line));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--fr-color-muted, var(--muted));
}

.scenario-presets-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-action-gap, 8px);
  padding-top: 2px;
}

.scenario-presets-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

@media (prefers-reduced-motion: reduce) {
  .scenario-preset-card,
  .scenario-preset-quick-btn,
  .scenario-preset-select-btn,
  .scenario-preset-undo-btn,
  .scenario-preset-dismiss-btn {
    transition: none;
  }
  .scenario-preset-quick-btn:active:not(:disabled),
  .scenario-preset-select-btn:active:not(:disabled),
  .scenario-preset-undo-btn:active:not(:disabled),
  .scenario-preset-dismiss-btn:active:not(:disabled) {
    transform: none;
  }
}
</style>
