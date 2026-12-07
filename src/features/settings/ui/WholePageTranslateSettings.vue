<!--
 * @file src/features/settings/ui/WholePageTranslateSettings.vue
 * 文件职责：在网页全文翻译设置面板中提供「极简整页翻译（Google Translate 风格）」的开关、独立快捷键选择与自定义录制、翻译引擎与按需展示的不可用回退策略、顶部轻量翻译条显示时机配置，以及收进引擎行提示图标的浏览器原生能力边界说明。
 * 主要内容：绑定 wholePageTranslateEnabled、wholePageTranslateHotkey、customWholePageTranslateHotkey、wholePageTranslateEngine、wholePageTranslateFallback 与 wholePageTranslateBarVisibility；复用 useHotkeyDraft、CustomHotkeyInput、FieldHelp 与 SegmentedControl 精简设置项版面，在切换为默认服务时隐藏不可用回退行，并借助 core/config/hotkeyConflicts 统一校验跨功能按键冲突。
 * 模块边界：本组件仅修改传入的 config 对象并发出冲突提示，不持久化存储、不注册内容脚本事件，也不直接启动网页翻译；纯配置规则归 core/config/wholePageTranslate，顶部条与热键执行归 full-page-translation feature。
 -->
<template>
  <SettingsGroup
    :title="t('wholePageTranslate.title')"
    :description="t('wholePageTranslate.description')"
    data-testid="whole-page-translate-settings"
  >
    <template #heading-extra>
      <el-switch
        :model-value="props.config.wholePageTranslateEnabled"
        class="settings-toggle"
        data-testid="whole-page-translate-enabled"
        :aria-label="t('wholePageTranslate.settings.enabled')"
        @change="handleEnabledChange"
      />
    </template>

    <SettingsItem
      :label="t('wholePageTranslate.settings.hotkey')"
      :disabled="!props.config.wholePageTranslateEnabled"
    >
      <div class="hotkey-config">
        <el-select
          :model-value="props.config.wholePageTranslateHotkey"
          data-testid="whole-page-translate-hotkey"
          :aria-label="t('wholePageTranslate.settings.hotkey')"
          :disabled="!props.config.wholePageTranslateEnabled"
          @change="handleHotkeyChange"
        >
          <el-option
            v-for="item in WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS"
            :key="item.value"
            :value="item.value"
            :label="item.label"
            data-i18n-ignore
          />
          <el-option value="custom" :label="t('wholePageTranslate.settings.hotkeyCustom')" />
        </el-select>
        <div v-if="props.config.wholePageTranslateHotkey === 'custom'" class="whole-page-hotkey-custom">
          <span v-if="props.config.customWholePageTranslateHotkey" class="whole-page-hotkey-text" data-i18n-ignore>{{ hotkeyDisplayName }}</span>
          <span v-else class="whole-page-hotkey-text whole-page-hotkey-placeholder">{{ t('wholePageTranslate.settings.hotkeyCustomEmpty') }}</span>
          <el-button
            size="small"
            text
            :disabled="!props.config.wholePageTranslateEnabled"
            :aria-label="t('wholePageTranslate.settings.hotkeyEdit')"
            :title="t('wholePageTranslate.settings.hotkeyEdit')"
            @click="openCustomHotkeyDialog"
          >
            <el-icon><Edit /></el-icon>
          </el-button>
        </div>
      </div>
    </SettingsItem>

    <SettingsItem :label="t('wholePageTranslate.settings.engine')">
      <template #copy>
        <strong class="settings-item-label">
          <span>{{ t('wholePageTranslate.settings.engine') }}</span>
          <span
            class="whole-page-native-hint"
            data-testid="whole-page-native-hint"
            :data-hint="t('wholePageTranslate.settings.browserNativeHint')"
          >
            <FieldHelp
              :content="t('wholePageTranslate.settings.browserNativeHint')"
              :label="t('wholePageTranslate.settings.browserNativeHint')"
              placement="top"
            />
          </span>
        </strong>
      </template>
      <SegmentedControl
        v-model="props.config.wholePageTranslateEngine"
        :options="engineOptions"
        :label="t('wholePageTranslate.settings.engine')"
        data-testid="whole-page-engine"
      />
    </SettingsItem>

    <SettingsItem
      v-if="props.config.wholePageTranslateEngine === 'browser-builtin'"
      :label="t('wholePageTranslate.settings.fallback')"
    >
      <SegmentedControl
        v-model="props.config.wholePageTranslateFallback"
        :options="fallbackOptions"
        :label="t('wholePageTranslate.settings.fallback')"
        data-testid="whole-page-fallback"
      />
    </SettingsItem>

    <SettingsItem :label="t('wholePageTranslate.settings.barVisibility')">
      <SegmentedControl
        v-model="props.config.wholePageTranslateBarVisibility"
        :options="barVisibilityOptions"
        :label="t('wholePageTranslate.settings.barVisibility')"
        data-testid="whole-page-bar-visibility"
      />
    </SettingsItem>
  </SettingsGroup>

  <CustomHotkeyInput
    v-if="showCustomHotkeyDialog"
    v-model="showCustomHotkeyDialog"
    :current-value="props.config.customWholePageTranslateHotkey"
    :validate="validateHotkeyConflict"
    @confirm="handleCustomHotkeyConfirm"
    @cancel="handleCustomHotkeyCancel"
  />
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent} from 'vue';
import {Edit} from '@element-plus/icons-vue';
import {ElMessage} from 'element-plus';
import type {Config} from '@/src/core/config/model';
import {findHotkeyConflict} from '@/src/core/config/hotkeyConflicts';
import {
    DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY,
    WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS,
    resolveWholePageTranslateHotkey,
    wholePageTranslateHotkeyDisplayName,
    type WholePageTranslateBarVisibility,
    type WholePageTranslateEngine,
    type WholePageTranslateFallback,
} from '@/src/core/config/wholePageTranslate';
import {canonicalizeHotkey} from '@/src/core/hotkey';
import {useUiI18n} from '@/src/ui/i18n';
import {useHotkeyDraft} from './useHotkeyDraft';
import SettingsGroup from './components/SettingsGroup.vue';
import SettingsItem from './components/SettingsItem.vue';
import SegmentedControl from './components/SegmentedControl.vue';
import FieldHelp from './components/FieldHelp.vue';

