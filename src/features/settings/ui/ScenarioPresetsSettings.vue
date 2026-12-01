<!--
 * @file src/features/settings/ui/ScenarioPresetsSettings.vue
 * 文件职责：在通用设置中直接呈现五大核心阅读场景预设卡片，支持单卡片一键应用与多选组合合并，并实时标识当前配置已满足的场景。
 * 主要内容：复用 core/config/scenarioPresets 的五类场景定义、满足态判定与非破坏性补丁计算，为每张卡片渲染统一线条图标、能力标签与已满足徽章；支持单点一键应用及多选组合预览，按活跃上下文与配置归属提交最小配置补丁并反馈成功、已满足或失败提示。
 * 模块边界：只负责场景预设的交互展示、预览与回调触发，不直接读写浏览器存储；实际配置提交通过父组件传入的 applyPatch 或回退更新绑定 config 完成。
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
              :data-scenario-apply="preset.id"
              :disabled="applying"
              @click="applySinglePreset(preset.id)"
            >
              {{ satisfiedMap[preset.id] ? t('scenarioPresets.settings.activeBadge') : t('scenarioPresets.settings.applyNow') }}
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
import {computed, ref} from 'vue';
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

const preview = computed(() => buildScenarioPresetPatch(selectedIds.value, props.config));

const satisfiedMap = computed<Record<ScenarioPresetId, boolean>>(() => ({
    academic: isScenarioPresetSatisfied('academic', props.config),
    developer: isScenarioPresetSatisfied('developer', props.config),
    'social-feed': isScenarioPresetSatisfied('social-feed', props.config),
    manga: isScenarioPresetSatisfied('manga', props.config),
    'video-learning': isScenarioPresetSatisfied('video-learning', props.config),
}));

function toggleScenario(id: ScenarioPresetId): void {
    if (applying.value) return;
    if (selectedIds.value.includes(id)) {
        selectedIds.value = selectedIds.value.filter((item) => item !== id);
    } else {
        selectedIds.value = [...selectedIds.value, id];
    }
}

async function applyPresets(ids: readonly ScenarioPresetId[]): Promise<void> {
    if (!context.active.value || applying.value || ids.length === 0) return;
    const current = context.capture();
    const result = buildScenarioPresetPatch(ids, props.config);
    if (result.alreadySatisfied) {
        ElMessage.info(t('scenarioPresets.settings.alreadySatisfied'));
        return;
    }
    applying.value = true;
    try {
        if (props.applyPatch) {
            await props.applyPatch(result.patch);
        } else {
            Object.assign(props.config, result.patch);
        }
        if (!current()) return;
        ElMessage.success(t('scenarioPresets.settings.applied'));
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
    await applyPresets(selectedIds.value);
}
</script>

<style scoped>
.scenario-presets-panel {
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
  background: var(--fr-color-surface-soft, var(--surface-soft, #f7f8fb));
  color: var(--fr-color-ink, var(--ink, #172033));
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    box-shadow var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.scenario-preset-card.is-satisfied {
  border-color: color-mix(in srgb, var(--fr-success, #147e5c) 35%, var(--fr-color-line, var(--line)));
}

.scenario-preset-card.is-selected {
  border-color: var(--fr-color-brand, var(--brand, #ef4776));
  background: var(--fr-color-brand-soft, var(--brand-soft, #fff0f5));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fr-color-brand, #ef4776) 20%, transparent);
}

.scenario-preset-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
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
  color: var(--fr-color-ink, var(--ink, #172033));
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
  background: var(--fr-color-brand-soft, var(--brand-soft, #fff0f5));
  color: var(--fr-color-brand, var(--brand, #ef4776));
}

.scenario-preset-card.is-selected .scenario-preset-icon {
  background: var(--fr-color-surface, var(--surface, #ffffff));
}

.scenario-preset-active-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-success-soft, #eaf7f3);
  color: var(--fr-success, #147e5c);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.4;
}

.scenario-preset-card-desc {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--fr-color-muted, var(--muted, #5d6678));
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
  background: var(--fr-color-surface, var(--surface, #ffffff));
  color: var(--fr-color-muted, var(--muted, #5d6678));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
}

.scenario-preset-card-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: auto;
  padding-top: 6px;
}

.scenario-preset-quick-btn,
.scenario-preset-select-btn {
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
  border: 1px solid var(--fr-color-brand-action, #eb3a70);
  background: var(--fr-color-brand-action, #eb3a70);
  color: #ffffff;
}

.scenario-preset-quick-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand-action-hover, #dc2d63);
  background: var(--fr-color-brand-action-hover, #dc2d63);
}

.scenario-preset-card.is-satisfied .scenario-preset-quick-btn {
  border-color: var(--fr-color-line, var(--line));
  background: var(--fr-color-surface, var(--surface, #ffffff));
  color: var(--fr-color-muted, var(--muted, #5d6678));
}

.scenario-preset-card.is-satisfied .scenario-preset-quick-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--fr-color-ink, var(--ink, #172033));
}

.scenario-preset-select-btn {
  flex: none;
  border: 1px solid var(--fr-color-line, var(--line));
  background: var(--fr-color-surface, var(--surface, #ffffff));
  color: var(--fr-color-muted, var(--muted, #5d6678));
}

.scenario-preset-select-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--fr-color-ink, var(--ink, #172033));
}

.scenario-preset-select-btn.is-selected {
  border-color: var(--fr-color-brand, var(--brand, #ef4776));
  background: var(--fr-color-brand-soft, var(--brand-soft, #fff0f5));
  color: var(--fr-color-brand-strong, var(--brand-strong, #d4235a));
}

.scenario-preset-quick-btn:active:not(:disabled),
.scenario-preset-select-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.scenario-preset-quick-btn:focus-visible,
.scenario-preset-select-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.scenario-preset-quick-btn:disabled,
.scenario-preset-select-btn:disabled {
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
  border-color: var(--fr-color-brand, var(--brand, #ef4776));
  background: var(--fr-color-brand, var(--brand, #ef4776));
  color: #ffffff;
}

.scenario-presets-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-color-surface-soft, var(--surface-soft, #f7f8fb));
}

.scenario-presets-preview-title {
  color: var(--fr-color-ink, var(--ink, #172033));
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
  color: var(--fr-color-ink, var(--ink, #172033));
}

.scenario-presets-preview-list li {
  overflow-wrap: anywhere;
}

.scenario-presets-preview-list li::marker {
  color: var(--fr-color-brand, var(--brand, #ef4776));
}

.scenario-presets-safety {
  margin: 0;
  padding-top: 10px;
  border-top: 1px solid var(--fr-color-line, var(--line));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--fr-color-muted, var(--muted, #5d6678));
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
  .scenario-preset-select-btn {
    transition: none;
  }
  .scenario-preset-quick-btn:active:not(:disabled),
  .scenario-preset-select-btn:active:not(:disabled) {
    transform: none;
  }
}
</style>
