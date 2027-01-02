<!--
 * @file src/features/settings/ui/ScenarioPresetsSettings.vue
 * 文件职责：在通用设置底部以默认折叠的轻量清单提供五大阅读场景预设，支持单点非破坏性补齐与一键撤销。
 * 主要内容：复用 core/config/scenarioPresets 的五类场景定义、满足态判定与非破坏性补丁计算；默认折叠在 SettingsDisclosure 中并于摘要展示已启用计数，展开后以单列细线分隔清单呈现每项场景的图标、名称、说明及单一状态/应用操作（已启用提供撤销或关闭独有功能的操作，未启用提供克制描边按钮），应用后在清单顶部展示可一键撤销或关闭的轻量状态条。
 * 模块边界：只负责场景预设的折叠清单展示、撤销快照与回调触发，不直接读写浏览器存储；实际配置提交通过父组件传入的 applyPatch 或回退更新绑定 config 完成。
-->
<template>
  <SettingsDisclosure
    id="scenario-presets-settings"
    data-testid="scenario-presets-settings"
    class="scenario-presets-disclosure"
    :title="t('scenarioPresets.settings.title')"
    :description="t('scenarioPresets.settings.description')"
    :status="summaryStatus"
  >
    <SettingsGroup>
      <div v-if="showUndo" class="scenario-presets-undo" role="status" data-testid="scenario-presets-undo">
        <span>{{ t('scenarioPresets.settings.appliedUndoHint') }}</span>
        <div class="scenario-presets-undo-actions">
          <button
            type="button"
            class="scenario-preset-undo-btn"
            data-testid="scenario-presets-undo-btn"
            :disabled="applying"
            @click="undoLastApply()"
          >
            {{ t('scenarioPresets.settings.undoButton') }}
          </button>
          <button
            type="button"
            class="scenario-preset-dismiss-btn"
            data-testid="scenario-presets-undo-dismiss"
            :disabled="applying"
            :aria-label="t('scenarioPresets.settings.dismissUndo')"
            @click="showUndo = false"
          >
            ×
          </button>
        </div>
      </div>

      <ul class="scenario-presets-list" data-testid="scenario-presets-panel" :aria-label="t('scenarioPresets.settings.title')">
        <li
          v-for="preset in SCENARIO_PRESETS"
          :key="preset.id"
          class="scenario-preset-row"
          :class="{ 'is-satisfied': satisfiedMap[preset.id] }"
          :data-scenario-id="preset.id"
          :data-satisfied="satisfiedMap[preset.id] ? 'true' : 'false'"
        >
          <span class="scenario-preset-icon" aria-hidden="true">
            <UiIcon :name="preset.icon" :size="16" />
          </span>

          <div class="scenario-preset-copy">
            <strong>{{ t(preset.titleKey) }}</strong>
            <p>{{ t(preset.descriptionKey) }}</p>
          </div>

          <div class="scenario-preset-action">
            <span
              v-if="satisfiedMap[preset.id]"
              class="scenario-preset-status"
              data-testid="scenario-preset-active-badge"
            >
              <UiIcon name="check" :size="13" aria-hidden="true" />
              <span>{{ t('scenarioPresets.settings.activeBadge') }}</span>
            </span>
            <button
              v-if="satisfiedMap[preset.id]"
              type="button"
              class="scenario-preset-undo-btn"
              :data-scenario-undo="preset.id"
              :disabled="applying"
              :aria-label="t(preset.titleKey) + ' · ' + undoLabel(preset.id)"
              @click="undoLastApply(preset.id)"
            >
              {{ undoLabel(preset.id) }}
            </button>
            <button
              v-else
              type="button"
              class="scenario-preset-apply-btn"
              :data-scenario-apply="preset.id"
              :disabled="applying"
              @click="applySinglePreset(preset.id)"
            >
              {{ t('scenarioPresets.settings.applyNow') }}
            </button>
          </div>
        </li>
      </ul>
    </SettingsGroup>
  </SettingsDisclosure>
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
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SettingsGroup from './components/SettingsGroup.vue';

const props = withDefaults(defineProps<{
  config: Config;
  active?: boolean;
  applyPatch?: (patch: Partial<Config>) => Promise<void> | void;
}>(), {active: true});

const {t} = useUiI18n();
const context = useSettingsActionContext(() => props.active, () => [props.config]);
const applying = ref(false);
const showUndo = ref(false);
const undoPatch = ref<{id: ScenarioPresetId; patch: Partial<Config>} | null>(null);

// 已有配置可能来自首次引导或手动设置。没有快照时仅关闭该场景独有的功能。
const disablePatch: Record<ScenarioPresetId, Partial<Config>> = {
  academic: {bilingualSentenceHighlightEnabled: false},
  developer: {sectionTranslationHotkeyEnabled: false},
  'social-feed': {inputBoxTranslationTrigger: 'disabled'},
  manga: {imageTranslationMangaEnabled: false},
  'video-learning': {videoTranslationEnabled: false},
};

function undoLabel(id: ScenarioPresetId) {
  return undoPatch.value?.id === id
    ? t('scenarioPresets.settings.undoButton')
    : t(`scenarioPresets.${id}.disable`);
}

watch(() => props.config, () => {
  undoPatch.value = null;
  showUndo.value = false;
});

