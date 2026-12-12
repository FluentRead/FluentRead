<!--
 * @file src/features/settings/ui/services/ServiceAiAssignNudge.vue
 * 文件职责：在用户配置或验证通过 AI 服务密钥后，提供温和的内联可选卡片，一键将该服务同步设为划词 AI 讲解与写作助手的默认服务。
 * 主要内容：根据 `plan.mode` 动态展示双方或单项说明与操作按钮，支持一键应用与本次会话暂不提醒，视觉遵循共享 tokens 并兼容浅/深色主题与减少动画偏好。
 * 模块边界：纯展示与事件转发组件，不直接修改 Config 或触发网络请求；实际写入由 ServiceConfiguration.vue 通过 `applyAiAssignNudge` 执行。
 -->
<template>
  <aside
    v-if="plan.eligible"
    class="service-ai-assign-nudge"
    data-testid="service-ai-assign-nudge"
    role="region"
    :aria-label="t('settingsUx.aiAssign.title')"
  >
    <span class="nudge-icon" aria-hidden="true">
      <UiIcon name="sparkles" :size="16" />
    </span>
    <div class="nudge-copy">
      <strong>{{ t('settingsUx.aiAssign.title') }}</strong>
      <p>{{ descriptionText }}</p>
    </div>
    <div class="nudge-actions">
      <button
        type="button"
        class="nudge-apply-btn"
        data-testid="service-ai-assign-apply"
        :disabled="disabled"
        @click="emit('apply')"
      >
        {{ applyLabel }}
      </button>
      <button
        type="button"
        class="nudge-dismiss-btn"
        data-testid="service-ai-assign-dismiss"
        :disabled="disabled"
        @click="emit('dismiss')"
      >
        {{ t('settingsUx.aiAssign.dismiss') }}
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import type {AiAssignNudgePlan} from '../../model/serviceAiAssignNudge';

const props = withDefaults(defineProps<{
  plan: AiAssignNudgePlan;
  serviceLabel: string;
  disabled?: boolean;
}>(), {disabled: false});

const emit = defineEmits<{
  apply: [];
  dismiss: [];
}>();

const {t} = useUiI18n();

const descriptionText = computed(() => {
  if (props.plan.mode === 'reading-only') {
    return t('settingsUx.aiAssign.descReading', {service: props.serviceLabel});
  }
  if (props.plan.mode === 'writing-only') {
    return t('settingsUx.aiAssign.descWriting', {service: props.serviceLabel});
  }
  return t('settingsUx.aiAssign.descBoth', {service: props.serviceLabel});
});

const applyLabel = computed(() => {
  if (props.plan.mode === 'reading-only') return t('settingsUx.aiAssign.applyReading');
  if (props.plan.mode === 'writing-only') return t('settingsUx.aiAssign.applyWriting');
  return t('settingsUx.aiAssign.applyBoth');
});
</script>

<style scoped>
.service-ai-assign-nudge {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--brand) 28%, var(--line));
  border-radius: 12px;
  color: var(--ink);
  background: color-mix(in srgb, var(--brand) 6%, var(--surface));
}

.nudge-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  color: var(--brand-strong);
  background: var(--brand-soft);
}

.nudge-copy {
  display: grid;
  gap: 2px;
  flex: 1 1 220px;
  min-width: 0;
}

.nudge-copy strong {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.nudge-copy p {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.nudge-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
}

.nudge-apply-btn,
.nudge-dismiss-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 5px 12px;
  border-radius: var(--fr-control-radius, 8px);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.nudge-apply-btn {
  border: 1px solid var(--fr-color-brand-action, var(--brand-strong));
  color: var(--fr-on-brand);
  background: var(--fr-color-brand-action, var(--brand-strong));
}

.nudge-apply-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand-action-hover, var(--brand-strong));
  background: var(--fr-color-brand-action-hover, var(--brand-strong));
}

.nudge-dismiss-btn {
  border: 1px solid var(--line);
  color: var(--muted);
  background: var(--surface);
}

.nudge-dismiss-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--brand) 36%, var(--line));
  color: var(--ink);
  background: var(--surface-soft);
}

.nudge-apply-btn:disabled,
.nudge-dismiss-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.nudge-apply-btn:focus-visible,
.nudge-dismiss-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .nudge-apply-btn,
  .nudge-dismiss-btn {
    transition: none;
  }
}
</style>
