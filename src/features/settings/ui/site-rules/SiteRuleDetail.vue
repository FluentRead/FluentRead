<!--
 * @file src/features/settings/ui/site-rules/SiteRuleDetail.vue
 * 文件职责：在正文适配目录右侧（或窄屏下方）展示单条选中规则的结构化详情与操作入口。
 * 主要内容：以等宽标签芯片清晰呈现匹配域名、路径、正文选择器、保护区域、排除扫描与优先级，提供自定义覆盖/编辑、移出草稿与单条导出操作，并将完整展开 JSON 收纳入按需折叠区。
 * 模块边界：只读展示由父组件展开后的规则对象并派发操作事件，不直接修改草稿或持久化配置。
 -->
<template>
  <section id="site-adaptation-rule-detail" class="rule-detail" data-rule-detail>
    <header class="detail-header">
      <div class="detail-title">
        <h3 data-i18n-ignore>{{ item.rule.name }}</h3>
        <div class="detail-badges">
          <span class="rule-badge" :class="item.source === 'custom' ? 'is-brand' : ''">
            {{ tr(item.source === 'custom' ? (item.overridesBuiltin ? '自定义覆盖' : '自定义') : '内置') }}
          </span>
          <el-tooltip
            :content="wt(resolved.mode === 'focus' ? 'adaptation.modeFocusTip' : 'adaptation.modeAugmentTip')"
            placement="top"
            :show-after="200"
          >
            <span
              class="rule-badge"
              :class="resolved.mode === 'focus' ? 'is-info' : ''"
            >
              <UiIcon :name="resolved.mode === 'focus' ? 'target' : 'layers'" :size="11" />
              <span>{{ wt(resolved.mode === 'focus' ? 'adaptation.modeFocusShort' : 'adaptation.modeAugmentShort') }}</span>
            </span>
          </el-tooltip>
          <span v-if="!item.enabled" class="rule-badge is-warning">{{ tr('已停用') }}</span>
        </div>
      </div>
      <button type="button" class="rule-ghost detail-close" :aria-label="tr('关闭详情')" :title="tr('关闭详情')" @click="emit('close')">
        <UiIcon name="close" :size="15" />
      </button>
    </header>

    <div class="rule-actions detail-actions">
      <button type="button" class="rule-primary" :disabled="disabled" @click="emit('edit')">
        <UiIcon name="pen" :size="13" />
        <span>{{ tr(item.source === 'builtin' ? '基于此规则自定义' : '编辑自定义规则') }}</span>
      </button>
      <button v-if="item.source === 'custom'" type="button" class="rule-danger-ghost" :disabled="disabled" @click="emit('remove')">
        <UiIcon name="trash" :size="13" />
        <span>{{ tr('从草稿移除') }}</span>
      </button>
      <button type="button" @click="emit('export')">
        <UiIcon name="download" :size="13" />
        <span>{{ tr('导出此规则') }}</span>
      </button>
    </div>

    <dl class="detail-grid">
      <dt>{{ tr('匹配域名') }}</dt>
      <dd>
        <div class="chip-list" data-i18n-ignore>
          <code v-for="host in resolved.match.hosts" :key="host" class="rule-code-chip">{{ host }}</code>
        </div>
      </dd>

      <dt>{{ tr('匹配路径') }}</dt>
      <dd>
        <div v-if="resolved.match.paths?.length" class="chip-list" data-i18n-ignore>
          <code v-for="path in resolved.match.paths" :key="path" class="rule-code-chip">{{ path }}</code>
        </div>
        <span v-else class="detail-muted">{{ tr('所有路径') }}</span>
      </dd>

      <template v-if="resolved.match.excludePaths?.length">
        <dt>{{ tr('排除路径') }}</dt>
        <dd>
          <div class="chip-list" data-i18n-ignore>
            <code v-for="path in resolved.match.excludePaths" :key="path" class="rule-code-chip">{{ path }}</code>
          </div>
        </dd>
      </template>

      <dt>{{ tr('正文区域') }}</dt>
      <dd>
        <div v-if="contentSelectors.length" class="chip-list" data-i18n-ignore>
          <code v-for="selector in contentSelectors" :key="selector" class="rule-code-chip">{{ selector }}</code>
        </div>
        <span v-else class="detail-muted">{{ tr('通用正文识别') }}</span>
      </dd>

      <dt>{{ tr('保留原文') }}</dt>
      <dd>
        <div v-if="resolved.protect?.length" class="chip-list" data-i18n-ignore>
          <code v-for="selector in resolved.protect" :key="selector" class="rule-code-chip">{{ selector }}</code>
        </div>
        <span v-else class="detail-muted">—</span>
      </dd>

      <dt>{{ tr('排除扫描') }}</dt>
      <dd>
        <div v-if="resolved.exclude?.length" class="chip-list" data-i18n-ignore>
          <code v-for="selector in resolved.exclude" :key="selector" class="rule-code-chip">{{ selector }}</code>
        </div>
        <span v-else class="detail-muted">—</span>
      </dd>

      <dt>{{ tr('优先级') }}</dt>
      <dd><span class="rule-badge">{{ resolved.priority ?? 0 }}</span></dd>
    </dl>

    <p v-if="item.overridesBuiltin" class="rule-hint">
      {{ tr('同 ID 的自定义规则完整替换内置规则；移除自定义版本后恢复内置版本') }}
    </p>

    <details class="detail-json">
      <summary>{{ tr('查看展开后的 JSON') }}</summary>
      <p class="rule-hint detail-id" data-i18n-ignore>ID: {{ item.rule.id }}</p>
      <pre data-i18n-ignore>{{ formattedJson }}</pre>
    </details>
  </section>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import type {SiteRule} from '@/src/core/site-adaptation/types';
