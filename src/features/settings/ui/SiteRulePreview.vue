<!--
 * @file src/features/settings/ui/SiteRulePreview.vue
 * 文件职责：在网站规则页“生效预览”标签中离线诊断任意网址的网站偏好与正文适配规则命中结果。
 * 主要内容：复用 tokens.css 与 FieldHelp 离线判定说明，校验完整 http(s) 网址并提示过期输入，以带语义图标和状态色的四项诊断卡片呈现扩展、翻译、显示与悬浮球状态，同时展示命中规则及一键跳转至正文适配详情的入口。
 * 模块边界：仅调用纯网址判定与预索引规则匹配器，不访问目标网站、不读取页面 DOM，不宣称实际站点兼容性。
 -->
<template>
  <div class="rule-workspace" data-setting="site-rule-preview">
    <section class="rule-card" aria-labelledby="site-rule-preview-heading">
      <header class="rule-section-heading settings-card-heading">
        <div class="rule-section-heading-main">
          <h2 id="site-rule-preview-heading">{{ tr('生效预览') }}</h2>
          <FieldHelp :content="wt('preview.offlineHelp')" />
        </div>
      </header>

      <form class="preview-form" @submit.prevent="checkRules">
        <label class="rule-field">
          <span>{{ tr('输入完整网址') }}</span>
          <input
            v-model="input"
            type="text"
            inputmode="url"
            autocomplete="off"
            spellcheck="false"
            placeholder="https://example.com/articles/hello"
            :aria-invalid="Boolean(checked && input === checkedUrl && !preferences)"
            aria-describedby="site-rule-preview-result"
          />
        </label>
        <button type="submit" class="rule-primary">
          <UiIcon name="search" :size="14" />
          <span>{{ tr('检查规则') }}</span>
        </button>
      </form>

      <div id="site-rule-preview-result" aria-live="polite">
        <div v-if="!checked" class="rule-empty-card preview-intro">
          <span class="empty-icon"><UiIcon name="search" :size="20" /></span>
          <strong>{{ wt('preview.emptyTitle') }}</strong>
          <p>{{ wt('preview.emptyDesc') }}</p>
        </div>

        <p v-if="checked && input !== checkedUrl" class="rule-notice">
          <UiIcon name="alert-triangle" :size="15" />
          <span>{{ tr('网址已修改，请重新检查；下方暂时显示上一次的结果') }}</span>
        </p>

        <p v-if="checked && !preferences" class="rule-error" role="alert">
          {{ tr('请输入以 http:// 或 https:// 开头的完整网址') }}
        </p>

        <template v-else-if="preferences">
          <div class="preview-target">
            <UiIcon name="globe" :size="15" />
            <span class="preview-domain" data-i18n-ignore>{{ preferences.url }}</span>
            <span v-if="preferences.hostname" class="rule-code-chip" data-testid="preview-hostname" data-i18n-ignore>{{ preferences.hostname }}</span>
            <span v-else-if="preferences.domain" class="rule-code-chip" data-i18n-ignore>{{ preferences.domain }}</span>
          </div>

          <div class="preview-states">
            <article class="preview-state-card" :class="preferences.extension === 'enabled' ? 'is-success' : 'is-warning'">
              <span class="state-head">
                <UiIcon :name="preferences.extension === 'enabled' ? 'shield' : 'ban'" :size="14" />
                <span>{{ tr('扩展功能') }}</span>
              </span>
              <strong>{{ tr(extensionLabels[preferences.extension]) }}</strong>
              <small v-if="preferences.disabledMatchedRule" class="preview-state-rule" data-preview-matched-rule="disabled" data-i18n-ignore>
                {{ wt('preview.matchedRule', {rule: preferences.disabledMatchedRule}) }}
              </small>
            </article>

            <article
              class="preview-state-card"
              :class="preferences.neverAutoTranslate ? 'is-warning' : preferences.translation === 'global' || preferences.translation === 'site' ? 'is-brand' : 'is-neutral'"
            >
              <span class="state-head">
                <UiIcon :name="preferences.neverAutoTranslate ? 'ban' : preferences.translation === 'manual' ? 'translate' : 'sparkles'" :size="14" />
                <span>{{ tr('网页翻译') }}</span>
              </span>
              <strong v-if="preferences.neverAutoTranslate" data-testid="preview-excluded-status">{{ wt('preview.excludedAutoTranslate') }}</strong>
              <strong v-else>{{ tr(translationLabels[preferences.translation]) }}</strong>
              <small v-if="preferences.autoTranslateExcludedByRule" class="preview-state-rule" data-preview-matched-rule="never" data-i18n-ignore>
                {{ wt('preview.excludedByRule', {rule: preferences.autoTranslateExcludedByRule}) }}
              </small>
              <small v-else-if="preferences.autoTranslateMatchedRule" class="preview-state-rule" data-preview-matched-rule="always" data-i18n-ignore>
                {{ wt('preview.matchedRule', {rule: preferences.autoTranslateMatchedRule}) }}
              </small>
            </article>

            <article class="preview-state-card is-neutral">
              <span class="state-head">
                <UiIcon :name="preferences.display === 'single' ? 'file-text' : 'layout'" :size="14" />
                <span>{{ tr('译文显示') }}</span>
              </span>
              <strong>{{ tr(preferences.display === 'single' ? '仅显示译文' : '双语对照') }}</strong>
              <small v-if="preferences.displayMatchedRule" class="preview-state-rule" data-preview-matched-rule="display" data-i18n-ignore>
                {{ wt('preview.matchedRule', {rule: preferences.displayMatchedRule}) }}
              </small>
            </article>

            <article class="preview-state-card" :class="preferences.floatingBall === 'visible' ? 'is-success' : 'is-neutral'">
              <span class="state-head">
                <UiIcon :name="preferences.floatingBall === 'visible' ? 'globe' : 'eye-off'" :size="14" />
                <span>{{ tr('悬浮球') }}</span>
              </span>
              <strong>{{ tr(ballLabels[preferences.floatingBall]) }}</strong>
              <small v-if="preferences.floatingBallMatchedRule" class="preview-state-rule" data-preview-matched-rule="floatingBall" data-i18n-ignore>
                {{ wt('preview.matchedRule', {rule: preferences.floatingBallMatchedRule}) }}
              </small>
            </article>
          </div>

          <section class="preview-adaptation">
            <div class="preview-adaptation-header">
              <h4>{{ tr('正文识别结果') }}</h4>
              <span v-if="matches.ok && matches.rules.length" class="rule-badge is-info">
                {{ wt('preview.matchedCount', {count: matches.rules.length}) }}
              </span>
            </div>

            <p v-if="scope === 'all'" class="rule-hint">
              {{ tr('当前为全部节点识别，仅显式声明 allScopes 的适配规则参与') }}
            </p>

            <p class="rule-hint">
              {{
                tr(
                  preferences.extension !== 'enabled'
                    ? '扩展功能未运行，匹配的正文规则暂不生效'
                    : !adaptation.enabled
                      ? '正文适配已关闭，将使用通用正文识别'
                      : !activeRules.length
                        ? '未命中启用的专属规则，将使用通用正文识别'
                        : focused
                          ? '限定范围：只翻译指定的正文区域'
                          : '补充识别：在通用正文上增加指定区域',
                )
              }}
            </p>

            <ol v-if="matches.ok && matches.rules.length" class="preview-matches">
              <li v-for="item in matches.rules" :key="item.rule.id" :data-preview-rule="item.rule.id">
                <div class="preview-match-copy">
                  <div class="preview-match-title">
                    <strong data-i18n-ignore>{{ item.rule.name }}</strong>
                    <span class="rule-badge" :class="item.source === 'custom' ? 'is-brand' : ''">
                      {{ tr(item.source === 'custom' ? '自定义' : '内置') }}
                    </span>
                    <span
                      class="rule-badge"
                      :class="
                        !item.applicable || !adaptation.enabled || !item.enabled || preferences.extension !== 'enabled'
                          ? 'is-warning'
                          : 'is-success'
                      "
                    >
                      {{
                        tr(
                          !item.applicable
                            ? '不适用于全部节点'
                            : !adaptation.enabled
                              ? '适配已关闭'
                              : !item.enabled
                                ? '已停用'
                                : preferences.extension !== 'enabled'
                                  ? '暂不生效'
                                  : '已启用',
                        )
                      }}
                    </span>
                  </div>
                  <small>{{ tr('优先级') }} {{ item.rule.priority ?? 0 }}</small>
                </div>
                <button type="button" @click="emit('inspect-rule', item.rule.id)">
                  <span>{{ tr('查看规则') }}</span>
                  <UiIcon name="arrow-right" :size="13" />
                </button>
              </li>
            </ol>
          </section>
        </template>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import FieldHelp from './components/FieldHelp.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {resolveSiteRule} from '@/src/core/site-adaptation/compiler';
