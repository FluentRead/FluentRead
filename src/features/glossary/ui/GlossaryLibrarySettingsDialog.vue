<!--
 * @file src/features/glossary/ui/GlossaryLibrarySettingsDialog.vue
 * 文件职责：以渐进式弹窗收纳单个术语库的低频配置（启停、重命名、适用语言、适用网站、导出与删除），保持主词条视图简洁专注。
 * 主要内容：分组展示名称与适用范围、导出备份（CSV/TSV/JSON）和危险删除区，使用 GlossaryHelpTip 承载域名规则提示，仅对表单 fieldset 绑定 viewRevision 以避免整页重挂。
 * 模块边界：通过 props/emits 将元数据草稿、保存、导出与删除委托给父级 store，不自行写入配置或执行网络请求。
 -->
<template>
  <el-dialog
    :model-value="open && Boolean(library)"
    :title="t('glossary.librarySettings')"
    width="min(540px, calc(100vw - 28px))"
    class="glossary-settings-dialog"
    @update:model-value="$emit('update:open', Boolean($event))"
  >
    <div v-if="library" class="fluentread-glossary glossary-settings-dialog-body" data-testid="glossary-library-settings-dialog" data-i18n-ignore>
      <fieldset :key="`${library.id}-${viewRevision}`" id="glossary-library-settings" :disabled="!ready">
        <div class="glossary-settings-section">
          <h4 class="glossary-section-caption">{{ ws('libraryBasicSection') }}</h4>
          <label class="glossary-check glossary-dialog-enable-row">
            <input
              type="checkbox"
              :disabled="busy || !ready"
              :checked="library.enabled"
              @change="$emit('patch-library', {enabled: ($event.target as HTMLInputElement).checked})"
            />
            <span>{{ t('glossary.libraryEnabled') }}</span>
          </label>
          <div class="glossary-metadata">
            <label class="glossary-field glossary-wide">
              <span class="glossary-field-label">{{ t('glossary.name') }}</span>
              <input
                ref="localNameInput"
                :value="metadataValue('name')"
                :maxlength="GLOSSARY_LIMITS.nameLength"
                @input="$emit('edit-metadata', 'name', $event)"
                @change="$emit('update-name', $event)"
              />
            </label>
            <label class="glossary-field">
              <span class="glossary-field-label">{{ t('glossary.sourceLanguage') }}</span>
              <ElSelect
                class="glossary-select"
                :empty-values="[null, undefined]"
                :model-value="library.sourceLanguage"
                :aria-label="t('glossary.sourceLanguage')"
                filterable
                @change="$emit('update-language', 'sourceLanguage', String($event ?? ''))"
              >
                <ElOption value="" :label="t('glossary.anyLanguage')" />
                <ElOption v-for="item in languageOptions(library.sourceLanguage)" :key="item.value" :value="item.value" :label="item.label" />
              </ElSelect>
            </label>
            <label class="glossary-field">
              <span class="glossary-field-label">{{ t('glossary.targetLanguage') }}</span>
              <ElSelect
                class="glossary-select"
                :empty-values="[null, undefined]"
                :model-value="library.targetLanguage"
                :aria-label="t('glossary.targetLanguage')"
                filterable
                @change="$emit('update-language', 'targetLanguage', String($event ?? ''))"
              >
                <ElOption value="" :label="t('glossary.anyLanguage')" />
                <ElOption v-for="item in languageOptions(library.targetLanguage)" :key="item.value" :value="item.value" :label="item.label" />
              </ElSelect>
            </label>
            <div class="glossary-field glossary-wide">
              <span class="glossary-field-label">
                <label for="glossary-library-domains">{{ t('glossary.domains') }}</label>
                <GlossaryHelpTip :content="ws('domainsTip')" :label="t('glossary.domains')" />
              </span>
              <textarea
                id="glossary-library-domains"
                rows="3"
                :value="metadataValue('domains')"
                :aria-label="t('glossary.domains')"
                :placeholder="t('glossary.domainsPlaceholder')"
                @input="$emit('edit-metadata', 'domains', $event)"
                @change="$emit('update-domains', $event)"
              />
            </div>
          </div>
        </div>

        <div class="glossary-settings-section">
          <h4 class="glossary-section-caption">{{ ws('libraryExportSection') }}</h4>
          <div class="glossary-settings-row">
            <ElSelect
              class="glossary-select glossary-export-select"
              :model-value="exportFormat"
              :aria-label="t('glossary.exportFormat')"
              @update:model-value="$emit('update:exportFormat', String($event ?? 'CSV'))"
            >
              <ElOption label="CSV" value="CSV" />
              <ElOption label="TSV" value="TSV" />
              <ElOption label="JSON" value="JSON" />
              <ElOption label="TBX" value="TBX" />
            </ElSelect>
            <button type="button" @click="$emit('download')">
              <UiIcon name="download" :size="15" />
              <span>{{ t('glossary.export') }}</span>
            </button>
          </div>
        </div>

        <div class="glossary-settings-section glossary-danger-section">
          <h4 class="glossary-section-caption">{{ ws('libraryDangerSection') }}</h4>
          <button type="button" class="danger" :disabled="busy" @click="$emit('delete-library')">
            <UiIcon name="trash" :size="15" />
            <span>{{ t('glossary.deleteLibrary') }}</span>
          </button>
        </div>
      </fieldset>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import {ref, watch} from 'vue';
import {ElOption} from 'element-plus';
import 'element-plus/es/components/select/style/css';
import ElSelect from '@/src/ui/components/UiSelect.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {GLOSSARY_LIMITS, type GlossaryLibrary} from '@/src/core/glossary';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';
import type {GlossaryLanguageOption} from '../model/glossaryViewModel';
import type {MetadataTextField} from '../model/useGlossaryStore';
import GlossaryHelpTip from './GlossaryHelpTip.vue';

defineProps<{
  open: boolean;
  library: GlossaryLibrary | undefined;
  ready: boolean;
  busy: boolean;
  viewRevision: number;
  exportFormat: string;
  metadataValue: (field: MetadataTextField) => string;
  languageOptions: (current: string) => GlossaryLanguageOption[];
}>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  'update:exportFormat': [format: string];
  'patch-library': [patch: Partial<GlossaryLibrary>];
  'edit-metadata': [field: MetadataTextField, event: Event];
  'update-name': [event: Event];
  'update-language': [field: 'sourceLanguage' | 'targetLanguage', value: string];
  'update-domains': [event: Event];
  download: [];
  'delete-library': [];
  'name-input-ref': [input: HTMLInputElement | undefined];
}>();

const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const localNameInput = ref<HTMLInputElement>();
watch(localNameInput, value => {emit('name-input-ref', value);}, {immediate: true});
</script>
