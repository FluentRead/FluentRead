<!--
 * @file src/features/settings/ui/SitePreferencesSettings.vue
 * 文件职责：在网站规则页“网站偏好”标签中集中管理全局自动翻译开关与单网站的自动翻译、禁用、悬浮球及仅译文偏好。
 * 主要内容：复用 tokens.css 与 FieldHelp 提示图标，提供主域归并预览、快速添加、单趟偏好维度筛选与域名搜索、图标化紧凑开关芯片、单站冲突/继承状态提示、删除撤销及后台确认反馈；名单变化时仅归一化排序一次，搜索与维度筛选复用已有行。
 * 模块边界：复用既有配置数组及异步补丁端口，不创建新配置格式、不读取当前标签页，不宣称尚未确认的保存成功。
 -->
<template>
  <div class="site-preferences rule-workspace" data-setting="site-preferences">
    <section class="rule-card" aria-labelledby="site-preferences-heading">
      <header class="rule-section-heading settings-card-heading">
        <div class="rule-section-heading-main">
          <h2 id="site-preferences-heading">{{ tr('网站偏好') }}</h2>
          <span v-if="rows.length" class="rule-badge">{{ rows.length }}</span>
          <FieldHelp :content="wt('prefs.domainHelp')" />
        </div>
      </header>

      <div class="rule-toggle-row">
        <span class="rule-toggle-label">
          <span>{{ tr('所有网站自动翻译') }}</span>
          <FieldHelp :content="wt('prefs.globalAutoHelp')" />
        </span>
        <el-switch
          :model-value="settings.autoTranslate"
          :disabled="saving"
          :aria-label="tr('所有网站自动翻译')"
          @update:model-value="commit({autoTranslate: Boolean($event)})"
        />
      </div>

      <p v-if="!settings.on" class="rule-notice">
        <UiIcon name="alert-triangle" :size="15" />
        <span>{{ tr('插件已关闭，网站偏好仍会保存，重新开启插件后生效') }}</span>
      </p>

      <form class="preference-add" @submit.prevent="addSite">
        <label class="rule-field">
          <span>{{ tr('域名或完整网址') }}</span>
          <input
            v-model="input"
            type="text"
            inputmode="url"
            autocomplete="off"
            spellcheck="false"
            placeholder="https://docs.example.com/article · *.example.com"
            :disabled="saving"
            :aria-invalid="Boolean(error) || inputInvalid"
            aria-describedby="site-preference-feedback"
            @input="handleRuleInput"
          />
        </label>
        <label class="rule-field">
          <span>{{ tr('初始偏好') }}</span>
          <UiSelect :aria-label="tr('初始偏好')" v-model="initialPreference" :disabled="saving">
            <el-option value="always" :label="tr('始终翻译')" />
            <el-option value="never" :label="wt('prefs.autoTranslateNever')" />
            <el-option value="disabled" :label="tr('禁用扩展')" />
            <el-option value="hidden" :label="tr('隐藏悬浮球')" />
            <el-option value="single" :label="tr('仅显示译文')" />
            <el-option value="highlight-on" :label="wt('prefs.highlightOn')" />
            <el-option value="highlight-off" :label="wt('prefs.highlightOff')" />
          </UiSelect>
        </label>
        <button type="submit" class="rule-primary" :disabled="saving">
          <UiIcon name="plus" :size="14" />
          <span>{{ tr('添加网站') }}</span>
        </button>
      </form>

      <div class="preference-add-meta">
        <label
          class="preference-wildcard-toggle"
          :class="{'is-checked': includeSubdomains, 'is-disabled': saving || (Boolean(input.trim()) && !canIncludeSubdomains)}"
          :title="wt('prefs.includeSubdomainsHint')"
        >
          <input
            type="checkbox"
            data-testid="site-preference-include-subdomains"
            :checked="includeSubdomains"
            :disabled="saving || (Boolean(input.trim()) && !canIncludeSubdomains)"
            @change="handleToggleIncludeSubdomains"
          />
          <span>{{ wt('prefs.includeSubdomains') }}</span>
        </label>

        <p v-if="normalized" class="rule-hint preference-preview" data-domain-preview>
          <span>{{ tr('将保存为') }}</span>
          <code class="rule-code-chip" data-i18n-ignore>{{ normalized }}</code>
        </p>
        <p v-else-if="inputInvalid" class="rule-hint preference-invalid-hint" data-testid="site-preference-invalid-hint">
          {{ wt('prefs.invalidPatternHint') }}
        </p>
      </div>

      <div id="site-preference-feedback" aria-live="polite">
        <p v-if="error" class="rule-error" role="alert">{{ tr(error) }}</p>
        <p v-else-if="saving" class="rule-hint" role="status">{{ tr('正在保存，等待后台确认') }}</p>
        <p v-else-if="status" class="rule-hint preference-saved" role="status">{{ tr(status) }}</p>
      </div>

      <div v-if="rows.length" class="preference-toolbar">
        <label class="rule-field preference-search">
          <span class="sr-only">{{ tr('搜索网站偏好') }}</span>
          <span class="search-input-shell">
            <UiIcon name="search" :size="15" />
            <input v-model="search" type="search" :aria-label="tr('搜索网站偏好')" :placeholder="tr('搜索域名')" />
          </span>
        </label>
        <div class="preference-filters" role="group" :aria-label="tr('网站偏好')">
          <button
            v-for="option in filterOptions"
            :key="option.id"
            type="button"
            class="filter-chip"
            :class="{'is-active': activeFilter === option.id, 'is-empty': option.count === 0}"
            :aria-pressed="activeFilter === option.id"
            @click="activeFilter = option.id"
          >
            <span>{{ option.label }}</span>
            <span class="chip-count">{{ option.count }}</span>
          </button>
        </div>
      </div>

      <div v-if="visibleRows.length" class="preference-list" role="list" :aria-label="tr('网站偏好')">
        <article
          v-for="row in visibleRows"
          :key="row.domain"
          role="listitem"
          class="preference-row"
          :class="{'is-site-disabled': row.extensionDisabled}"
          :data-site-preference="row.domain"
        >
          <div class="preference-row-header">
            <div class="preference-domain">
              <span class="domain-icon"><UiIcon name="globe" :size="16" /></span>
              <div class="domain-copy">
                <div class="domain-title-row">
                  <strong data-i18n-ignore>{{ row.domain }}</strong>
                  <span
                    class="rule-badge scope-badge"
                    :class="isWildcardSitePattern(row.domain) ? 'is-info' : ''"
                    :data-site-scope="isWildcardSitePattern(row.domain) ? 'wildcard' : 'exact'"
                  >
                    {{ wt(isWildcardSitePattern(row.domain) ? 'prefs.scopeWildcard' : 'prefs.scopeExact') }}
                  </span>
                </div>
                <div v-if="settings.on" class="domain-notes">
                  <span
                    v-if="row.extensionDisabled && (row.alwaysTranslate || row.neverAutoTranslate || row.floatingBallHidden || row.translationOnly || row.informationHighlight !== 'default')"
                    class="rule-badge is-warning"
                  >
                    {{ tr('已禁用扩展，其他偏好暂不生效') }}
                  </span>
                  <template v-else-if="!row.extensionDisabled">
                    <span v-if="row.neverAutoTranslate" class="rule-badge is-warning">
                      {{ wt('prefs.neverAutoNote') }}
                    </span>
                    <span v-else-if="settings.autoTranslate && !row.alwaysTranslate" class="rule-badge is-info">
                      {{ tr('自动翻译 · 全局开启') }}
                    </span>
                    <span v-if="settings.disableFloatingBall && !row.floatingBallHidden" class="rule-badge">
                      {{ tr('悬浮球') }} · {{ tr('已隐藏 · 全局设置') }}
                    </span>
                    <span v-if="settings.informationHighlight?.enabled && row.informationHighlight === 'default'" class="rule-badge is-info">
                      {{ wt('prefs.highlightGlobalOn') }}
                    </span>
                  </template>
                </div>
              </div>
            </div>
            <button
              type="button"
              class="rule-danger-ghost preference-remove"
              :disabled="saving"
              :aria-label="`${tr('移除网站偏好')} ${row.domain}`"
              :title="tr('移除')"
              @click="remove(row)"
            >
              <UiIcon name="trash" :size="14" />
              <span>{{ tr('移除') }}</span>
            </button>
          </div>

          <div class="preference-options">
            <div
              class="preference-tristate"
              :class="{'is-dimmed': row.extensionDisabled}"
              role="group"
              :aria-label="`${wt('prefs.autoTranslateLabel')} ${row.domain}`"
              :title="wt('prefs.autoTranslateTip')"
              :data-site-autotranslate="row.domain"
              :data-site-autotranslate-state="autoTranslateMode(row)"
            >
              <span class="preference-tristate-label">{{ wt('prefs.autoTranslateLabel') }}</span>
              <button
                v-for="mode in autoTranslateModes"
                :key="mode.value"
                type="button"
                class="preference-tristate-option"
                :class="{
                  'is-active': autoTranslateMode(row) === mode.value,
                  'is-neutral-tone': mode.value === 'default',
                  'is-warning-tone': mode.value === 'never',
                }"
                :disabled="saving"
                :aria-pressed="autoTranslateMode(row) === mode.value"
                :aria-label="`${wt('prefs.autoTranslateLabel')} ${mode.label} ${row.domain}`"
                :data-site-autotranslate-option="mode.value"
                @click="changeAutoTranslate(row, mode.value)"
              >
                {{ mode.label }}
              </button>
            </div>
            <div class="preference-chip-cluster">
              <label
                class="preference-chip is-danger-tone"
                :class="{'is-active': row.extensionDisabled}"
                :title="wt('prefs.disabledTip')"
              >
                <input
                  type="checkbox"
                  :checked="row.extensionDisabled"
                  :disabled="saving"
                  :aria-label="`${tr('禁用扩展')} ${row.domain}`"
                  @change="change(row, 'extensionDisabled', $event)"
                />
                <UiIcon name="ban" :size="13" />
                <span>{{ tr('禁用扩展') }}</span>
              </label>
              <label
                class="preference-chip"
                :class="{'is-active': row.floatingBallHidden, 'is-dimmed': row.extensionDisabled}"
                :title="wt('prefs.hiddenTip')"
              >
                <input
                  type="checkbox"
                  :checked="row.floatingBallHidden"
                  :disabled="saving"
                  :aria-label="`${tr('隐藏悬浮球')} ${row.domain}`"
                  @change="change(row, 'floatingBallHidden', $event)"
                />
                <UiIcon name="eye-off" :size="13" />
                <span>{{ tr('隐藏悬浮球') }}</span>
              </label>
              <label
                class="preference-chip"
                :class="{'is-active': row.translationOnly, 'is-dimmed': row.extensionDisabled}"
                :title="wt('prefs.singleTip')"
              >
                <input
                  type="checkbox"
                  :checked="row.translationOnly"
                  :disabled="saving"
                  :aria-label="`${tr('仅显示译文')} ${row.domain}`"
                  @change="change(row, 'translationOnly', $event)"
                />
                <UiIcon name="file-text" :size="13" />
                <span>{{ tr('仅显示译文') }}</span>
              </label>
            </div>
            <div
              class="preference-tristate"
              :class="{'is-dimmed': row.extensionDisabled}"
              role="group"
              :aria-label="`${wt('prefs.highlightLabel')} ${row.domain}`"
              :title="wt('prefs.highlightTip')"
              :data-site-highlight="row.domain"
              :data-site-highlight-state="row.informationHighlight"
            >
              <span class="preference-tristate-label">{{ wt('prefs.highlightLabel') }}</span>
              <button
                v-for="mode in highlightModes"
                :key="mode.value"
                type="button"
                class="preference-tristate-option"
                :class="{
                  'is-active': row.informationHighlight === mode.value,
                  'is-neutral-tone': mode.value === 'default',
                  'is-muted-tone': mode.value === 'disabled',
                }"
                :disabled="saving"
                :aria-pressed="row.informationHighlight === mode.value"
                :aria-label="`${wt('prefs.highlightLabel')} ${mode.label} ${row.domain}`"
                :data-site-highlight-option="mode.value"
                @click="changeHighlight(row, mode.value)"
              >
                {{ mode.label }}
              </button>
            </div>
          </div>
        </article>
      </div>

      <div v-if="!visibleRows.length" class="preference-empty" role="status">
        <template v-if="rows.length">
          <p class="rule-hint">{{ tr('没有匹配的网站') }}</p>
        </template>
        <div v-else class="rule-empty-card">
          <span class="empty-icon"><UiIcon name="globe" :size="20" /></span>
          <strong>{{ tr('尚未添加网站偏好') }}</strong>
          <p>{{ wt('prefs.emptyHint') }}</p>
        </div>
      </div>

      <div v-if="removed" class="rule-actions preference-undo">
        <span class="rule-hint" data-i18n-ignore>{{ wt('prefs.undoBanner', {domain: removed.domain}) }}</span>
        <button type="button" :disabled="saving" @click="undoRemove">{{ tr('撤销移除') }}</button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import FieldHelp from './components/FieldHelp.vue';