const CustomHotkeyInput = defineAsyncComponent(() => import('@/src/ui/components/CustomHotkeyInput.vue'));

const props = withDefaults(defineProps<{config: Config; active?: boolean}>(), {active: true});
const {t} = useUiI18n();

const {
    active: hotkeyEditorActive,
    showCustomHotkeyDialog,
    openCustomHotkeyDialog,
    closeCustomHotkeyDialog,
    commitHotkeyDraft,
} = useHotkeyDraft(
    () => props.config,
    {mode: 'wholePageTranslateHotkey', custom: 'customWholePageTranslateHotkey'},
    () => props.active && props.config.wholePageTranslateEnabled,
);

const hotkeyDisplayName = computed(() => wholePageTranslateHotkeyDisplayName(
    props.config.wholePageTranslateHotkey,
    props.config.customWholePageTranslateHotkey,
));

const engineOptions = computed<{value: WholePageTranslateEngine; label: string}[]>(() => [
    {value: 'browser-builtin', label: t('wholePageTranslate.settings.engineBrowserBuiltin')},
    {value: 'default-service', label: t('wholePageTranslate.settings.engineDefaultService')},
]);

const fallbackOptions = computed<{value: WholePageTranslateFallback; label: string}[]>(() => [
    {value: 'prompt-only', label: t('wholePageTranslate.settings.fallbackPromptOnly')},
    {value: 'default-service', label: t('wholePageTranslate.settings.fallbackDefaultService')},
]);

const barVisibilityOptions = computed<{value: WholePageTranslateBarVisibility; label: string}[]>(() => [
    {value: 'mode-only', label: t('wholePageTranslate.settings.barVisibilityModeOnly')},
    {value: 'always', label: t('wholePageTranslate.settings.barVisibilityAlways')},
    {value: 'off', label: t('wholePageTranslate.settings.barVisibilityOff')},
]);

function validateHotkeyConflict(hotkey: string): string {
    const resolved = canonicalizeHotkey(hotkey) || DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
    const conflict = findHotkeyConflict(props.config, resolved, 'wholePageTranslate');
    if (!conflict) return '';
    const feature = conflict.profileActionKey
        ? t(`quickTranslation.heading.${conflict.profileActionKey}`)
        : t(conflict.labelKey);
    return t('wholePageTranslate.settings.hotkeyConflict', {feature});
}

function handleEnabledChange(value: string | number | boolean): void {
    const enabled = value === true;
    if (enabled) {
        const conflict = validateHotkeyConflict(resolveWholePageTranslateHotkey(
            props.config.wholePageTranslateHotkey,
            props.config.customWholePageTranslateHotkey,
        ));
        if (conflict) {
            props.config.wholePageTranslateEnabled = false;
            ElMessage.warning(conflict);
            return;
        }
    }
    props.config.wholePageTranslateEnabled = enabled;
}

function handleHotkeyChange(value: string): void {
    if (!hotkeyEditorActive.value) return;
    if (value === 'custom' && !props.config.customWholePageTranslateHotkey) {
        openCustomHotkeyDialog();
        return;
    }
    const candidate = value === 'custom' ? props.config.customWholePageTranslateHotkey : value;
    const conflict = validateHotkeyConflict(candidate);
    if (conflict) {
        ElMessage.warning(conflict);
        return;
    }
    closeCustomHotkeyDialog();
    props.config.wholePageTranslateHotkey = value;
}

function handleCustomHotkeyConfirm(hotkey: string): void {
    const conflict = validateHotkeyConflict(hotkey);
    if (conflict) {
        ElMessage.warning(conflict);
        return;
    }
    commitHotkeyDraft('custom', hotkey);
}

function handleCustomHotkeyCancel(): void {
    closeCustomHotkeyDialog();
}
</script>

<style scoped>
.whole-page-hotkey-custom {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.whole-page-hotkey-text {
  font-size: 12px;
  font-weight: 500;
  color: var(--fr-color-muted);
}

.whole-page-hotkey-placeholder {
  opacity: 0.72;
}

.whole-page-native-hint {
  display: inline-flex;
  align-items: center;
}
</style>
