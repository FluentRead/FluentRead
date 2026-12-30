<!--
 * @file src/ui/components/UiLanguageOnboarding.vue
 * 文件职责：在 Popup 首次打开时，按可见高度紧凑呈现界面语言选择确认，并在启用场景引导时提供清晰两步进度、焦点交接、返回切换与默认即选的图标化阅读模式选择。
 * 主要内容：第一步展示八语原生名称、轻盈中英文标题与 1/2 步骤标识；单一 Tab 单选组支持方向键和 Home/End，并只在所属列表或极矮 Popup 内显露焦点；冻结持久化提交并隔离旧事件、排队焦点与退出后的回复，失败就地重试；第二步展示 2/2 步骤标识、返回语言按钮、分层视觉布局——顶部为默认选中的通栏「默认模式 · 推荐」主卡（自带大白话说明），下方以轻分隔线引出 5 个克制单色场景胶囊（悬停或点选时在原位静默显示单行说明，无彩虹杂色与重复卡片），主按钮始终可直接点击进入，仅在保存异常时附带跳过入口。
 * 模块边界：组件不读取持久化存储、不决定浏览器 locale 映射、不加载完整词库；语言保存由共享 i18n 负责，场景补丁写入与主菜单交接由 Popup 根组件负责。
-->
<template>
  <section ref="onboardingRoot" class="language-onboarding" data-testid="ui-language-onboarding" data-i18n-ignore
    role="dialog" aria-modal="true" :aria-labelledby="step === 'language' ? 'language-onboarding-title' : 'scenario-onboarding-title'" :aria-busy="confirming || committed">
    <div v-if="step === 'language'" class="language-onboarding-card onboarding-form" data-testid="onboarding-language-step">
      <div class="onboarding-topbar">
        <div class="onboarding-brand"><img src="/icon/128.png" alt="" /><strong>{{ onboardingProductNames[selectedLanguage] }}</strong></div>
        <span v-if="enableScenarioStep" class="onboarding-step-badge" data-testid="onboarding-step-indicator">1/2</span>
      </div>
      <h1 id="language-onboarding-title">{{ messageZh('language.onboardingTitle') }}<small>{{ messageEn('language.onboardingTitle') }}</small></h1>
      <div class="onboarding-language-options" role="radiogroup" :aria-label="bilingualMessage('language.onboardingLabel')">
        <button v-for="option in languageOptions" :key="option.value" ref="languageOptionButtons"
          class="onboarding-language-option" :class="{ selected: selectedLanguage === option.value }" type="button" role="radio"
          :aria-checked="selectedLanguage === option.value" :tabindex="interactionContext.active.value && selectedLanguage === option.value ? 0 : -1"
          :data-language="option.value" :lang="option.value" :disabled="!interactionContext.active.value" :onClick="option.choose" :onKeydown="option.keydown">
          <span>{{ nativeLanguageNames[option.value] }}</span><span class="onboarding-language-check" aria-hidden="true">✓</span>
        </button>
      </div>
      <button class="onboarding-confirm" type="button" :disabled="!interactionContext.active.value" :onClick="onboardingActions.confirm">
        <strong>{{ confirming || committed ? messageZh('common.loading') : messageZh('language.onboardingConfirm') }}</strong>
        <small>{{ confirming || committed ? messageEn('common.loading') : messageEn('language.onboardingConfirm') }}</small>
      </button>
      <p v-if="errorMessage" class="onboarding-error" role="alert" :lang="selectedLanguage">{{ errorMessage }}</p>
    </div>
    <div v-else class="language-onboarding-card onboarding-scenario-form" data-testid="onboarding-scenario-step" :lang="selectedLanguage">
      <div class="onboarding-topbar">
        <button class="onboarding-scenario-back" type="button" data-testid="onboarding-scenario-back"
          :disabled="!scenarioInteractionActive" :onClick="goBackToLanguage">
          <UiIcon name="arrow-left" :size="14" />
          <span>{{ t('scenarioPresets.onboarding.back') }}</span>
        </button>
        <span class="onboarding-step-badge" data-testid="onboarding-step-indicator">2/2</span>
      </div>
      <h1 id="scenario-onboarding-title" class="onboarding-scenario-heading">{{ t('scenarioPresets.onboarding.title') }}</h1>
      <div class="onboarding-scenario-body" role="group" :aria-label="t('scenarioPresets.onboarding.title')">
        <button ref="defaultScenarioButton" type="button"
          class="onboarding-default-card" :class="{ selected: isDefaultScenario }"
          :aria-pressed="isDefaultScenario" data-scenario="default"
          :disabled="!scenarioInteractionActive" :onClick="() => toggleScenario('default')">
          <span class="onboarding-default-icon" aria-hidden="true"><UiIcon name="globe" :size="17" /></span>
          <span class="onboarding-default-copy">
            <span class="onboarding-default-head">
              <strong>{{ t('scenarioPresets.onboarding.defaultTitle') }}</strong>
              <span class="onboarding-default-badge">{{ t('scenarioPresets.onboarding.recommendedBadge') }}</span>
            </span>
            <small>{{ t('scenarioPresets.onboarding.defaultHint') }}</small>
          </span>
          <span class="onboarding-default-check" aria-hidden="true"><UiIcon name="check" :size="12" /></span>
        </button>

        <div class="onboarding-scenario-divider" aria-hidden="true">
          <span>{{ t('scenarioPresets.onboarding.scenariosDivider') }}</span>
        </div>

        <div class="onboarding-scenario-options">
          <button v-for="option in specializedScenarioOptions" :key="option.id" type="button"
            class="onboarding-scenario-option" :class="{ selected: option.selected }"
            :aria-pressed="option.selected" :data-scenario="option.id"
            :disabled="!scenarioInteractionActive" :onClick="() => toggleScenario(option.id)"
            :onMouseenter="() => previewScenario(option.id)" :onMouseleave="clearScenarioPreview"
            :onFocus="() => previewScenario(option.id)" :onBlur="clearScenarioPreview">
            <span class="onboarding-scenario-icon" aria-hidden="true"><UiIcon :name="option.icon" :size="13" /></span>
            <span class="onboarding-scenario-name">{{ option.title }}</span>
            <span v-if="option.selected" class="onboarding-scenario-check" aria-hidden="true"><UiIcon name="check" :size="12" /></span>
          </button>
        </div>

        <p class="onboarding-scenario-detail" :class="{ visible: Boolean(activeScenarioDetail) }" data-testid="onboarding-scenario-summary" aria-live="polite">
          <template v-if="activeScenarioDetail">
            <span class="onboarding-scenario-detail-dot" aria-hidden="true" />
            <span>{{ activeScenarioDetail }}</span>
          </template>
        </p>
      </div>
      <div class="onboarding-scenario-actions">
        <button class="onboarding-confirm" type="button" data-testid="onboarding-scenario-apply"
          :disabled="!scenarioInteractionActive" :onClick="() => finishScenario(true)">
          <strong>{{ scenarioApplyLabel }}</strong>
        </button>
        <button v-if="errorMessage" class="onboarding-skip" type="button" data-testid="onboarding-scenario-skip"
          :disabled="!scenarioInteractionActive" :onClick="() => finishScenario(false)">
          {{ t('scenarioPresets.onboarding.skipAndStart') }}
        </button>
      </div>
      <p class="onboarding-shortcut-hint" data-testid="onboarding-shortcut-hint">
        <kbd>{{ commandPaletteShortcutHint }}</kbd>
        <span>{{ t('popup.onboarding.shortcutHint') }}</span>
      </p>
      <p v-if="errorMessage" class="onboarding-error" role="alert" data-testid="onboarding-scenario-error" :lang="selectedLanguage">{{ errorMessage }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {
  UI_LANGUAGE_OPTIONS,
  type UiLanguage,
} from '@/src/core/i18n';
import type {Config} from '@/src/core/config/model';
import {
  buildScenarioPresetPatch,
  SCENARIO_PRESETS,
  type ScenarioPresetCurrentConfig,
  type ScenarioPresetId,
} from '@/src/core/config/scenarioPresets';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {onboardingChineseMessages, onboardingEnglishMessages, onboardingProductNames, type OnboardingMessageKey} from '@/src/core/i18n/messages/onboarding';
import {useActionContext} from '@/src/ui/composables/useActionContext';

const props = withDefaults(defineProps<{
  initialLanguage: UiLanguage;
  initialStep?: 'language' | 'scenario';
  enableScenarioStep?: boolean;
  currentConfig?: ScenarioPresetCurrentConfig;
  applyScenarioPatch?: (patch: Partial<Config>) => Promise<void> | void;
}>(), {initialStep: 'language', enableScenarioStep: false});

const emit = defineEmits<{
  saved: [language: UiLanguage];
  confirmed: [language: UiLanguage];
}>();

const {language, setLanguage, t} = useUiI18n();
const nativeLanguageNames: Readonly<Record<UiLanguage, string>> = {
  'zh-CN': '简体中文', 'zh-TW': '繁體中文', 'en-US': 'English', 'ja-JP': '日本語',
  'ko-KR': '한국어', 'fr-FR': 'Français', 'ru-RU': 'Русский', 'es-ES': 'Español',
};
// 首启保存失败不能指向尚不可用的设置页；静态反馈不等待完整语言资源，也不展示存储异常正文。
const saveFailureMessages: Readonly<Record<UiLanguage, string>> = {
  'zh-CN': '无法确认语言已保存，请再次确认重试。',
  'zh-TW': '無法確認語言已儲存，請再次確認重試。',
  'en-US': 'Could not confirm the language was saved. Confirm again to retry.',
  'ja-JP': '言語が保存されたことを確認できませんでした。もう一度確認して再試行してください。',
  'ko-KR': '언어가 저장되었는지 확인할 수 없습니다. 다시 확인하여 재시도하세요.',
  'fr-FR': 'Impossible de confirmer l’enregistrement de la langue. Confirmez à nouveau pour réessayer.',
  'ru-RU': 'Не удалось подтвердить сохранение языка. Подтвердите ещё раз, чтобы повторить попытку.',
  'es-ES': 'No se pudo confirmar que se guardara el idioma. Confirma de nuevo para reintentarlo.',
};
type OnboardingScenarioOptionId = 'default' | ScenarioPresetId;

interface SpecializedScenarioOption {
  readonly id: ScenarioPresetId;
  readonly icon: string;
  readonly title: string;
  readonly summary: string;
  readonly selected: boolean;
}

const selectedLanguage = ref<UiLanguage>(props.initialLanguage);
const step = ref<'language' | 'scenario'>(props.enableScenarioStep && props.initialStep === 'scenario' ? 'scenario' : 'language');
const selectedScenarios = ref<ScenarioPresetId[]>([]);
const previewedScenario = ref<ScenarioPresetId | null>(null);
const onboardingRoot = ref<HTMLElement | null>(null);
const languageOptionButtons = ref<HTMLButtonElement[]>([]);
const defaultScenarioButton = ref<HTMLButtonElement | null>(null);
const confirming = ref(false);
const committed = ref(false);
const errorMessage = ref('');
const pageExited = ref(false);
const context = useActionContext(() => !pageExited.value, () => [props.initialLanguage]);
const interactionContext = useActionContext(() => context.active.value && !confirming.value && !committed.value && step.value === 'language',
  () => [context.revision.value, selectedLanguage.value]);
const scenarioInteractionActive = computed(() => context.active.value && !confirming.value && !committed.value && step.value === 'scenario');
const isDefaultScenario = computed(() => selectedScenarios.value.length === 0);
const specializedScenarioOptions = computed<readonly SpecializedScenarioOption[]>(() =>
  SCENARIO_PRESETS.map(preset => ({
    id: preset.id,
    icon: preset.icon,
    title: t(preset.titleKey),
    summary: t(preset.shortHintKey),
    selected: selectedScenarios.value.includes(preset.id),
  })),
);
const activeScenarioDetail = computed(() => {
  const options = specializedScenarioOptions.value;
  const singleId = previewedScenario.value ?? (selectedScenarios.value.length === 1 ? selectedScenarios.value[0] : null);
  if (singleId) return options.find(item => item.id === singleId)!.summary;
  if (selectedScenarios.value.length === 0) return '';
  const chosen = options.filter(item => selectedScenarios.value.includes(item.id));
  const sep = ['zh-CN', 'zh-TW', 'ja-JP'].includes(selectedLanguage.value) ? '、' : ', ';
  return t('scenarioPresets.onboarding.multiSummary', {names: chosen.map(item => item.title).join(sep)});
});
const scenarioApplyLabel = computed(() => {
  if (confirming.value || committed.value) return t('common.loading');
  if (selectedScenarios.value.length === 0) return t('scenarioPresets.onboarding.startNow');
  const base = t('scenarioPresets.onboarding.applyAndStart');
  return selectedScenarios.value.length > 1 ? `${base} (${selectedScenarios.value.length})` : base;
});
const commandPaletteShortcutHint = computed(() => (
  typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/u.test(navigator.platform) ? '⌥K' : 'Alt+K'
));
let pendingInitialLanguage: UiLanguage | undefined;
let focusSequence = 0;

watch(() => props.initialLanguage, value => {
  if (confirming.value) pendingInitialLanguage = value;
  else selectedLanguage.value = value;
}, {flush: 'sync'});

watch(() => [selectedLanguage.value, context.active.value] as const, ([value, active]) => {
  if (active) document.documentElement.lang = value;
}, {immediate: true});
watch(context.revision, () => {
  errorMessage.value = '';
  step.value = props.enableScenarioStep && props.initialStep === 'scenario' ? 'scenario' : 'language';
  selectedScenarios.value = [];
  previewedScenario.value = null;
  focusSequence += 1;
}, {flush: 'sync'});
const languageOptions = computed(() => {
  const current = interactionContext.capture();
  const choose = (value: UiLanguage) => {
    if (!current()) return;
    selectedLanguage.value = value;
    errorMessage.value = '';
  };
  return UI_LANGUAGE_OPTIONS.map((option, index) => ({...option,
    choose: () => choose(option.value),
    keydown: (event: KeyboardEvent) => {
      if (!current()
        || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? UI_LANGUAGE_OPTIONS.length - 1
        : (index + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + UI_LANGUAGE_OPTIONS.length) % UI_LANGUAGE_OPTIONS.length;
      choose(UI_LANGUAGE_OPTIONS[nextIndex].value);
      focusSelectedLanguage();
    },
  }));
});
const onboardingActions = computed(() => {
  const current = interactionContext.capture();
  return {
    confirm: () => {if (current()) return confirm();},
  };
});

function messageZh(key: OnboardingMessageKey): string {
  return onboardingChineseMessages[key];
}

function messageEn(key: OnboardingMessageKey): string {
  return onboardingEnglishMessages[key];
}

function bilingualMessage(key: OnboardingMessageKey): string {
  return [messageZh(key), messageEn(key)].join(' / ');
}

function queueOnboardingFocus(
  isActive: () => boolean,
  capture: () => () => boolean,
  getTarget: () => HTMLButtonElement | null | undefined,
  revealInScrollOwner: boolean,
): void {
  if (!isActive()) return;
  const current = capture(), before = document.activeElement, sequence = ++focusSequence;
  if (before !== document.body && !onboardingRoot.value?.contains(before)) return;
  void nextTick(() => {
    if (!current() || !isActive() || sequence !== focusSequence
      || (document.activeElement !== before && document.activeElement !== document.body)) return;
    const target = getTarget();
    if (!target?.isConnected) return;
    if (target !== document.activeElement) target.focus({preventScroll: true});
    if (!revealInScrollOwner) return;
    // 优先滚动语言列表；极矮布局改由所属 Popup 滚动，始终不滚动宿主页面。
    const options = target.parentElement;
    const shell = onboardingRoot.value?.closest<HTMLElement>('.popup-shell');
    const scrollOwner = options?.clientHeight && options.scrollHeight > options.clientHeight ? options : shell;
    if (!scrollOwner?.clientHeight || scrollOwner.scrollHeight <= scrollOwner.clientHeight) return;
    const visibleTop = scrollOwner.getBoundingClientRect().top + scrollOwner.clientTop;
    const visibleBottom = visibleTop + scrollOwner.clientHeight;
    const frame = target.getBoundingClientRect();
    const delta = frame.top < visibleTop ? frame.top - visibleTop : Math.max(0, frame.bottom - visibleBottom);
    scrollOwner.scrollTop += delta;
  });
}

function focusSelectedLanguage(): void {
  queueOnboardingFocus(
    () => interactionContext.active.value,
    () => interactionContext.capture(),
    () => languageOptionButtons.value.find(button => button.dataset.language === selectedLanguage.value),
    true,
  );
}

function focusFirstScenario(): void {
  queueOnboardingFocus(
    () => scenarioInteractionActive.value,
    () => context.capture(),
    () => defaultScenarioButton.value,
    false,
  );
}

function goBackToLanguage(): void {
  if (!scenarioInteractionActive.value) return;
  errorMessage.value = '';
  previewedScenario.value = null;
  step.value = 'language';
}

function previewScenario(id: ScenarioPresetId): void {
  if (!scenarioInteractionActive.value) return;
  previewedScenario.value = id;
}

function clearScenarioPreview(): void {
  previewedScenario.value = null;
}

function toggleScenario(id: OnboardingScenarioOptionId): void {
  if (!scenarioInteractionActive.value) return;
  errorMessage.value = '';
  previewedScenario.value = null;
  if (id === 'default') {
    selectedScenarios.value = [];
    return;
  }
  selectedScenarios.value = selectedScenarios.value.includes(id)
    ? selectedScenarios.value.filter(item => item !== id)
    : [...selectedScenarios.value, id];
}

async function finishScenario(apply: boolean): Promise<void> {
  if (!scenarioInteractionActive.value) return;
  const current = context.capture(), chosenLanguage = selectedLanguage.value;
  confirming.value = true;
  errorMessage.value = '';
  try {
    if (apply && selectedScenarios.value.length > 0 && props.currentConfig && props.applyScenarioPatch) {
      const {patch, changedKeys} = buildScenarioPresetPatch(selectedScenarios.value, props.currentConfig);
      if (changedKeys.length > 0) await props.applyScenarioPatch(patch);
    }
    if (!current()) return;
    committed.value = true;
    emit('confirmed', chosenLanguage);
  } catch {
    if (current()) errorMessage.value = t('scenarioPresets.onboarding.saveFailed');
  } finally {
    confirming.value = false;
  }
}

// 唯一入口 onboardingActions.confirm 已同步验证当前交互归属，中间没有异步或外部调用。
async function confirm(): Promise<void> {
  const current = context.capture(), submittedLanguage = selectedLanguage.value;
  confirming.value = true;
  errorMessage.value = '';
  try {
    const applied = await setLanguage(submittedLanguage);
    if (applied === false || !current()) return;
    emit('saved', submittedLanguage);
    // saved 可同步关闭、替换或卸载引导；交接主菜单前再次验证归属，且不设置固定等待。
    if (!current()) return;
    if (props.enableScenarioStep) {
      step.value = 'scenario';
      return;
    }
    committed.value = true;
    emit('confirmed', submittedLanguage);
  } catch {
    if (current()) {
      document.documentElement.lang = language.value;
      errorMessage.value = saveFailureMessages[submittedLanguage];
    }
  } finally {
    // 已发出的持久化允许完成；失活后重开也继续锁定，直到这次保存真正结束。
    confirming.value = false;
    if (pendingInitialLanguage !== undefined) {
      selectedLanguage.value = pendingInitialLanguage;
      pendingInitialLanguage = undefined;
    }
  }
}

function handlePageHide(): void {pageExited.value = true;}
window.addEventListener('pagehide', handlePageHide);
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', handlePageHide);
});

