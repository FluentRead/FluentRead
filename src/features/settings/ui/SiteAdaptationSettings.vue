<!--
 * @file src/features/settings/ui/SiteAdaptationSettings.vue
 * 文件职责：协调网站正文适配工作区的状态、草稿持久化与冲突保护，将目录浏览、规则详情、可视化编辑与 JSON 备份弹窗拆分为职责清晰的独立子组件。
 * 主要内容：默认聚焦用户自定义规则并在搜索时自动跨全量内置规则检索；干净态跳过冗余 JSON 解析与 DOM 选择器校验，以单趟统计、预索引搜索与 O(1) 选中查找保持 200+ 规则流畅响应；JSON 与备份收纳于独立任务弹窗，完整保留合并导入、冲突保护、草稿撤销、失败重试与离页提醒。
 * 模块边界：复用规则包、编译器与严格校验，所有保存等待后台确认；不请求网页、不执行规则代码、不将未保存草稿误作生效配置。
 -->
<template>
  <div class="rule-workspace" data-setting="site-adaptation">
    <section class="rule-card" aria-labelledby="site-adaptation-heading">
      <header class="rule-section-heading settings-card-heading">
        <div class="rule-section-heading-main">
          <h2 id="site-adaptation-heading">{{ tr('正文适配') }}</h2>
          <FieldHelp :content="wt('adaptation.enableHelp')" />
          <div class="adaptation-summary-pills">
            <span v-if="summary.custom > 0" class="rule-badge is-brand">
              {{ wt('adaptation.summaryCustom', {count: summary.custom}) }}
            </span>
            <span class="rule-badge">{{ wt('adaptation.summaryBuiltin', {count: summary.builtin}) }}</span>
            <span v-if="summary.disabled > 0" class="rule-badge is-warning">
              {{ wt('adaptation.summaryDisabled', {count: summary.disabled}) }}
            </span>
          </div>
        </div>

        <div v-if="!form" class="rule-section-actions">
          <button
            v-if="canShowOfficialUpdates && officialUpdatesEnabled"
            type="button"
            class="rule-ghost official-refresh"
            :disabled="checkingOfficialRules"
            :aria-busy="checkingOfficialRules"
            :title="wt('adaptation.officialTooltip', {revision: officialRelease?.revision ?? tr('内置')})"
            @click="emit('refresh-official')"
          >
            <UiIcon name="refresh" :size="14" />
            <span>{{ tr('检查规则更新') }}</span>
          </button>

          <button
            type="button"
            data-testid="open-site-rule-backup"
            :disabled="saving || !!form"
            @click="backupOpen = true"
          >
            <UiIcon name="code" :size="14" />
            <span>{{ wt('adaptation.openBackup') }}</span>
            <span v-if="isDirty" class="dirty-dot" aria-hidden="true" />
          </button>

          <button type="button" class="rule-primary" :disabled="saving || !!form" @click="startForm()">
            <UiIcon name="plus" :size="14" />
            <span>{{ tr('新建规则') }}</span>
          </button>
        </div>
      </header>

      <div class="rule-toggle-row">
        <span class="rule-toggle-label">
          <span>{{ tr('启用网站适配') }}</span>
          <span
            v-if="canShowOfficialUpdates && officialUpdatesEnabled"
            class="rule-badge"
            aria-live="polite"
            :title="wt('adaptation.officialTooltip', {revision: officialRelease?.revision ?? tr('内置')})"
          >
            {{ tr('官方规则') }} · {{ officialRelease?.revision ?? tr('内置') }}
          </span>
        </span>
        <el-switch
          :model-value="modelValue.enabled"
          :disabled="saving"
          :aria-label="tr('启用网站适配')"
          @update:model-value="setEnabled(Boolean($event))"
        />
      </div>

      <p v-if="!modelValue.enabled" class="rule-notice">
        <UiIcon name="alert-triangle" :size="15" />
        <span>{{ tr('正文适配已关闭，规则仍保留；网页使用通用正文识别') }}</span>
      </p>

      <div v-if="(isDirty || saving) && !form" class="draft-bar" role="status">
        <span>{{ tr(saving ? '正在保存，等待后台确认' : '草稿未保存，网页仍使用已保存规则') }}</span>
        <div class="rule-actions">
          <button v-if="undoDraft !== null" type="button" :disabled="saving" @click="undoReplacement">
            {{ tr('撤销草稿替换') }}
          </button>
          <button
            type="button"
            class="rule-primary"
            :disabled="saving || !!form || draftConflict"
            :aria-busy="saving"
            @click="saveDraft"
          >
            {{ tr(saving ? '正在保存' : '保存并应用') }}
          </button>
        </div>
      </div>

      <p v-if="draftConflict" class="rule-error" role="alert">
        {{ tr('已保存规则在其他页面发生变化。草稿已保留，请先导出或复制草稿，再恢复最新配置并重新合并。') }}
      </p>
      <p v-if="downloadError" class="rule-error" role="alert">{{ t('siteAdaptation.exportFailed') }}</p>

      <SiteRuleEditorForm
        v-if="form"
        ref="editorFormRef"
        :form="form"
        :editing-id="editingId"
        :has-original-rule="Boolean(originalRule)"
        :saving="saving"
        :form-is-dirty="formIsDirty"
        :form-conflict="formConflict"
        :draft-conflict="draftConflict"
        :issues="issues"
        :status="status"
        :max-content-regions="SITE_RULE_LIMITS.content"
        @save="saveForm"
        @cancel="cancelForm"
      />

      <div v-else class="catalog-browser" :class="{'has-detail': Boolean(selected && selectedResolved)}">
        <SiteRuleCatalog
          :search="search"
          :filter="filter"
          :summary="summary"
          :pagination="pagination"
          :selected-id="selectedId"
          :saving="saving"
          :switch-disabled="saving || isDirty || !!form"
          @update:search="updateSearch"
          @update:filter="updateFilter"
          @update:page="page = $event"
          @select="selectedId = $event"
          @toggle-rule="toggleRule"
          @create="startForm()"
        />

        <SiteRuleDetail
          v-if="selected && selectedResolved"
          :item="selected"
          :resolved="selectedResolved"
          :disabled="saving || !!form"
          @close="selectedId = ''"
          @edit="startForm(selected)"
          @remove="removeCustom(selected.rule.id)"
          @export="downloadPack({version: 1, rules: [selectedResolved]}, selected.rule.id + '.json')"
        />
      </div>

      <div v-if="!form && !backupOpen" id="adaptation-editor-feedback" class="adaptation-feedback" aria-live="polite">
        <ul v-if="issues.length" class="rule-error" role="alert">
          <li v-for="(issue, index) in issues" :key="index">
            <code data-i18n-ignore>{{ issue.path }}</code> {{ tr(issue.message) }}
          </li>
        </ul>
        <p v-else-if="status" class="rule-hint" role="status">{{ tr(status) }}</p>
      </div>
    </section>

    <SiteRuleBackupDialog
      :open="backupOpen"
      :draft="draft"
      :import-mode="importMode"
      :is-dirty="isDirty"
      :can-export-draft="isDirty && parsedDraft.ok"
      :can-undo="undoDraft !== null"
      :saving="saving"
      :disabled="saving || !!form"
      :draft-conflict="draftConflict"
      :issues="issues"
      :status="status"
      @update:open="backupOpen = $event"
      @update:import-mode="importMode = $event"
      @edit-draft="editDraft"
      @insert-example="insertExample"
      @import-file="importFile"
      @export-saved="downloadPack(modelValue.custom, 'fluentread-custom-sites.json')"
      @export-draft="downloadPack(workingPack, 'fluentread-draft-sites.json')"
      @export-builtin="downloadPack(builtinSiteRulePack, 'fluentread-builtin-sites.json')"
      @validate="validateDraft"
      @clear="clearCustom"
      @restore="restoreSaved"
      @undo="undoReplacement"
      @save="saveDraft"
    />
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import FieldHelp from './components/FieldHelp.vue';
import SiteRuleCatalog from './site-rules/SiteRuleCatalog.vue';
import SiteRuleDetail from './site-rules/SiteRuleDetail.vue';
import SiteRuleEditorForm from './site-rules/SiteRuleEditorForm.vue';
import SiteRuleBackupDialog from './site-rules/SiteRuleBackupDialog.vue';
import {downloadTextFile} from '@/src/shared/dom/downloadTextFile';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import type {OfficialSiteRuleRelease} from '@/src/core/site-adaptation/officialRelease';
import {resolveSiteRule} from '@/src/core/site-adaptation/compiler';
import {SITE_RULE_LIMITS} from '@/src/core/site-adaptation/schema';
import type {SiteAdaptationSettings, SiteRule, SiteRuleIssue, SiteRulePack} from '@/src/core/site-adaptation/types';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import {
  buildSiteRuleFromForm,
  completeSiteRuleDraftSave,
  copySiteRuleToDraft,
  createSiteAdaptationCommitter,
  createSiteRuleDraftImportGuard,
  createSiteRuleForm,
  formatSiteRulePack,
  listSiteRuleCatalog,
  mergeSiteRuleDraft,
  parseSiteAdaptationDraft,
  reconcileSiteRuleDraft,
  setSiteRuleEnabled,
  SITE_ADAPTATION_EXAMPLE,
  upsertSiteRuleDraft,
  type SiteRuleCatalogItem,
  type SiteRuleForm,
} from '../model/siteAdaptationEditor';
import {
  filterSiteRuleCatalog,
  indexSiteRuleCatalog,
  paginateItems,
  summarizeSiteRuleCatalog,
  type SiteRuleFilterId,
} from '../model/siteRuleWorkspace';