import {isWildcardSitePattern, normalizeSiteRulePattern} from '@/src/core/site-rules/domain';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import {useUiI18n} from '@/src/ui/i18n';
import {
  listSitePreferences,
  updateSitePreference,
  type SiteInformationHighlightPreference,
  type SitePreferences,
  type SitePreferenceLists,
  type SitePreferenceRow,
} from '../model/sitePreferences';
import {filterSitePreferences, summarizeSitePreferences, type SitePreferenceFilterId} from '../model/siteRuleWorkspace';

type SiteAutoTranslatePreference = 'default' | 'always' | 'never';

const props = defineProps<{
  settings: SitePreferences;
  savePreferences: (patch: Partial<SitePreferenceLists> & {autoTranslate?: boolean}) => Promise<void>;
}>();

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);

const input = ref('');
const includeSubdomains = ref(false);
const initialPreference = ref('always');
const search = ref('');
const activeFilter = ref<SitePreferenceFilterId>('all');
const saving = ref(false);
const error = ref('');
const status = ref('');
const removed = ref<SitePreferenceRow | null>(null);

const rows = computed(() => listSitePreferences(props.settings));
const summary = computed(() => summarizeSitePreferences(rows.value));
const filterOptions = computed(() => [
  {id: 'all' as const, label: wt('prefs.filterAll'), count: summary.value.all},
  {id: 'always' as const, label: tr('始终翻译'), count: summary.value.always},
  {id: 'never' as const, label: wt('prefs.filterNever'), count: summary.value.never},
  {id: 'disabled' as const, label: tr('禁用扩展'), count: summary.value.disabled},
  {id: 'hidden' as const, label: tr('隐藏悬浮球'), count: summary.value.hidden},
  {id: 'single' as const, label: tr('仅显示译文'), count: summary.value.single},
  {id: 'highlight-on' as const, label: wt('prefs.highlightOn'), count: summary.value.highlightOn},
  {id: 'highlight-off' as const, label: wt('prefs.highlightOff'), count: summary.value.highlightOff},
]);
const autoTranslateModes = computed<Array<{value: SiteAutoTranslatePreference; label: string}>>(() => [
  {value: 'default', label: wt('prefs.autoTranslateDefault')},
  {value: 'always', label: wt('prefs.autoTranslateAlways')},
  {value: 'never', label: wt('prefs.autoTranslateNever')},
]);
const highlightModes = computed<Array<{value: SiteInformationHighlightPreference; label: string}>>(() => [
  {value: 'default', label: wt('prefs.highlightDefault')},
  {value: 'enabled', label: wt('prefs.highlightOnShort')},
  {value: 'disabled', label: wt('prefs.highlightOffShort')},
]);
const visibleRows = computed(() => filterSitePreferences(rows.value, search.value, activeFilter.value));