import type {SiteAdaptationSettings, SiteRulePack} from '@/src/core/site-adaptation/types';
import {previewSitePreferences, type SitePreferences} from '../model/sitePreferences';
import {previewSiteRules} from '../model/siteAdaptationEditor';

const props = defineProps<{
  settings: SitePreferences;
  adaptation: SiteAdaptationSettings;
  scope?: 'content' | 'all';
  officialPack?: SiteRulePack;
}>();
const emit = defineEmits<{'inspect-rule': [id: string]}>();

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);

const input = ref('');
const checkedUrl = ref('');
const checked = ref(false);

function checkRules() {
  checkedUrl.value = input.value;
  checked.value = true;
}

const preferences = computed(() => (checked.value ? previewSitePreferences(checkedUrl.value, props.settings) : null));
const baseRulePack = computed(() => (import.meta.env.BROWSER === 'userscript' ? builtinSiteRulePack : props.officialPack ?? builtinSiteRulePack));
const matches = computed(() => previewSiteRules(checkedUrl.value, baseRulePack.value, props.adaptation, props.scope));
const activeRules = computed(() => (matches.value.ok ? matches.value.rules.filter((item) => item.enabled) : []));
const focused = computed(() =>
  activeRules.value.some((item) => resolveSiteRule(item.source === 'custom' ? props.adaptation.custom : baseRulePack.value, item.rule).mode === 'focus'),
);