const PAGE_SIZE = 20;

const props = withDefaults(defineProps<{
  modelValue: SiteAdaptationSettings;
  saveSettings: (value: SiteAdaptationSettings) => Promise<void>;
  inspectRuleId?: string;
  active?: boolean;
  officialRelease?: OfficialSiteRuleRelease | null;
  officialUpdatesEnabled?: boolean;
  checkingOfficialRules?: boolean;
}>(), {active: true});

const emit = defineEmits<{'refresh-official': []}>();

const canShowOfficialUpdates = import.meta.env.BROWSER !== 'userscript';
const baseRulePack = computed(() =>
  (canShowOfficialUpdates ? props.officialRelease?.pack ?? builtinSiteRulePack : builtinSiteRulePack),
);

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const t = i18n.t;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);

const search = ref('');
const filter = ref<SiteRuleFilterId>('custom');
const page = ref(1);
const selectedId = ref('');
const backupOpen = ref(false);

const savedDraftText = computed(() => formatSiteRulePack(props.modelValue.custom));
const draft = ref(savedDraftText.value);
const draftOwned = ref(false);
const draftBase = ref(draft.value);
const editorFormRef = ref<{scrollIntoView: () => void} | null>(null);
const saving = ref(false);
const undoDraft = ref<string | null>(null);
const issues = ref<SiteRuleIssue[]>([]);
const status = ref('');
const downloadError = ref(false);
let downloadRevision = 0;
let alive = true;