watch(() => [context.active.value, step.value] as const, ([active, currentStep]) => {
  if (!active) return;
  if (currentStep === 'language') focusSelectedLanguage();
  else focusFirstScenario();
}, {immediate: true, flush: 'post'});
</script>

<style scoped>
.language-onboarding {
  position: relative;
  z-index: 20;
  background: var(--fr-color-surface, var(--surface));
  max-height: var(--fluentread-onboarding-height, none);
  min-height: 0;
  --fr-onboarding-on-brand: #ffffff;
}
.language-onboarding-card {
  display: var(--fluentread-onboarding-layout, block);
  flex-direction: column;
  min-height: 0;
  max-height: inherit;
  padding: 16px;
}
.onboarding-scenario-form {
  display: var(--fluentread-onboarding-layout, flex);
  flex-direction: column;
  max-height: var(--fluentread-onboarding-height, 560px);
}
.onboarding-form > :not(.onboarding-language-options),
.onboarding-scenario-form > :not(.onboarding-scenario-body) {
  flex-shrink: 0;
}
.onboarding-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.onboarding-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-lg, 15px);
}
.onboarding-brand img {
  width: 28px;
  height: 28px;
}
.onboarding-step-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
}
.onboarding-scenario-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 3px 8px 3px 6px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-scenario-back:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
}
h1 {
  margin: 0 0 12px;
  color: var(--fr-color-ink, var(--ink));
  font-size: var(--fr-text-lg, 15px);
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
h1 small {
  display: block;
  margin-top: 2px;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 400;
  overflow-wrap: anywhere;
}
.onboarding-language-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  flex: 0 1 auto;
  min-height: var(--fluentread-onboarding-list-min, 0);
  align-content: start;
  overflow-y: var(--fluentread-onboarding-list-overflow, visible);
  overscroll-behavior: contain;
}
.onboarding-language-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
  min-height: 40px;
  padding: 8px 10px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  cursor: pointer;
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-language-option.selected,
.onboarding-scenario-option.selected {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand-soft, var(--brand-soft));
}
.onboarding-language-check {
  color: var(--fr-color-brand-strong, var(--brand-strong, var(--brand)));
  visibility: hidden;
  font-weight: 700;
}
.selected .onboarding-language-check {
  visibility: visible;
}
.onboarding-scenario-heading {
  margin: 0 0 12px;
}
.onboarding-scenario-body {
  display: flex;
  flex-direction: column;
  flex: 0 1 auto;
  min-height: 0;
  padding: 4px;
  margin: -4px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.onboarding-default-card {
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  padding: 12px;
  border: 1.5px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-md, 12px);
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-ink, var(--ink));
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-default-card:hover:not(:disabled):not(.selected) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-soft, var(--surface-soft));
}
.onboarding-default-card.selected {
  border-color: var(--fr-color-brand, var(--brand));
  background: color-mix(in srgb, var(--fr-color-brand, var(--brand)) 6%, var(--fr-color-surface, var(--surface)));
  box-shadow: 0 3px 12px -6px color-mix(in srgb, var(--fr-color-brand, var(--brand)) 42%, transparent);
}
.onboarding-default-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
  transition:
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-default-card.selected .onboarding-default-icon {
  background: var(--fr-color-brand, var(--brand));
  color: var(--fr-onboarding-on-brand);
}
.onboarding-default-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 auto;
  min-width: 0;
}
.onboarding-default-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.onboarding-default-head strong {
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.25;
  color: var(--fr-color-ink, var(--ink));
}
.onboarding-default-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.35;
}
.onboarding-default-card.selected .onboarding-default-badge {
  background: color-mix(in srgb, var(--fr-color-brand, var(--brand)) 14%, transparent);
  color: var(--fr-color-brand-strong, var(--brand));
}
.onboarding-default-copy small {
  font-size: var(--fr-text-xs, 11.5px);
  line-height: 1.4;
  color: var(--fr-color-muted, var(--muted));
  overflow-wrap: anywhere;
}
.onboarding-default-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  border: 1.5px solid var(--fr-color-line-strong, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  background: transparent;
  color: transparent;
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-default-card.selected .onboarding-default-check {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand, var(--brand));
  color: var(--fr-onboarding-on-brand);
}
.onboarding-scenario-divider {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 9px;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  letter-spacing: 0.01em;
}
.onboarding-scenario-divider::after {
  content: "";
  flex: 1 1 auto;
  height: 1px;
  background: var(--fr-color-line, var(--line));
}
.onboarding-scenario-options {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.onboarding-scenario-option {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 5px 11px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-ink, var(--ink));
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
  transition:
    border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-scenario-option:hover:not(:disabled):not(.selected) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-soft, var(--surface-soft));
}
.onboarding-scenario-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--fr-color-muted, var(--muted));
  transition: color var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-scenario-option:hover:not(:disabled):not(.selected) .onboarding-scenario-icon {
  color: var(--fr-color-ink, var(--ink));
}
.onboarding-scenario-option.selected {
  border-color: var(--fr-color-brand, var(--brand));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  color: var(--fr-color-brand-strong, var(--brand));
}
.onboarding-scenario-option.selected .onboarding-scenario-icon {
  color: var(--fr-color-brand, var(--brand));
}
.onboarding-scenario-name {
  min-width: 0;
}
.onboarding-scenario-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--fr-color-brand-strong, var(--brand));
}
.onboarding-scenario-detail {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-height: 18px;
  margin: 9px 2px 0;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.45;
  opacity: 0;
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-scenario-detail.visible {
  opacity: 1;
}
.onboarding-scenario-detail-dot {
  flex: none;
  width: 5px;
  height: 5px;
  margin-top: 5px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-color-brand, var(--brand));
}
.onboarding-scenario-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
}
.onboarding-confirm {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 6px;
  width: 100%;
  min-height: 40px;
  margin-top: 14px;
  padding: 9px 12px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--skin-action-bg, var(--fr-color-brand-action, var(--brand)));
  color: var(--skin-action-text, var(--fr-onboarding-on-brand));
  font: inherit;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-confirm:hover:not(:disabled) {
  background: var(--skin-action-hover, var(--fr-color-brand-action-hover, var(--brand-strong, var(--brand))));
}
.onboarding-scenario-back:active:not(:disabled),
.onboarding-language-option:active:not(:disabled),
.onboarding-default-card:active:not(:disabled),
.onboarding-scenario-option:active:not(:disabled),
.onboarding-confirm:active:not(:disabled),
.onboarding-skip:active:not(:disabled) {
  transform: scale(0.985);
}
.onboarding-scenario-actions .onboarding-confirm {
  margin-top: 0;
}
.onboarding-confirm strong {
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
}
.onboarding-confirm small {
  font-size: var(--fr-text-sm, 12px);
}
.onboarding-skip {
  width: 100%;
  min-height: 34px;
  padding: 6px 12px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: transparent;
  color: var(--fr-color-muted, var(--muted));
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}
.onboarding-skip:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  color: var(--fr-color-ink, var(--ink));
}
button:disabled {
  cursor: default;
  opacity: .6;
}
button:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong, var(--brand)));
  outline-offset: 2px;
}
.onboarding-default-card:focus-visible,
.onboarding-scenario-option:focus-visible {
  outline: 2px solid transparent;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--fr-color-brand, var(--brand)) 30%, transparent);
}
.onboarding-error {
  margin: 10px 0 0;
  color: var(--fr-color-danger, var(--fr-danger, var(--ink)));
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.onboarding-shortcut-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 5px;
  margin: 8px 0 0;
  color: var(--fr-color-muted, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.35;
  text-align: center;
}
.onboarding-shortcut-hint kbd {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: 4px;
  background: var(--fr-color-surface-soft, var(--surface-soft));
  color: var(--fr-color-ink, var(--ink));
  font-family: var(--fr-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.3;
}
@media (prefers-reduced-motion: reduce) {
  .onboarding-scenario-back,
  .onboarding-language-option,
  .onboarding-default-card,
  .onboarding-default-icon,
  .onboarding-default-check,
  .onboarding-scenario-option,
  .onboarding-scenario-icon,
  .onboarding-scenario-detail,
  .onboarding-confirm,
  .onboarding-skip {
    transition: none;
  }
  .onboarding-scenario-back:active:not(:disabled),
  .onboarding-language-option:active:not(:disabled),
  .onboarding-default-card:active:not(:disabled),
  .onboarding-scenario-option:active:not(:disabled),
  .onboarding-confirm:active:not(:disabled),
  .onboarding-skip:active:not(:disabled) {
    transform: none;
  }
}
:root[data-reduced-motion="true"] .onboarding-scenario-back,
:root[data-reduced-motion="true"] .onboarding-language-option,
:root[data-reduced-motion="true"] .onboarding-default-card,
:root[data-reduced-motion="true"] .onboarding-default-icon,
:root[data-reduced-motion="true"] .onboarding-default-check,
:root[data-reduced-motion="true"] .onboarding-scenario-option,
:root[data-reduced-motion="true"] .onboarding-scenario-icon,
:root[data-reduced-motion="true"] .onboarding-scenario-detail,
:root[data-reduced-motion="true"] .onboarding-confirm,
:root[data-reduced-motion="true"] .onboarding-skip {
  transition: none;
}
:root[data-reduced-motion="true"] .onboarding-scenario-back:active:not(:disabled),
:root[data-reduced-motion="true"] .onboarding-language-option:active:not(:disabled),
:root[data-reduced-motion="true"] .onboarding-default-card:active:not(:disabled),
:root[data-reduced-motion="true"] .onboarding-scenario-option:active:not(:disabled),
:root[data-reduced-motion="true"] .onboarding-confirm:active:not(:disabled),
:root[data-reduced-motion="true"] .onboarding-skip:active:not(:disabled) {
  transform: none;
}
</style>
