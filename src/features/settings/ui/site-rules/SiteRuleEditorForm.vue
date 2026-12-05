<!--
 * @file src/features/settings/ui/site-rules/SiteRuleEditorForm.vue
 * 文件职责：提供正文适配规则的可视化新建与编辑表单，按渐进披露组织基础网站匹配、正文区域与高级字段。
 * 主要内容：使用 FieldHelp 图标气泡收纳详尽的技术语义说明，消除多段冗长文字墙；正文区域平铺展示选择器与解析选项且不含嵌套折叠，底部吸顶操作栏支持连续保存与校验反馈。
 * 模块边界：仅编辑由父组件传入的可变表单草稿并派发 save / cancel 事件，不执行 JSON 合并、冲突判断或持久化。
 -->
<template>
  <form ref="formArea" class="visual-editor" data-rule-form @submit.prevent="emit('save')">
    <fieldset :disabled="saving">
      <header class="editor-header">
        <div class="editor-header-copy">
          <h3>{{ tr(editingId ? '编辑规则' : '新建规则') }}</h3>
          <p>{{ tr('每行填写一项，保存后应用到网页') }}</p>
        </div>
        <button type="button" :disabled="saving" @click="emit('cancel')">{{ tr('结束编辑') }}</button>
      </header>

      <p v-if="formConflict" class="rule-error" role="alert">
        {{ tr('规则已从其他页面更新，请关闭编辑器后重新打开，避免覆盖新配置') }}
      </p>

      <section class="editor-section">
        <h4>{{ tr('匹配网站') }}</h4>
        <div class="rule-columns">
          <label class="rule-field">
            <span class="rule-field-label">{{ tr('规则名称') }}</span>
            <input
              v-model="form.name"
              data-i18n-ignore
              :aria-label="tr('规则名称')"
              maxlength="160"
              :placeholder="tr('例如：我的技术博客')"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">
              <span>{{ tr('匹配域名') }}</span>
              <FieldHelp :content="wt('adaptation.editorHostsHelp')" />
            </span>
            <textarea
              v-model="form.hosts"
              data-i18n-ignore
              rows="3"
              :aria-label="tr('匹配域名')"
              placeholder="example.com&#10;*.example.com"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">{{ tr('匹配路径（可选）') }}</span>
            <textarea
              v-model="form.paths"
              data-i18n-ignore
              rows="2"
              :aria-label="tr('匹配路径（可选）')"
              placeholder="/articles/*"
            />
          </label>
        </div>
      </section>

      <section class="editor-section">
        <h4>{{ tr('翻译范围') }}</h4>
        <div class="recognition-modes" role="radiogroup" :aria-label="tr('识别模式')">
          <label class="mode-card" :class="{'is-active': form.mode === 'augment'}">
            <input v-model="form.mode" type="radio" name="site-rule-recognition-mode" value="augment" />
            <span class="mode-card-copy">
              <strong>
                <UiIcon name="layers" :size="14" />
                <span>{{ tr('补充识别：在通用正文上增加指定区域') }}</span>
              </strong>
              <small>{{ wt('adaptation.editorModeAugmentDesc') }}</small>
            </span>
          </label>
          <label class="mode-card" :class="{'is-active': form.mode === 'focus'}">
            <input v-model="form.mode" type="radio" name="site-rule-recognition-mode" value="focus" />
            <span class="mode-card-copy">
              <strong>
                <UiIcon name="target" :size="14" />
                <span>{{ tr('限定范围：只翻译指定的正文区域') }}</span>
              </strong>
              <small>{{ wt('adaptation.editorModeFocusDesc') }}</small>
            </span>
          </label>
        </div>

        <section class="content-editor">
          <div class="content-editor-heading">
            <h4>{{ tr('正文区域') }}</h4>
            <FieldHelp :content="wt('adaptation.editorContentHelp')" />
          </div>

          <section
            v-for="(content, index) in form.content"
            :key="index"
            class="content-row"
            :aria-labelledby="'site-content-heading-' + index"
          >
            <header class="content-row-heading">
              <h5 :id="'site-content-heading-' + index">
                {{ tr('区域') }} {{ index + 1 }}
                <small>{{ tr('基于 CSS 选择器') }}</small>
              </h5>
              <button
                type="button"
                class="rule-danger-ghost"
                :aria-label="tr('移除正文区域') + ' ' + (index + 1)"
                @click="form.content.splice(index, 1)"
              >
                {{ tr('移除区域') }}
              </button>
            </header>

            <label class="rule-field">
              <span class="rule-field-label">
                <span>{{ tr('CSS 选择器') }}</span>
                <small class="inline-sub">{{ tr('一行一个 CSS 选择器') }}</small>
              </span>
              <textarea
                v-model="content.css"
                data-i18n-ignore
                rows="3"
                :aria-label="tr('正文 CSS 选择器') + ' ' + (index + 1)"
                placeholder="article h1&#10;article p&#10;article li"
              />
            </label>

            <div class="content-checks">
              <div class="content-option-row">
                <label class="content-option">
                  <input v-model="content.atomic" type="checkbox" />
                  <span>{{ tr('将所有选择器选中的节点作为整体翻译') }}</span>
                </label>
                <FieldHelp :content="wt('adaptation.editorAtomicHelp')" />
              </div>
              <div class="content-option-row">
                <label class="content-option">
                  <input v-model="content.splitOnBr" type="checkbox" />
                  <span>{{ tr('按直接子级换行标签分段') }}</span>
                </label>
                <FieldHelp :content="wt('adaptation.editorSplitBrHelp')" />
              </div>
            </div>

            <div class="rule-columns content-region-fields">
              <label class="rule-field">
                <span class="rule-field-label">
                  <span>{{ tr('节点解析') }}</span>
                  <FieldHelp
                    :content="wt(content.resolve === 'closest' ? 'adaptation.editorResolveClosestHelp' : 'adaptation.editorResolveSelfHelp')"
                  />
                </span>
                <UiSelect
                  :aria-label="tr('节点解析') + ' ' + (index + 1)"
                  v-model="content.resolve"
                  :disabled="saving"
                >
                  <el-option value="self" :label="tr('使用选中节点')" />
                  <el-option value="closest" :label="tr('使用最近的匹配祖先')" />
                </UiSelect>
              </label>

              <label class="rule-field">
                <span class="rule-field-label">{{ tr('区域描述（可选）') }}</span>
                <input
                  v-model="content.key"
                  data-i18n-ignore
                  :aria-label="tr('区域描述') + ' ' + (index + 1)"
                  :placeholder="tr('用于辅助辨认该区域位置或作用')"
                />
              </label>
            </div>
          </section>

          <button
            type="button"
            :disabled="form.content.length >= maxContentRegions"
            @click="form.content.push({css: '', atomic: true, resolve: 'self', splitOnBr: false})"
          >
            <UiIcon name="plus" :size="13" />
            <span>{{ tr('添加正文区域') }}</span>
          </button>
        </section>

        <div class="rule-columns">
          <label class="rule-field">
            <span class="rule-field-label">{{ tr('保留原文区域（可选）') }}</span>
            <textarea
              v-model="form.protect"
              data-i18n-ignore
              rows="3"
              :aria-label="tr('保留原文区域（可选）')"
              placeholder="code&#10;pre&#10;button"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">{{ tr('排除扫描区域（可选）') }}</span>
            <textarea
              v-model="form.exclude"
              data-i18n-ignore
              rows="3"
              :aria-label="tr('排除扫描区域（可选）')"
              placeholder="nav&#10;.advertisement"
            />
          </label>
        </div>
      </section>

      <details class="form-advanced">
        <summary>{{ tr('高级选项') }}</summary>
        <div class="rule-columns">
          <label class="rule-field">
            <span class="rule-field-label">
              <span>{{ tr('规则标识') }}</span>
              <FieldHelp :content="wt('adaptation.editorIdHelp')" />
            </span>
            <input
              v-model="form.id"
              data-i18n-ignore
              :aria-label="tr('规则标识')"
              :disabled="!!editingId"
              maxlength="96"
              placeholder="my-article-site"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">{{ tr('排除路径（可选）') }}</span>
            <textarea
              v-model="form.excludePaths"
              data-i18n-ignore
              rows="2"
              :aria-label="tr('排除路径（可选）')"
              placeholder="/account/*"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">
              <span>{{ tr('优先级') }}</span>
              <FieldHelp :content="wt('adaptation.editorPriorityHelp')" />
            </span>
            <input
              v-model.number="form.priority"
              type="number"
              min="-10000"
              max="10000"
              step="1"
              :aria-label="tr('优先级')"
            />
          </label>
          <label class="rule-field">
            <span class="rule-field-label">
              <span>{{ tr('忽略动态变化区域（可选）') }}</span>
              <FieldHelp :content="wt('adaptation.editorWatchIgnoreHelp')" />
            </span>
            <textarea
              v-model="form.watchIgnore"
              data-i18n-ignore
              rows="3"
              :aria-label="tr('忽略动态变化区域（可选）')"
            />
          </label>
        </div>
        <p v-if="hasOriginalRule" class="rule-hint">
          {{ tr('未展示的高级字段会完整保留；需要修改时请使用高级 JSON 编辑') }}
        </p>
      </details>

      <div class="editor-actions">
        <ul v-if="issues.length" class="rule-error" role="alert">
          <li v-for="(issue, index) in issues" :key="index">
            <code data-i18n-ignore>{{ issue.path }}</code> {{ tr(issue.message) }}
          </li>
        </ul>
        <p v-else-if="status && !formIsDirty" class="rule-hint editor-saved" role="status" aria-live="polite">
          {{ tr(status) }}
        </p>
        <div class="rule-actions">
          <button
            type="submit"
            class="rule-primary"
            :disabled="formConflict || draftConflict"
            :aria-busy="saving"
          >
            {{ tr(saving ? '正在保存' : '保存并应用') }}
          </button>
          <button type="button" @click="emit('cancel')">{{ tr('结束编辑') }}</button>
        </div>
      </div>
    </fieldset>
  </form>