const rawNormalized = computed(() => normalizeSiteRulePattern(input.value));
const canIncludeSubdomains = computed(() => {
  const raw = rawNormalized.value;
  if (!raw) return false;
  if (raw.startsWith('*.')) return true;
  return Boolean(normalizeSiteRulePattern(`*.${raw}`));
});
const normalized = computed(() => {
  const raw = rawNormalized.value;
  if (!raw) return '';
  if (includeSubdomains.value) {
    if (raw.startsWith('*.')) return raw;
    return normalizeSiteRulePattern(`*.${raw}`) || raw;
  }
  return raw;
});
const inputInvalid = computed(() => Boolean(input.value.trim()) && !normalized.value);

function handleRuleInput() {
  error.value = '';
  const stripped = input.value.trim().replace(/^https?:\/\//iu, '');
  if (stripped.startsWith('*.')) {
    includeSubdomains.value = true;
  }
}

function handleToggleIncludeSubdomains(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  includeSubdomains.value = checked;
  if (!checked) {
    const trimmed = input.value.trim();
    if (/^(?:https?:\/\/)?\*\./iu.test(trimmed)) {
      input.value = trimmed.replace(/^((?:https?:\/\/)?)\*\./iu, '$1');
    }
  }
}

function autoTranslateMode(row: SitePreferenceRow): SiteAutoTranslatePreference {
  if (row.neverAutoTranslate) return 'never';
  if (row.alwaysTranslate) return 'always';
  return 'default';
}

async function commit(patch: Partial<SitePreferenceLists> & {autoTranslate?: boolean}): Promise<boolean> {
  if (saving.value) return false;
  saving.value = true;
  error.value = '';
  status.value = '';
  try {
    await props.savePreferences(patch);
    status.value = '网站偏好已保存';
    return true;
  } catch {
    error.value = '保存失败，请重试；已有偏好未被清空';
  } finally {
    saving.value = false;
  }
  return false;
}

async function addSite() {
  const domain = normalized.value;
  if (!domain) {
    error.value = '请输入有效的域名、*.子域通配或 HTTP(S) 网址';
    return;
  }
  const existing = rows.value.find((row) => row.domain === domain);
  const highlightMode: SiteInformationHighlightPreference | null = initialPreference.value === 'highlight-on'
    ? 'enabled'
    : initialPreference.value === 'highlight-off'
      ? 'disabled'
      : null;
  if (highlightMode) {
    if (existing?.informationHighlight === highlightMode) {
      error.value = '该网站已有此偏好，可在下方直接调整';
      activeFilter.value = 'all';
      search.value = domain;
      return;
    }
    const row = {
      alwaysTranslate: existing?.alwaysTranslate ?? false,
      neverAutoTranslate: existing?.neverAutoTranslate ?? false,
      extensionDisabled: existing?.extensionDisabled ?? false,
      floatingBallHidden: existing?.floatingBallHidden ?? false,
      translationOnly: existing?.translationOnly ?? false,
      informationHighlight: highlightMode,
    };
    const patch = updateSitePreference(props.settings, domain, row)!;
    if (await commit(patch)) {
      input.value = '';
      includeSubdomains.value = false;
      search.value = '';
      activeFilter.value = 'all';
    }
    return;
  }
  if (initialPreference.value === 'always' || initialPreference.value === 'never') {
    const targetMode: SiteAutoTranslatePreference = initialPreference.value;
    if (existing && autoTranslateMode(existing) === targetMode) {
      error.value = '该网站已有此偏好，可在下方直接调整';
      activeFilter.value = 'all';
      search.value = domain;
      return;
    }
    const row = {
      alwaysTranslate: targetMode === 'always',
      neverAutoTranslate: targetMode === 'never',
      extensionDisabled: existing?.extensionDisabled ?? false,
      floatingBallHidden: existing?.floatingBallHidden ?? false,
      translationOnly: existing?.translationOnly ?? false,
      informationHighlight: existing?.informationHighlight ?? 'default',
    };
    const patch = updateSitePreference(props.settings, domain, row)!;
    if (await commit(patch)) {
      input.value = '';
      includeSubdomains.value = false;
      search.value = '';
      activeFilter.value = 'all';
    }
    return;
  }
  const field = initialPreference.value === 'disabled'
    ? 'extensionDisabled'
    : initialPreference.value === 'hidden'
      ? 'floatingBallHidden'
      : 'translationOnly';
  if (existing?.[field]) {
    error.value = '该网站已有此偏好，可在下方直接调整';
    activeFilter.value = 'all';
    search.value = domain;
    return;
  }
  const row = {
    alwaysTranslate: existing?.alwaysTranslate ?? false,
    neverAutoTranslate: existing?.neverAutoTranslate ?? false,
    extensionDisabled: existing?.extensionDisabled ?? false,
    floatingBallHidden: existing?.floatingBallHidden ?? false,
    translationOnly: existing?.translationOnly ?? false,
    informationHighlight: existing?.informationHighlight ?? 'default',
    [field]: true,
  };
  const patch = updateSitePreference(props.settings, domain, row)!;
  if (await commit(patch)) {
    input.value = '';
    includeSubdomains.value = false;
    search.value = '';
    activeFilter.value = 'all';
  }
}

async function changeAutoTranslate(row: SitePreferenceRow, mode: SiteAutoTranslatePreference) {
  if (autoTranslateMode(row) === mode) return;
  const patch = updateSitePreference(props.settings, row.domain, {
    ...row,
    alwaysTranslate: mode === 'always',
    neverAutoTranslate: mode === 'never',
  })!;
  await commit(patch);
}

async function changeHighlight(row: SitePreferenceRow, mode: SiteInformationHighlightPreference) {
  if (row.informationHighlight === mode) return;
  const patch = updateSitePreference(props.settings, row.domain, {...row, informationHighlight: mode})!;
  await commit(patch);
}

async function change(
  row: SitePreferenceRow,
  field: 'extensionDisabled' | 'floatingBallHidden' | 'translationOnly',
  event: Event,
) {
  const inputElement = event.target as HTMLInputElement;
  // 行来自 listSitePreferences，规则模式已通过相同规则规范化。
  const patch = updateSitePreference(props.settings, row.domain, {...row, [field]: inputElement.checked})!;
  if (!await commit(patch)) inputElement.checked = row[field];
}

async function remove(row: SitePreferenceRow) {
  const patch = updateSitePreference(props.settings, row.domain, null)!;
  if (await commit(patch)) removed.value = {...row};
}

async function undoRemove() {
  if (!removed.value) return;
  // 撤销只补回被移除的偏好，不覆盖之后从弹窗添加的同站偏好。
  const current = rows.value.find((row) => row.domain === removed.value!.domain);
  const hasCurrentAuto = current?.alwaysTranslate === true || current?.neverAutoTranslate === true;
  const row = {
    ...removed.value,
    alwaysTranslate: hasCurrentAuto ? current!.alwaysTranslate : removed.value.alwaysTranslate,
    neverAutoTranslate: hasCurrentAuto ? current!.neverAutoTranslate : removed.value.neverAutoTranslate,
    extensionDisabled: removed.value.extensionDisabled || current?.extensionDisabled === true,
    floatingBallHidden: removed.value.floatingBallHidden || current?.floatingBallHidden === true,
    translationOnly: removed.value.translationOnly || current?.translationOnly === true,
    informationHighlight: current && current.informationHighlight !== 'default'
      ? current.informationHighlight
      : removed.value.informationHighlight,
  };
  if (await commit(updateSitePreference(props.settings, row.domain, row)!)) removed.value = null;
}
</script>

<style src="./site-rule-workspace.css"></style>
<style scoped>
.preference-add {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 168px auto;
  align-items: end;
  gap: var(--fr-space-3, 12px);
  margin-top: var(--fr-space-4, 16px);
}

.preference-add .rule-field {
  margin: 0;
}

.preference-add .rule-primary {
  min-height: var(--fr-control-min-height, 38px);
  padding: 0 16px;
}

.preference-add-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  margin-top: var(--fr-space-2, 8px);
}