watch(() => props.active, (active) => {
  if (!active) {
    downloadRevision += 1;
    downloadError.value = false;
  }
}, {flush: 'sync'});
onActivated(() => { alive = true; });
onDeactivated(() => {
  alive = false;
  downloadRevision += 1;
  downloadError.value = false;
});

const importMode = ref('merge');
const form = ref<SiteRuleForm | null>(null);
const originalRule = ref<SiteRule>();
const editingId = ref<string | null>(null);
let formBaseline = '';
let formSettingsBaseline = '';
const formInitial = shallowRef<SiteRuleForm | null>(null);

function cloneSiteRuleForm(value: SiteRuleForm): SiteRuleForm {
  return {
    id: value.id,
    name: value.name,
    hosts: value.hosts,
    paths: value.paths,
    excludePaths: value.excludePaths,
    mode: value.mode,
    priority: value.priority,
    content: value.content.map(item => ({
      css: item.css,
      atomic: item.atomic,
      resolve: item.resolve,
      splitOnBr: item.splitOnBr,
      key: item.key,
    })),
    protect: value.protect,
    exclude: value.exclude,
    watchIgnore: value.watchIgnore,
  };
}

function isSameSiteRuleForm(left: SiteRuleForm, right: SiteRuleForm): boolean {
  if (left.id !== right.id || left.name !== right.name || left.hosts !== right.hosts
    || left.paths !== right.paths || left.excludePaths !== right.excludePaths
    || left.mode !== right.mode || left.priority !== right.priority
    || left.protect !== right.protect || left.exclude !== right.exclude
    || left.watchIgnore !== right.watchIgnore
    || left.content.length !== right.content.length) return false;
  for (let i = 0; i < left.content.length; i += 1) {
    const a = left.content[i]!;
    const b = right.content[i]!;
    if (a.css !== b.css || a.atomic !== b.atomic || a.resolve !== b.resolve
      || a.splitOnBr !== b.splitOnBr || a.key !== b.key) return false;
  }
  return true;
}

