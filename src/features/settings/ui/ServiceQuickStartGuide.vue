<!--
 * @file src/features/settings/ui/ServiceQuickStartGuide.vue
 * 文件职责：在翻译服务目录顶部提供简洁可扫读的“三路径快速上手”筛选条，帮助新手在零配置免费、AI 模型密钥与本地离线三类服务间一键聚焦。
 * 主要内容：基于 `SERVICE_QUICK_START_PATHS` 渲染三张紧凑卡片并展示各自可用服务数，支持切换激活态与清除筛选；仅负责筛选交互事件转发，不修改默认服务或配置。
 * 模块边界：无配置写入与网络请求，依赖父组件 ServiceCatalog.vue 管理筛选状态、活跃上下文与分组滚动。
 -->
<template>
  <section
    id="service-quick-start-guide"
    class="service-quick-start"
    data-testid="service-quick-start-guide"
    :aria-label="t('settingsUx.quickStart.ariaLabel')"
  >
    <div class="quick-start-cards" role="group" :aria-label="t('settingsUx.quickStart.ariaLabel')">
      <button
        v-for="path in SERVICE_QUICK_START_PATHS"
        :key="path.id"
        type="button"
        class="quick-start-card"
        :class="{'is-active': activePath === path.id}"
        :data-quick-start-path="path.id"
        :aria-pressed="activePath === path.id"
        :disabled="disabled || counts[path.id] === 0"
        @click="togglePath(path.id)"
      >
        <span class="quick-start-icon" aria-hidden="true">
          <UiIcon :name="path.icon" :size="16" />
        </span>
        <span class="quick-start-copy">
          <span class="quick-start-title-row">
            <strong>{{ t(path.titleKey) }}</strong>
            <span class="quick-start-badge">{{ t(path.badgeKey) }}</span>
          </span>
          <small>{{ t(path.descriptionKey) }}</small>
        </span>
        <span class="quick-start-count" aria-hidden="true">{{ counts[path.id] }}</span>
      </button>
    </div>

    <div v-if="activePathEntry" class="quick-start-active-bar" role="status" data-testid="service-quick-start-active">
      <span>{{ t('settingsUx.quickStart.activeFilter', {path: t(activePathEntry.titleKey)}) }}</span>
      <button
        type="button"
        class="quick-start-clear-btn"
        data-testid="service-quick-start-clear"
        :disabled="disabled"
        @click="emit('select', null)"
      >
        {{ t('settingsUx.quickStart.clearFilter') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {
  SERVICE_QUICK_START_PATHS,
  type ServiceQuickStartPathId,
} from '../model/serviceQuickStart';

const props = withDefaults(defineProps<{
  activePath: ServiceQuickStartPathId | null;
  counts: Readonly<Record<ServiceQuickStartPathId, number>>;
  disabled?: boolean;
}>(), {disabled: false});

const emit = defineEmits<{
  select: [path: ServiceQuickStartPathId | null];
}>();

const {t} = useUiI18n();

const activePathEntry = computed(() =>
  SERVICE_QUICK_START_PATHS.find(item => item.id === props.activePath),
);

function togglePath(pathId: ServiceQuickStartPathId): void {
  emit('select', props.activePath === pathId ? null : pathId);
}
</script>

<style scoped>
.service-quick-start {
  display: grid;
  gap: 8px;
  padding: 10px var(--settings-navigation-inset, 12px) 12px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
  flex-shrink: 0;
}

.quick-start-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.quick-start-card {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  color: var(--ink);
  background: var(--surface-soft);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.quick-start-card:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--brand) 42%, var(--line));
  background: var(--surface);
}

.quick-start-card.is-active {
  border-color: var(--brand);
  background: var(--brand-soft);
}

.quick-start-card:disabled {
  opacity: 0.5;
  cursor: default;
}

.quick-start-card:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.quick-start-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  color: var(--brand-strong);
  background: var(--brand-soft);
}

.quick-start-card.is-active .quick-start-icon {
  color: var(--fr-on-brand);
  background: var(--brand);
}

.quick-start-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.quick-start-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.quick-start-title-row strong {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.35;
}

.quick-start-badge {
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--brand-strong);
  background: color-mix(in srgb, var(--brand) 12%, transparent);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  white-space: nowrap;
}

.quick-start-copy small {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quick-start-count {
  padding: 2px 7px;
  border-radius: 999px;
  color: var(--muted);
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.quick-start-card.is-active .quick-start-count {
  border-color: color-mix(in srgb, var(--brand) 38%, transparent);
  color: var(--brand-strong);
}

.quick-start-active-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 10px;
  border-radius: 8px;
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-size: 12px;
}

.quick-start-clear-btn {
  padding: 3px 9px;
  border: 1px solid color-mix(in srgb, var(--brand) 38%, var(--line));
  border-radius: 6px;
  color: var(--brand-strong);
  background: var(--surface);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.quick-start-clear-btn:hover:not(:disabled) {
  border-color: var(--brand);
  background: var(--surface-soft);
}

.quick-start-clear-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

@media (max-width: 980px) {
  .quick-start-cards {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }

  .quick-start-copy small {
    white-space: normal;
  }
}

@media (prefers-reduced-motion: reduce) {
  .quick-start-card {
    transition: none;
  }
}
</style>
