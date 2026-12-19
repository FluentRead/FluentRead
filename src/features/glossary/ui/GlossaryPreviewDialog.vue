<!--
 * @file src/features/glossary/ui/GlossaryPreviewDialog.vue
 * 文件职责：提供本地术语匹配预览与未命中原因诊断弹窗，帮助用户在不调用翻译服务的情况下验证词库范围与冲突优先级。
 * 主要内容：输入示例正文即时展示命中的固定译名表与冲突提示；通过紧凑折叠开关按需展开源/目标语言与网址条件以及各词库参与或排除的原因，并支持在空词库时一键新建或跳转内置词库。
 * 模块边界：仅展示父级传入的匹配结果与诊断数据，通过 emits 更新预览条件或触发新建词条/浏览内置词库，不发网络请求。
 -->
<template>
  <el-dialog
    :model-value="open"
    :title="t('glossary.preview')"
    width="min(720px, calc(100vw - 28px))"
    class="glossary-check-dialog"
    @update:model-value="$emit('update:open', Boolean($event))"
  >
    <div class="fluentread-glossary glossary-preview" data-testid="glossary-preview" data-i18n-ignore>
      <div v-if="!totalEntries" class="glossary-preview-empty">
        <p>{{ t('glossary.previewNeedsEntries') }}</p>
        <div class="glossary-actions">
          <button type="button" class="primary" :disabled="busy || !ready" @click="$emit('start-entry')">
            <UiIcon name="plus" :size="15" />
            <span>{{ t('glossary.addEntry') }}</span>
          </button>
          <button type="button" @click="$emit('show-builtins')">
            <UiIcon name="book" :size="15" />
            <span>{{ t('glossary.builtin.title') }}</span>
          </button>
        </div>
      </div>
      <div v-else class="glossary-preview-content">
        <div class="glossary-field">
          <span class="glossary-field-label">
            <label for="glossary-preview-text">{{ t('glossary.previewText') }}</label>
            <GlossaryHelpTip :content="ws('previewTip')" :label="t('glossary.localCheckHelp')" />
          </span>
          <textarea
            id="glossary-preview-text"
            :value="previewText"
            :aria-label="t('glossary.previewText')"
            rows="2"
            placeholder="FluentRead uses a large language model."
            @input="$emit('update:previewText', ($event.target as HTMLTextAreaElement).value)"
          />
        </div>

        <section
          v-if="preview.terms.length"
          class="glossary-match-result"
          data-testid="glossary-matches"
          :aria-label="t('glossary.matchCount', {count: preview.terms.length})"
        >
          <header class="glossary-match-heading">
            <strong role="status" aria-live="polite">{{ t('glossary.matchCount', {count: preview.terms.length}) }}</strong>
          </header>
          <div class="glossary-match-table-scroll">
            <table class="glossary-match-table">
              <thead>
                <tr>
                  <th scope="col">{{ t('glossary.source') }}</th>
                  <th scope="col">{{ t('glossary.preferredTranslation') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="term in preview.terms" :key="term.source">
                  <td>{{ term.source }}</td>
                  <td><strong>{{ term.target }}</strong></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <div v-else-if="previewText.trim()" class="glossary-no-match">
          <p>{{ t('glossary.noMatches') }}</p>
          <button
            type="button"
            class="glossary-text-button"
            :disabled="busy || atEntryLimit"
            @click="$emit('start-entry', previewText)"
          >
            {{ t(previewText.trim().length <= GLOSSARY_LIMITS.termLength ? 'glossary.addFromPreview' : 'glossary.addEntry') }}
          </button>
        </div>

        <div v-if="preview.conflicts.length" class="glossary-warning glossary-inline-banner" role="status">
          <strong>{{ t('glossary.conflicts') }}</strong>
          <p v-for="(conflict, index) in preview.conflicts" :key="index">
            {{ t('glossary.conflict', {source: conflict.source, kept: conflict.keptTarget, ignored: conflict.ignoredTarget}) }}
          </p>
        </div>

        <div class="glossary-preview-disclosure">
          <button
            type="button"
            class="glossary-disclosure-trigger"
            :aria-expanded="scopeOpen"
            @click="scopeOpen = !scopeOpen"
          >
            <UiIcon name="filter" :size="14" />
            <span>{{ t('glossary.checkScope') }}</span>
            <UiIcon name="chevron-down" :size="14" class="glossary-disclosure-chevron" :class="{'is-open': scopeOpen}" />
          </button>
          <div v-if="scopeOpen" class="glossary-preview-context">
            <label class="glossary-field">
              <span class="glossary-field-label">{{ t('glossary.sourceLanguage') }}</span>
              <ElSelect
                class="glossary-select"
                :empty-values="[null, undefined]"
                :model-value="previewSource"
                :aria-label="t('glossary.sourceLanguage')"
                filterable
                @update:model-value="$emit('update:previewSource', String($event ?? ''))"
              >
                <ElOption value="" :label="t('glossary.autoLanguage')" />
                <ElOption v-for="item in languageOptions(previewSource)" :key="item.value" :value="item.value" :label="item.label" />
              </ElSelect>
            </label>
            <label class="glossary-field">
              <span class="glossary-field-label">{{ t('glossary.targetLanguage') }}</span>
              <ElSelect
                class="glossary-select"
                :model-value="previewTarget"
                :aria-label="t('glossary.targetLanguage')"
                filterable
                @update:model-value="$emit('update:previewTarget', String($event ?? ''))"
              >
                <ElOption v-for="item in languageOptions(previewTarget)" :key="item.value" :value="item.value" :label="item.label" />
              </ElSelect>
            </label>
            <label class="glossary-field glossary-wide">
              <span class="glossary-field-label">{{ t('glossary.previewUrl') }}</span>
              <input
                :value="previewUrl"
                type="url"
                placeholder="https://example.com/article"
                @input="$emit('update:previewUrl', ($event.target as HTMLInputElement).value)"
              />
            </label>
          </div>
        </div>

        <div v-if="previewText.trim() && (!preview.terms.length || preview.conflicts.length) && libraries.length" class="glossary-preview-disclosure">
          <button
            type="button"
            class="glossary-disclosure-trigger"
            :aria-expanded="diagnosticsOpen"
            @click="diagnosticsOpen = !diagnosticsOpen"
          >
            <UiIcon name="info" :size="14" />
            <span>{{ t('glossary.checkReasons') }}</span>
            <UiIcon name="chevron-down" :size="14" class="glossary-disclosure-chevron" :class="{'is-open': diagnosticsOpen}" />
          </button>
          <div v-if="diagnosticsOpen" class="glossary-diagnostics">
            <div v-for="item in previewLibraries" :key="item.library.id">
              <button type="button" class="glossary-text-button" @click="$emit('select-library', item.library.id)">
                {{ item.library.name }}
              </button>
              <span :class="item.reason === 'eligible' ? 'glossary-help' : 'glossary-warning'">
                {{ t(`glossary.reason.${item.reason}`) }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import {ref} from 'vue';
import {ElOption} from 'element-plus';
import 'element-plus/es/components/select/style/css';
import ElSelect from '@/src/ui/components/UiSelect.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {GLOSSARY_LIMITS, type GlossaryLibrary} from '@/src/core/glossary';
import type {GlossaryConflict, GlossaryTerm} from '@/src/core/glossary/match';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';
import type {GlossaryLanguageOption} from '../model/glossaryViewModel';
import GlossaryHelpTip from './GlossaryHelpTip.vue';

defineProps<{
  open: boolean;
  ready: boolean;
  busy: boolean;
  totalEntries: number;
  atEntryLimit: boolean;
  libraries: readonly GlossaryLibrary[];
  previewText: string;
  previewSource: string;
  previewTarget: string;
  previewUrl: string;
  preview: {terms: GlossaryTerm[]; conflicts: GlossaryConflict[]};
  previewLibraries: ReadonlyArray<{library: GlossaryLibrary; reason: string}>;
  languageOptions: (current: string) => GlossaryLanguageOption[];
}>();

defineEmits<{
  'update:open': [open: boolean];
  'update:previewText': [text: string];
  'update:previewSource': [value: string];
  'update:previewTarget': [value: string];
  'update:previewUrl': [value: string];
  'start-entry': [source?: string];
  'show-builtins': [];
  'select-library': [id: string];
}>();

const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const scopeOpen = ref(false);
const diagnosticsOpen = ref(false);
</script>