const committer = createSiteAdaptationCommitter((value) => props.saveSettings(value));
const importGuard = createSiteRuleDraftImportGuard();

const isDirty = computed(() => draft.value !== savedDraftText.value);
const formIsDirty = computed(() => Boolean(form.value && formInitial.value && !isSameSiteRuleForm(form.value, formInitial.value)));
const hasUnsavedWork = computed(() => saving.value || isDirty.value || formIsDirty.value);

function warnBeforeExit(event: BeforeUnloadEvent) {
  if (!hasUnsavedWork.value) return;
  event.preventDefault();
  event.returnValue = '';
}
watch(hasUnsavedWork, (active) => {
  if (active) window.addEventListener('beforeunload', warnBeforeExit);
  else window.removeEventListener('beforeunload', warnBeforeExit);
}, {immediate: true});
onBeforeUnmount(() => {
  alive = false;
  window.removeEventListener('beforeunload', warnBeforeExit);
});

const draftConflict = computed(() =>
  draftOwned.value && isDirty.value && !saving.value && draftBase.value !== savedDraftText.value,
);
const parsedDraft = computed(() =>
  draft.value === savedDraftText.value
    ? {ok: true as const, pack: props.modelValue.custom}
    : parseSiteAdaptationDraft(draft.value, document),
);
const workingPack = computed(() => (parsedDraft.value.ok ? parsedDraft.value.pack : props.modelValue.custom));
const catalog = computed(() => listSiteRuleCatalog(baseRulePack.value, {...props.modelValue, custom: workingPack.value}));
const catalogById = computed(() => new Map(catalog.value.map((item) => [item.rule.id, item])));
const indexedCatalog = computed(() => indexSiteRuleCatalog(catalog.value));
const summary = computed(() => summarizeSiteRuleCatalog(catalog.value));
const matchingRules = computed(() => filterSiteRuleCatalog(indexedCatalog.value, filter.value, search.value));
const pagination = computed(() => paginateItems(matchingRules.value, page.value, PAGE_SIZE));

watch(matchingRules, (rules) => {
  if (selectedId.value && !rules.some((item) => item.rule.id === selectedId.value)) selectedId.value = '';
});

const selected = computed(() => catalogById.value.get(selectedId.value));
const selectedResolved = computed(() => (selected.value ? resolveSiteRule(selected.value.pack, selected.value.rule) : null));

watch(() => props.inspectRuleId, (id) => {
  if (!id || saving.value) return;
  if (form.value) {
    cancelForm();
    if (form.value) return;
  }
  const target = catalogById.value.get(id);
  backupOpen.value = false;
  if (target) {
    search.value = '';
    filter.value = target.source;
    const list = filterSiteRuleCatalog(indexedCatalog.value, target.source, '');
    const index = list.findIndex((item) => item.rule.id === id);
    page.value = index >= 0 ? Math.floor(index / PAGE_SIZE) + 1 : 1;
    selectedId.value = id;
    return;
  }
  selectedId.value = id;
  search.value = id;
  filter.value = 'all';
  page.value = 1;
}, {immediate: true});

const formConflict = computed(() =>
  !!form.value && (draft.value !== formBaseline || savedDraftText.value !== formSettingsBaseline),
);

watch(() => props.modelValue.custom, (incoming, previous) => {
  draft.value = reconcileSiteRuleDraft(draft.value, previous, incoming, draftOwned.value || saving.value);
});

function updateSearch(value: string) {
  search.value = value;
  page.value = 1;
}

function updateFilter(value: SiteRuleFilterId) {
  filter.value = value;
  page.value = 1;
}

function clearFeedback() {
  issues.value = [];
  status.value = '';
}

function markDraftEdited() {
  if (!draftOwned.value) draftBase.value = savedDraftText.value;
  draftOwned.value = true;
  clearFeedback();
}