const satisfiedMap = computed<Record<ScenarioPresetId, boolean>>(() => ({
  academic: isScenarioPresetSatisfied('academic', props.config),
  developer: isScenarioPresetSatisfied('developer', props.config),
  'social-feed': isScenarioPresetSatisfied('social-feed', props.config),
  manga: isScenarioPresetSatisfied('manga', props.config),
  'video-learning': isScenarioPresetSatisfied('video-learning', props.config),
}));

const satisfiedCount = computed(() =>
  SCENARIO_PRESETS.reduce((count, preset) => count + (satisfiedMap.value[preset.id] ? 1 : 0), 0),
);

const summaryStatus = computed(() =>
  t('scenarioPresets.settings.summaryStatus', {
    count: satisfiedCount.value,
    total: SCENARIO_PRESETS.length,
  }),
);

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

async function applySinglePreset(id: ScenarioPresetId): Promise<void> {
  if (!context.active.value || applying.value) return;
  const current = context.capture();
  const result = buildScenarioPresetPatch([id], props.config);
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
    undoPatch.value = {id, patch: previousValues};
    showUndo.value = true;
    ElMessage.success(t('scenarioPresets.settings.applied'));
  } catch {
    if (current()) ElMessage.error(t('scenarioPresets.settings.saveFailed'));
  } finally {
    applying.value = false;
  }
}

async function undoLastApply(id = undoPatch.value?.id): Promise<void> {
  if (!context.active.value || applying.value || !id) return;
  const current = context.capture();
  const restore = undoPatch.value?.id === id ? undoPatch.value.patch : null;
  const patch = restore ?? disablePatch[id];
  applying.value = true;
  try {
    if (props.applyPatch) {
      await props.applyPatch(patch);
    } else {
      Object.assign(props.config, patch);
    }
    if (!current()) return;
    if (!restore) return;
    undoPatch.value = null;
    showUndo.value = false;
    ElMessage.info(t('scenarioPresets.settings.undone'));
  } catch {
    if (current()) ElMessage.error(t('scenarioPresets.settings.saveFailed'));
  } finally {
    applying.value = false;
  }
}
</script>

<style scoped>
.scenario-presets-undo {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2) var(--fr-space-3);
  padding: var(--fr-space-3) var(--fr-card-padding-inline, 20px);
  border-bottom: 1px solid var(--fr-card-border, var(--line));
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-sm, 12px);
}

.scenario-presets-undo-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-1);
}

.scenario-preset-undo-btn,
.scenario-preset-dismiss-btn,
.scenario-preset-apply-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border-radius: var(--fr-radius-sm, 8px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1.25;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease),
    transform var(--fr-duration-fast, 120ms) var(--fr-ease-out, ease);
}

.scenario-preset-undo-btn {
  min-height: 28px;
  padding: 0 var(--fr-space-3, 12px);
  border: 1px solid var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-ink, var(--ink));
}

.scenario-preset-undo-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand, var(--brand));
  color: var(--fr-color-brand-strong, var(--brand-strong));
}

.scenario-preset-dismiss-btn {
  min-height: 28px;
  min-width: 28px;
  padding: 0 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fr-color-muted, var(--muted));
}

.scenario-preset-dismiss-btn:hover:not(:disabled) {
  color: var(--fr-color-ink, var(--ink));
}

.scenario-presets-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.scenario-preset-row {
  display: flex;
  align-items: center;
  gap: var(--fr-space-3, 12px);
  padding: 14px var(--fr-card-padding-inline, 20px);
}

.scenario-preset-row + .scenario-preset-row {
  border-top: 1px solid var(--fr-card-border, var(--line));
}

.scenario-preset-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
}

.scenario-preset-copy {
  display: grid;
  flex: 1;
  gap: 2px;
  min-width: 0;
}

.scenario-preset-copy strong {
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.4;
}

.scenario-preset-copy p {
  margin: 0;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.scenario-preset-action {
  gap: var(--fr-space-2, 8px);
  flex-wrap: wrap;
  max-width: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  flex: none;
}

.scenario-preset-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 2px;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  white-space: nowrap;
}

.scenario-preset-apply-btn {
  min-height: 30px;
  padding: 0 12px;
  border: 1px solid var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-ink, var(--ink));
  white-space: nowrap;
}

.scenario-preset-apply-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand-strong, var(--brand-strong));
}

.scenario-preset-apply-btn:active:not(:disabled),
.scenario-preset-undo-btn:active:not(:disabled),
.scenario-preset-dismiss-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.scenario-preset-apply-btn:focus-visible,
.scenario-preset-undo-btn:focus-visible,
.scenario-preset-dismiss-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.scenario-preset-apply-btn:disabled,
.scenario-preset-undo-btn:disabled,
.scenario-preset-dismiss-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

@media (max-width: 600px) {
  .scenario-preset-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }

  .scenario-preset-action {
    max-width: 100%;
    width: 100%;
    padding-inline-start: 42px;
    justify-content: flex-start;
  }
}

@media (prefers-reduced-motion: reduce) {
  .scenario-preset-apply-btn,
  .scenario-preset-undo-btn,
  .scenario-preset-dismiss-btn {
    transition: none;
  }

  .scenario-preset-apply-btn:active:not(:disabled),
  .scenario-preset-undo-btn:active:not(:disabled),
  .scenario-preset-dismiss-btn:active:not(:disabled) {
    transform: none;
  }
}
@media (any-pointer: coarse) {
  .scenario-preset-action button {
    min-height: 44px;
  }
}

@media (forced-colors: active) {
  .scenario-preset-action button {
    border-color: ButtonText;
  }
}
</style>