.preference-wildcard-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 3px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  user-select: none;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.preference-wildcard-toggle.is-checked {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
}

.preference-wildcard-toggle.is-disabled {
  color: var(--muted);
  cursor: not-allowed;
  opacity: 0.68;
}

.preference-wildcard-toggle input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--brand);
  cursor: inherit;
}

.preference-preview {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
}

.preference-invalid-hint {
  margin: 0;
  color: var(--fr-warning);
}

.preference-saved {
  color: var(--fr-success);
}

.preference-toolbar {
  display: grid;
  gap: 10px;
  margin-top: var(--fr-space-4, 16px);
  padding-top: var(--fr-space-4, 16px);
  border-top: 1px solid var(--line);
}

.preference-search {
  margin: 0;
  width: 100%;
  max-width: 320px;
}

.search-input-shell {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-control-radius, 8px);
  background: var(--surface-soft);
  color: var(--muted);
}

.search-input-shell:focus-within {
  border-color: var(--brand);
  background: var(--surface);
}

.search-input-shell input {
  min-height: 34px !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  font-size: var(--fr-text-sm, 12px) !important;
}

.preference-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.filter-chip {
  min-height: 32px;
  padding: 4px 10px;
  border-color: var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.filter-chip.is-empty:not(.is-active) {
  opacity: 0.68;
}

.filter-chip.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
}