function editDraft(value: string) {
  draft.value = value;
  markDraftEdited();
}

function replaceDraft(value: string) {
  undoDraft.value = draft.value;
  draft.value = value;
  markDraftEdited();
}

async function commitSettings(value: SiteAdaptationSettings): Promise<boolean> {
  if (saving.value) return false;
  clearFeedback();
  saving.value = true;
  const result = await committer.commit(value);
  saving.value = false;
  if (result !== 'saved') {
    issues.value = [{path: '$', message: '保存失败，草稿仍保留；请重试'}];
    return false;
  }
  return true;
}

async function setEnabled(enabled: boolean) {
  if (await commitSettings({...props.modelValue, enabled})) status.value = '网站适配设置已保存';
}

async function toggleRule(id: string, enabled: boolean) {
  if (await commitSettings(setSiteRuleEnabled(props.modelValue, id, enabled))) status.value = '规则开关已保存';
}

function validateDraft() {
  clearFeedback();
  const result = parsedDraft.value;
  if (!result.ok) issues.value = result.issues;
  else status.value = '草稿校验通过，点击保存并应用后生效';
}

async function saveDraft() {
  if (saving.value || form.value || draftConflict.value) return;
  clearFeedback();
  const submitted = draft.value;
  const result = parsedDraft.value;
  if (!result.ok) {
    issues.value = result.issues;
    backupOpen.value = true;
    return;
  }
  draftOwned.value = true;
  if (!await commitSettings({...props.modelValue, custom: result.pack})) return;
  const completed = completeSiteRuleDraftSave(draft.value, submitted, result.pack);
  draft.value = completed.draft;
  if (completed.clearUndo) {
    undoDraft.value = null;
    draftOwned.value = false;
    draftBase.value = formatSiteRulePack(result.pack);
  }
  status.value = completed.clearUndo
    ? '规则已应用；正在翻译的页面会恢复原文，请重新触发翻译'
    : '已保存提交的规则，新的草稿修改尚未保存';
}