</template>

<script setup lang="ts">
import {ref} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import FieldHelp from '../components/FieldHelp.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import type {SiteRuleIssue} from '@/src/core/site-adaptation/types';
import type {SiteRuleForm} from '../../model/siteAdaptationEditor';

defineProps<{
  form: SiteRuleForm;
  editingId: string | null;
  hasOriginalRule: boolean;
  saving: boolean;
  formIsDirty: boolean;
  formConflict: boolean;
  draftConflict: boolean;
  issues: readonly SiteRuleIssue[];
  status: string;
  maxContentRegions: number;
}>();

const emit = defineEmits<{
  save: [];
  cancel: [];
}>();

const formArea = ref<HTMLElement | null>(null);
defineExpose({scrollIntoView: () => formArea.value?.scrollIntoView({block: 'start'})});

const i18n = useUiI18n();
const tr = i18n.translateLegacy;
const wt = (key: SiteRulesWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getSiteRulesWorkspaceMessage(i18n.language?.value, key, values);
</script>

<style scoped>
@import '../site-rule-workspace.css';

.visual-editor {
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-lg, 12px);
  padding: var(--fr-space-5, 20px);
  margin-top: var(--fr-space-4, 16px);
  background: var(--surface-soft);
}

.visual-editor fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}

.editor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: var(--fr-space-4, 16px);
  border-bottom: 1px solid var(--line);
}