.chip-count {
  font-size: var(--fr-text-xs, 11px);
  opacity: 0.8;
  font-variant-numeric: tabular-nums;
}

.preference-list {
  margin-top: var(--fr-space-3, 12px);
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  overflow: hidden;
  background: var(--surface);
}

.preference-row {
  display: grid;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.preference-row:last-child {
  border-bottom: 0;
}

.preference-row:hover {
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.preference-row.is-site-disabled .domain-copy strong {
  color: var(--muted);
}

.preference-row-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.preference-domain {
  display: flex;
  flex: 1 1 auto;
  gap: 10px;
  align-items: center;
  min-width: 0;
}

.domain-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  border: 1px solid var(--line);
  color: var(--muted);
}

.domain-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.domain-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.domain-copy strong {
  word-break: normal;
  overflow-wrap: break-word;
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.35;
  color: var(--ink);
}

.scope-badge {
  flex: none;
  font-size: var(--fr-text-xs, 11px);
}

.domain-notes {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.preference-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: 8px 10px;
  padding-left: 40px;
  min-width: 0;
}

.preference-chip-cluster {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.preference-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  user-select: none;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.preference-chip:hover {
  border-color: var(--fr-color-line-strong);
  color: var(--ink);
}

.preference-chip:has(input:focus-visible) {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.preference-chip input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

.preference-chip.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
  font-weight: 600;
}

.preference-chip.is-danger-tone.is-active {
  border-color: color-mix(in srgb, var(--fr-danger) 36%, var(--line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.preference-chip.is-dimmed {
  opacity: 0.52;
}

.preference-tristate {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  min-height: 32px;
  padding: 2px 4px 2px 8px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.preference-tristate.is-dimmed {
  opacity: 0.52;
}

.preference-tristate-label {
  margin-right: 4px;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  white-space: nowrap;
}

.preference-tristate-option {
  min-height: 26px;
  padding: 2px 8px;
  border: 1px solid transparent;
  border-radius: calc(var(--fr-radius-sm, 8px) - 2px);
  background: transparent;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.preference-tristate-option:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 1px;
}

.preference-tristate-option.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
  color: var(--brand-strong);
  font-weight: 600;
}

.preference-tristate-option.is-neutral-tone.is-active {
  border-color: var(--line);
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--fr-shadow-xs, 0 1px 2px rgba(23, 32, 51, 0.06));
  font-weight: 600;
}

:global(:root.dark) .preference-tristate-option.is-neutral-tone.is-active {
  border-color: color-mix(in srgb, var(--ink) 14%, var(--line));
  background: var(--fr-surface-elevated, var(--surface));
}

.preference-tristate-option.is-muted-tone.is-active {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface);
  color: var(--muted);
  font-weight: 600;
}

.preference-tristate-option.is-warning-tone.is-active {
  border-color: color-mix(in srgb, var(--fr-warning) 36%, var(--line));
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.preference-remove {
  flex: none;
  min-height: 30px;
  padding: 4px 10px;
}

.preference-undo {
  margin-top: var(--fr-space-3, 12px);
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  justify-content: space-between;
}

.preference-undo .rule-hint {
  margin: 0;
}

@media (max-width: 650px) {
  .preference-add {
    grid-template-columns: minmax(0, 1fr);
  }
  .preference-search {
    max-width: none;
  }
  .preference-row-header {
    align-items: flex-start;
  }
  .preference-options {
    padding-left: 0;
  }
}
</style>