function startForm(item?: SiteRuleCatalogItem) {
  if (!parsedDraft.value.ok) {
    issues.value = parsedDraft.value.issues;
    backupOpen.value = true;
    return;
  }
  originalRule.value = item ? resolveSiteRule(item.pack, item.rule) : undefined;
  editingId.value = item?.rule.id ?? null;
  form.value = createSiteRuleForm(originalRule.value);
  if (!item) {
    form.value.id = 'user-site-' + (globalThis.crypto?.randomUUID?.()
      ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
  }
  formBaseline = draft.value;
  formSettingsBaseline = savedDraftText.value;
  formInitial.value = cloneSiteRuleForm(form.value);
  clearFeedback();
  void nextTick(() => editorFormRef.value?.scrollIntoView());
}

function cancelForm() {
  if (formIsDirty.value && !window.confirm(tr('放弃尚未保存的规则修改？'))) return;
  form.value = null;
  originalRule.value = undefined;
}

async function saveForm() {
  if (!form.value || formConflict.value || draftConflict.value || saving.value) return;
  clearFeedback();
  if (!editingId.value && baseRulePack.value.rules.some((rule) => rule.id === form.value!.id.trim())) {
    issues.value = [{path: '$.id', message: '该标识属于内置规则，请从目录选择“基于此规则自定义”'}];
    return;
  }
  const result = upsertSiteRuleDraft(draft.value, buildSiteRuleFromForm(form.value, originalRule.value), editingId.value, document);
  if (!result.ok) {
    issues.value = result.issues;
    return;
  }
  // 后台确认后更新当前规则与编辑基线；保留表单对象和滚动位置，下一次保存覆盖同一规则。
  const id = form.value.id.trim();
  const submittedForm = cloneSiteRuleForm({...form.value, id});
  draftOwned.value = true;
  if (!await commitSettings({...props.modelValue, custom: result.pack})) return;
  draft.value = result.draft;
  draftBase.value = result.draft;
  draftOwned.value = false;
  undoDraft.value = null;
  editingId.value = id;
  form.value.id = id;
  originalRule.value = result.pack.rules.find((rule) => rule.id === id);
  formBaseline = result.draft;
  formSettingsBaseline = result.draft;
  formInitial.value = submittedForm;
  filter.value = 'custom';
  search.value = '';
  selectedId.value = id;
  page.value = 1;
  status.value = '规则已应用；正在翻译的页面会恢复原文，请重新触发翻译';
}

function removeCustom(id: string) {
  const parsed = parsedDraft.value;
  if (!parsed.ok) {
    issues.value = parsed.issues;
    backupOpen.value = true;
    return;
  }
  replaceDraft(formatSiteRulePack({...parsed.pack, rules: parsed.pack.rules.filter((rule) => rule.id !== id)}));
  status.value = '已从草稿移除；保存后生效，同 ID 内置规则将恢复';
}

function restoreSaved() {
  replaceDraft(savedDraftText.value);
  draftBase.value = draft.value;
  draftOwned.value = false;
}

function clearCustom() {
  replaceDraft(formatSiteRulePack({version: 1, rules: []}));
  status.value = '已清空草稿，点击保存后生效';
}

function undoReplacement() {
  if (undoDraft.value === null) return;
  draft.value = undoDraft.value;
  undoDraft.value = null;
  markDraftEdited();
}

function insertExample() {
  const example = SITE_ADAPTATION_EXAMPLE.rules[0]!;
  const parsed = parsedDraft.value;
  if (parsed.ok && parsed.pack.rules.some((rule) => rule.id === example.id)) {
    status.value = '示例已存在，现有修改已保留';
    filter.value = 'custom';
    search.value = example.id;
    page.value = 1;
    return;
  }
  const result = copySiteRuleToDraft(draft.value, SITE_ADAPTATION_EXAMPLE, example, document);
  if (!result.ok) {
    issues.value = result.issues;
    backupOpen.value = true;
    return;
  }
  replaceDraft(result.draft);
  filter.value = 'custom';
  selectedId.value = example.id;
  search.value = '';
  page.value = 1;
  status.value = '示例已加入草稿，编辑后点击保存并应用';
}

async function importFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || saving.value || form.value) return;
  const ticket = importGuard.begin(draft.value);
  const mode = importMode.value;
  clearFeedback();
  if (file.size > SITE_RULE_LIMITS.bytes) {
    issues.value = [{path: '$', message: '规则包不能超过 2 MB'}];
    return;
  }
  try {
    const text = await file.text();
    const state = importGuard.check(ticket, draft.value);
    if (state === 'superseded') return;
    if (state === 'edited' || saving.value || form.value) {
      status.value = '读取文件期间草稿已更改，请重新导入以替换当前草稿';
      return;
    }
    const parsed = parseSiteAdaptationDraft(text, document);
    if (!parsed.ok) {
      issues.value = parsed.issues;
      return;
    }
    const result = mode === 'merge'
      ? mergeSiteRuleDraft(draft.value, parsed.pack, document)
      : {ok: true as const, draft: formatSiteRulePack(parsed.pack)};
    if (!result.ok) {
      issues.value = result.issues;
      return;
    }
    replaceDraft(result.draft);
    filter.value = 'custom';
    search.value = '';
    page.value = 1;
    status.value = '已导入草稿，检查后点击保存';
  } catch {
    if (importGuard.check(ticket, draft.value) === 'current') {
      issues.value = [{path: '$', message: '无法读取文件，请重新选择本地 JSON 文件'}];
    }
  }
}

function downloadPack(pack: SiteRulePack, filename: string) {
  const revision = ++downloadRevision;
  downloadError.value = false;
  try {
    downloadTextFile(filename, formatSiteRulePack(pack), 'application/json;charset=utf-8');
  } catch {
    if (alive && props.active && revision === downloadRevision) downloadError.value = true;
  }
}
</script>

<style src="./site-rule-workspace.css"></style>
<style scoped>
.adaptation-summary-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.dirty-dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  background: var(--fr-warning);
}

.draft-bar {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  margin-top: var(--fr-space-3, 12px);
  border: 1px solid var(--fr-color-brand-border);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--brand-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
}

.catalog-browser {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--fr-space-4, 16px);
  align-items: start;
}

.catalog-browser.has-detail {
  grid-template-columns: minmax(0, 1.15fr) minmax(300px, 0.85fr);
}

.adaptation-feedback {
  margin-top: var(--fr-space-3, 12px);
}

@media (max-width: 1040px) {
  .catalog-browser.has-detail {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