.editor-header-copy {
  display: grid;
  gap: 4px;
}

.editor-header-copy p {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.editor-section {
  margin-top: var(--fr-space-5, 20px);
}

.recognition-modes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--fr-space-3, 12px);
  margin-top: var(--fr-space-3, 12px);
}

.mode-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.mode-card.is-active {
  border-color: var(--fr-color-brand-border);
  background: var(--brand-soft);
}

.mode-card input {
  margin-top: 3px;
  accent-color: var(--brand-strong);
}

.mode-card-copy {
  display: grid;
  gap: 3px;
}

.mode-card-copy strong {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  color: var(--ink);
  line-height: 1.45;
}

.mode-card-copy small {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.content-editor {
  margin: var(--fr-space-5, 20px) 0 var(--fr-space-3, 12px);
}

.content-editor-heading {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: var(--fr-space-3, 12px);
}

.content-row {
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-md, 10px);
  padding: var(--fr-space-4, 16px);
  margin-bottom: var(--fr-space-3, 12px);
  background: var(--surface);
}

.content-row-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.content-row-heading h5 {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  margin: 0;
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
}

.content-row-heading h5 small {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 400;
}

.inline-sub {
  margin-left: auto;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 400;
}

.content-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  margin: var(--fr-space-2, 8px) 0;
}

.content-option-row {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.content-option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  cursor: pointer;
}

.content-option input {
  flex-shrink: 0;
  accent-color: var(--brand-strong);
}

.content-region-fields {
  margin-top: var(--fr-space-2, 8px);
}

.form-advanced {
  margin-top: var(--fr-space-4, 16px);
}

.editor-actions {
  position: sticky;
  bottom: 0;
  z-index: 2;
  padding: var(--fr-space-3, 12px) 0 0;
  margin-top: var(--fr-space-4, 16px);
  border-top: 1px solid var(--line);
  background: var(--surface-soft);
}

.editor-actions > .rule-error {
  max-height: 140px;
  overflow: auto;
}

.editor-saved {
  color: var(--fr-success);
}

@media (max-width: 650px) {
  .visual-editor {
    padding: 14px;
  }
  .recognition-modes {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