import type {SiteRuleCatalogItem} from '../../model/siteAdaptationEditor';

const props = defineProps<{
  item: SiteRuleCatalogItem;
  resolved: SiteRule;
  disabled: boolean;
}>();

const emit = defineEmits<{
  close: [];
  edit: [];
  remove: [];
  export: [];
}>();

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);

const contentSelectors = computed(() => props.resolved.content?.flatMap((entry) => entry.css) ?? []);
const formattedJson = computed(() => JSON.stringify(props.resolved, null, 2));
</script>

<style scoped>
@import '../site-rule-workspace.css';

.rule-detail {
  position: sticky;
  top: 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  padding: var(--fr-space-4, 16px);
  background: var(--surface-soft);
  min-width: 0;
}

.detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.detail-title {
  display: grid;
  gap: 6px;
  min-width: 0;
}

.detail-title h3 {
  overflow-wrap: anywhere;
}

.detail-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.detail-close {
  flex: none;
  width: 30px;
  height: 30px;
  min-height: 30px !important;
  padding: 0 !important;
}

.detail-actions {
  margin-top: var(--fr-space-3, 12px);
  padding-bottom: var(--fr-space-3, 12px);
  border-bottom: 1px solid var(--line);
}

.detail-grid {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 10px 12px;
  margin: var(--fr-space-4, 16px) 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.6;
}

.detail-grid dt {
  color: var(--muted);
  font-weight: 600;
}

.detail-grid dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.detail-muted {
  color: var(--muted);
}

.detail-json {
  margin-top: var(--fr-space-3, 12px);
  padding-top: var(--fr-space-3, 12px);
  border-top: 1px solid var(--line);
}

.detail-json pre {
  max-height: 300px;
}

.detail-id {
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs, 11px);
}

@media (max-width: 1040px) {
  .rule-detail {
    position: static;
  }
}

@media (max-width: 650px) {
  .detail-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }
  .detail-grid dd {
    margin-bottom: 8px;
  }
}
</style>