const extensionLabels = {paused: '插件已关闭', disabled: '此网站已禁用扩展', enabled: '扩展已启用'};
const translationLabels = {
  paused: '插件已关闭',
  disabled: '此网站已禁用扩展',
  global: '自动翻译 · 全局开启',
  site: '自动翻译 · 网站偏好',
  manual: '按需手动翻译',
};
const ballLabels = {
  paused: '插件已关闭',
  disabled: '此网站已禁用扩展',
  'hidden-global': '已隐藏 · 全局设置',
  'hidden-site': '已隐藏 · 网站偏好',
  visible: '显示悬浮球',
};
</script>

<style src="./site-rule-workspace.css"></style>
<style scoped>
.preview-form {
  display: flex;
  align-items: end;
  gap: var(--fr-space-3, 12px);
  margin-top: var(--fr-space-4, 16px);
}

.preview-form .rule-field {
  flex: 1;
  margin: 0;
}

.preview-intro {
  margin-top: var(--fr-space-4, 16px);
}

.preview-target {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: var(--fr-space-4, 16px);
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.preview-domain {
  color: var(--ink);
  font-family: var(--fr-font-mono);
  overflow-wrap: anywhere;
}

.preview-states {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--fr-space-3, 12px);
  margin-top: var(--fr-space-3, 12px);
}

.preview-state-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.preview-state-card.is-success {
  border-color: color-mix(in srgb, var(--fr-success) 30%, var(--line));
  background: var(--fr-success-soft);
}

.preview-state-card.is-warning {
  border-color: color-mix(in srgb, var(--fr-warning) 30%, var(--line));
  background: var(--fr-warning-soft);
}

.preview-state-card.is-brand {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
}

.state-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
}

.preview-state-card strong {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.5;
}

.preview-state-rule {
  color: var(--muted);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.preview-adaptation {
  margin-top: var(--fr-space-5, 20px);
  padding-top: var(--fr-space-4, 16px);
  border-top: 1px solid var(--line);
}

.preview-adaptation-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.preview-matches {
  margin: var(--fr-space-3, 12px) 0 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  overflow: hidden;
}

.preview-matches li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}

.preview-matches li:last-child {
  border-bottom: 0;
}

.preview-match-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.preview-match-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.preview-match-title strong {
  font-size: var(--fr-text-base, 13px);
  overflow-wrap: anywhere;
}

.preview-match-copy small {
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted);
}

@media (max-width: 900px) {
  .preview-states {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 650px) {
  .preview-states {
    grid-template-columns: minmax(0, 1fr);
  }
  .preview-form {
    flex-wrap: wrap;
  }
  .preview-form .rule-field {
    flex-basis: 100%;
  }
  .preview-matches li {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
